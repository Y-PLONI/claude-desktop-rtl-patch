// The macOS patch pipeline. Same payloads and the same app.asar editor as
// upstream's patch.ps1; what differs is how macOS lets a modified app run:
//
//   Windows (upstream)                     macOS (here)
//   ------------------                     ------------
//   back up app.asar / claude.exe          APFS clone of the untouched bundle
//   edit app.asar in place                 edit the clone's app.asar (same helper)
//   new header hash -> claude.exe bytes    new header hash -> Info.plist
//                                          (ElectronAsarIntegrity), and that
//                                          dictionary's digest -> Electron
//                                          Framework bytes; fuse untouched
//   swap cert in cowork-svc.exe, re-sign   sign Electron Framework, its helpers
//                                          and the outer bundle with a local
//                                          self-signed identity (ad-hoc if that
//                                          fails), keeping entitlements (minus
//                                          team-bound ones); the designated
//                                          requirement is Anthropic's OR the
//                                          local identity's (see signing-identity.mjs)
//   restart Claude                         swap the bundle in, restart it
//
// By default the patched app is a separate copy, ~/Applications/Claude-RTL.app,
// and /Applications/Claude.app is never modified. --mode in-place patches the
// installed app itself (with a clone kept as the backup for "remove").

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
    P, STATE_DIR, PATCHER_VERSION, COPY_TARGET, SOURCE_CANDIDATES,
    loadState, saveState, needsDesktopPatch, optionsSummary, writeJsonAtomic,
} from './config.mjs';
import { loadUpstream, claudeCodeHebrewFilesJson } from './upstream.mjs';
import { macBrowserFpMain } from './fp-mac.mjs';
import * as mac from './macos.mjs';
import { ensureIdentity, localRequirement } from './signing-identity.mjs';
import { hebrewKeepCode } from './hebrew-keep.mjs';
import { log } from './log.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ICON = path.join(REPO_ROOT, 'mac', 'assets', 'Claude-RTL.icns');
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';

// ---- payloads ----------------------------------------------------------------

/**
 * The renderer and main-process payloads for these options, assembled exactly
 * as patch.ps1 does (see "Phase 1: ASAR Injection" there), plus the macOS
 * rewrite of the browser fingerprint fix.
 * Returns { renderer, main, fpPreload, fpEnabled, warnings }.
 */
export function buildPayloads(blocks, cfg, { fpPreloadPath = P.fpPreload, fpPreloadHash = null } = {}) {
    const warnings = [];
    let renderer = '';
    if (cfg.rtl === 'on' || cfg.font.name) {
        renderer = blocks.RTL_INJECTION_CODE
            .split('__RTL_CUSTOM_FONT__').join(cfg.font.name)
            .split('__RTL_CUSTOM_FONT_SCOPE__').join(cfg.font.scope)
            .split('__RTL_CUSTOM_FONT_PLACEMENT__').join(cfg.font.placement)
            .split("'__RTL_TEXT_MODE__'").join("'" + cfg.rtl + "'");
    }
    if (cfg.hebrewUi !== 'off' || cfg.forceEnLocale !== 'off') {
        const keepLtr = cfg.forceEnLocale !== 'off' ? 'on' : 'off';
        const ui = blocks.HEBREW_UI_CODE
            .split("'__HEBREW_UI_MODE__'").join("'" + cfg.hebrewUi + "'")
            .split("'__HEBREW_UI_KEEP_LTR__'").join("'" + keepLtr + "'")
            .split("'__HEBREW_UI_APPLY_ID__'").join("'" + cfg.hebrewUiApplyId + "'");
        // Before upstream's code: it decides what that code finds in localStorage.
        renderer = [renderer, hebrewKeepCode(cfg), ui].filter(Boolean).join('\n').trim();
    }
    // The ASAR helper recognizes an already-patched renderer file by this marker.
    if (renderer && !renderer.includes('CLAUDE RTL PATCH START')) {
        const mark = '// --- CLAUDE RTL ' + 'PATCH';
        renderer = mark + ' START ---\n' + renderer + '\n' + mark + ' END ---';
    }

    let main = '';
    let fpEnabled = false;
    if (cfg.browserFp === 'on') {
        try {
            let fp = macBrowserFpMain(blocks.BROWSER_FP_MAIN_CODE, fpPreloadPath);
            if (fpPreloadHash) fp = fp.split('__BROWSER_FP_PRELOAD_SHA256__').join(fpPreloadHash);
            main += '\n' + fp;
            fpEnabled = true;
        } catch (e) {
            warnings.push(e.message + ' -- option D left out of this build.');
        }
    }
    if (cfg.forceEnLocale !== 'off') {
        main += '\n' + blocks.FORCE_EN_LOCALE_MAIN_CODE.split("'__FORCE_EN_LOCALE__'").join("'" + cfg.forceEnLocale + "'");
    }
    main = main.trim();
    if (main) main = '// --- CLAUDE RTL MAIN PATCH START ---\n' + main + '\n// --- CLAUDE RTL MAIN PATCH END ---';
    return { renderer, main, fpPreload: fpEnabled ? blocks.BROWSER_FP_PRELOAD_CODE : null, fpEnabled, warnings };
}

// ---- locating Claude ---------------------------------------------------------

export function targetPath(cfg, state = loadState()) {
    if (cfg.mode === 'copy') return COPY_TARGET;
    if (state.mode === 'in-place' && state.target) return state.target;
    for (const c of SOURCE_CANDIDATES) {
        const i = mac.appInfo(c);
        if (i && i.bundleId === mac.BUNDLE_ID) return c;
    }
    return SOURCE_CANDIDATES[0];
}

/**
 * The newest untouched, Anthropic-signed Claude to build from: the installed
 * app, a copy that Claude's updater just replaced with a stock version, or the
 * in-place backup. `verify` also checks the signature seal (a few seconds).
 */
export function findSource(cfg, state = loadState(), { verify = true } = {}) {
    const seen = new Set();
    const candidates = [];
    const consider = (p, kind) => {
        if (!p || seen.has(p)) return;
        seen.add(p);
        const i = mac.appInfo(p);
        if (!i || i.bundleId !== mac.BUNDLE_ID || i.patched) return;
        candidates.push({ ...i, kind });
    };
    for (const c of SOURCE_CANDIDATES) consider(c, 'installed');
    consider(targetPath(cfg, state), 'target');
    if (state.backupPath) consider(state.backupPath, 'backup');
    const rank = { installed: 0, target: 1, backup: 2 };
    candidates.sort((a, b) => mac.compareVersions(b.version, a.version) || rank[a.kind] - rank[b.kind]);
    for (const c of candidates) {
        const sig = mac.signingInfo(c.path);
        if (!sig.anthropic) { log.warn('Skipping ' + c.path + ': not signed by Anthropic.'); continue; }
        if (verify && !mac.verifySignature(c.path)) { log.warn('Skipping ' + c.path + ': its signature seal is broken.'); continue; }
        return c;
    }
    return null;
}

// ---- lock --------------------------------------------------------------------

export function withLock(fn) {
    fs.mkdirSync(path.dirname(P.lock), { recursive: true });
    let fd;
    try { fd = fs.openSync(P.lock, 'wx'); }
    catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const pid = parseInt(fs.readFileSync(P.lock, 'utf8'), 10);
        let alive = false;
        try { if (pid) { process.kill(pid, 0); alive = true; } } catch (_) {}
        if (alive) throw new Error('another patcher run is in progress (pid ' + pid + ')');
        fs.rmSync(P.lock, { force: true });
        fd = fs.openSync(P.lock, 'wx');
    }
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    try { return fn(); } finally { fs.rmSync(P.lock, { force: true }); }
}

// ---- side settings: option C (app language) and F (Claude Code in Hebrew) ----

/**
 * Option C on macOS: Chromium takes a Mac app's locale from AppleLanguages, not
 * from --lang, so the English locale is also pinned in Claude's own defaults
 * domain (both copies share it). The previous value is kept and restored.
 */
export function syncAppLanguages(cfg, state) {
    const want = cfg.forceEnLocale;
    if (want !== 'off') {
        const cur = mac.appLanguages();
        if (!state.appLanguages) state.appLanguages = { prev: cur };
        if (!cur || cur[0] !== want || cur.length !== 1) {
            mac.setAppLanguages([want]);
            log.ok('Claude\'s app language pinned to ' + want + ' (keeps the window layout left-to-right).');
        }
        state.appLanguages.set = want;
    } else if (state.appLanguages) {
        mac.setAppLanguages(state.appLanguages.prev);
        delete state.appLanguages;
        log.ok('Claude\'s app language follows macOS again.');
    }
}

export function claudeCodeDir() {
    return path.join(os.homedir(), '.claude');
}

/** Installs ('on') or removes ('off') option F with upstream's helper. Never throws. */
export function syncClaudeCodeHebrew(want, blocks, nodePath) {
    const dir = claudeCodeDir();
    let work = null;
    try {
        if (want !== 'on') {
            let known = false;
            try { known = Object.keys(JSON.parse(fs.readFileSync(P.ccManifest, 'utf8'))).some((k) => k.toLowerCase() === dir.toLowerCase()); } catch (_) {}
            if (!known) return false;
        }
        fs.mkdirSync(P.work, { recursive: true });
        work = fs.mkdtempSync(path.join(P.work, 'cc-'));
        const helper = path.join(work, 'claude-code-hebrew.cjs');
        fs.writeFileSync(helper, blocks.CLAUDE_CODE_HEBREW_HELPER);
        let args;
        if (want === 'on') {
            const files = path.join(work, 'files.json');
            fs.writeFileSync(files, claudeCodeHebrewFilesJson(blocks.CLAUDE_CODE_HEBREW_FILES));
            args = [helper, 'install', dir, files, P.ccManifest, nodePath];
        } else {
            args = [helper, 'remove', dir, P.ccManifest];
        }
        const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
        let report = null;
        try { report = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch (_) {}
        if (!report || !report.ok) {
            log.warn('Claude Code in Hebrew: ' + ((report && report.error) || (r.stderr || r.stdout || 'failed').trim()));
            return false;
        }
        for (const n of report.notes || []) if (n) log.info('Claude Code in Hebrew: ' + n);
        if (want === 'on') {
            log.ok('Claude Code in Hebrew set up in ' + dir + ' (hooks: ' + report.hooks + ', output style: ' + report.outputStyle +
                ', CLAUDE.md: ' + report.claudeMd + '). New Claude Code sessions pick it up.');
        } else {
            log.ok('Claude Code in Hebrew removed from ' + dir + '.');
        }
        return true;
    } catch (e) {
        log.warn('Claude Code in Hebrew: ' + e.message);
        return false;
    } finally {
        if (work) fs.rmSync(work, { recursive: true, force: true });
    }
}

// ---- build -------------------------------------------------------------------

function writePreload(code) {
    fs.mkdirSync(path.dirname(P.fpPreload), { recursive: true });
    const tmp = P.fpPreload + '.tmp';
    fs.writeFileSync(tmp, code);
    fs.renameSync(tmp, P.fpPreload);
    return crypto.createHash('sha256').update(Buffer.from(code, 'utf8')).digest('hex');
}

/**
 * Builds a patched bundle at `staging` from `source`. Returns the helper report.
 * Nothing outside `staging` and the work dir is touched (except the browser
 * fingerprint preload, which lives in the state dir).
 */
export function buildPatchedBundle({ source, staging, blocks, cfg, copyMode }) {
    log.step('Cloning Claude ' + source.version + ' from ' + source.path);
    mac.cloneBundle(source.path, staging);

    const res = path.join(staging, 'Contents', 'Resources');
    const asar = path.join(res, 'app.asar');
    if (!fs.existsSync(asar)) throw new Error('app.asar not found in ' + source.path);

    log.step('Phase 1: ASAR injection');
    const oldHash = mac.asarHeaderHash(asar);
    log.info('Original header hash: ' + oldHash);
    let fpHash = null;
    if (cfg.browserFp === 'on') {
        try { fpHash = writePreload(blocks.BROWSER_FP_PRELOAD_CODE); log.info('Browser fingerprint preload written to ' + P.fpPreload); }
        catch (e) { log.warn('Browser fingerprint preload skipped: ' + e.message); }
    } else {
        fs.rmSync(P.fpPreload, { force: true });
    }
    const pay = buildPayloads(blocks, cfg, { fpPreloadHash: fpHash });
    for (const w of pay.warnings) log.warn(w);
    if (cfg.rtl === 'on') log.ok('RTL text fix enabled (Hebrew/Arabic text direction in chats)');
    else log.ok('RTL text fix off: text direction is left to Claude');
    if (cfg.font.name) log.ok('Custom font: \'' + cfg.font.name + '\' (' + cfg.font.scope + ', ' + cfg.font.placement + '); must be installed on this Mac');
    if (cfg.hebrewUi !== 'off') log.ok('Hebrew interface: ' + cfg.hebrewUi);
    if (cfg.forceEnLocale !== 'off') log.ok('English app locale: ' + cfg.forceEnLocale);
    if (pay.fpEnabled) log.ok('Browser fingerprint fix enabled (macOS Chrome identity)');

    const work = path.dirname(staging);
    const helper = path.join(work, 'asar-patch.cjs');
    const rFile = path.join(work, 'renderer-payload.js');
    const mFile = path.join(work, 'main-payload.js');
    fs.writeFileSync(helper, blocks.ASAR_HELPER_CODE);
    fs.writeFileSync(rFile, pay.renderer);
    fs.writeFileSync(mFile, pay.main);
    const tmpAsar = asar + '.new';
    fs.rmSync(tmpAsar, { force: true });
    log.info('Patching app.asar directly (no extraction)...');
    const r = spawnSync(process.execPath, [helper, asar, tmpAsar, rFile, mFile], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    let report = null;
    try { report = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch (_) {}
    if (r.status !== 0 || !report || !report.ok) {
        throw new Error('ASAR patch failed: ' + ((report && report.error) || (r.stderr || r.stdout || 'exit ' + r.status).trim()));
    }
    log.info('Main-process entry: ' + report.mainEntry + ' (' + report.main + ')');
    log.ok('Injected renderer code into ' + report.injected.length + ' file(s); skipped ' + report.skipped.length + ' Node-side bundle(s).');
    for (const f of report.notUtf8) log.warn('Left unchanged (not valid UTF-8): ' + f);
    if (pay.fpEnabled && report.assumptions) {
        if (!report.assumptions.previewSessions) log.warn('Browser fingerprint fix: this Claude version no longer creates its built-in browser the way the fix expects; it will likely do nothing.');
        if (report.assumptions.uaReset === 'changed') log.warn('Browser fingerprint fix: Claude\'s browser tools reset the user agent differently now.');
    }
    log.info('ASAR rewritten and verified in ' + report.seconds.toFixed(1) + 's (' + report.files + ' entries, ' + (report.bytes / 1048576).toFixed(1) + ' MB).');
    fs.renameSync(tmpAsar, asar);

    log.step('Phase 2: integrity hash and bundle identity');
    const newHash = mac.asarHeaderHash(asar);
    log.info('New header hash: ' + newHash);
    const plist = path.join(staging, 'Contents', 'Info.plist');
    const info = mac.readPlist(plist);
    const ig = info.ElectronAsarIntegrity && info.ElectronAsarIntegrity['Resources/app.asar'];
    let digest = 'absent';
    if (ig) {
        if (ig.hash !== oldHash) throw new Error('Info.plist integrity hash does not match the original app.asar; refusing to continue.');
        mac.plistBuddy(plist, 'Set :ElectronAsarIntegrity:Resources/app.asar:hash ' + newHash);
        if (mac.readPlist(plist).ElectronAsarIntegrity['Resources/app.asar'].hash !== newHash) throw new Error('could not update the integrity hash in Info.plist');
        log.ok('ElectronAsarIntegrity updated in Info.plist (integrity checking stays on).');
        const newDict = mac.readPlist(plist).ElectronAsarIntegrity;
        const fwBin = path.join(staging, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Electron Framework');
        digest = mac.updateIntegrityDigest(fwBin, info.ElectronAsarIntegrity, newDict);
        if (digest === 'updated') log.ok('Integrity digest pinned in Electron Framework updated to match.');
        else log.info('Electron Framework pins no integrity digest (' + digest + ').');
    } else {
        log.warn('This Claude build has no ElectronAsarIntegrity entry; nothing to update.');
    }
    mac.setPlistString(plist, 'ClaudeRtlPatchVersion', PATCHER_VERSION);
    mac.setPlistString(plist, 'ClaudeRtlPatchSourceVersion', source.version);
    mac.setPlistString(plist, 'ClaudeRtlPatchOptions', optionsSummary(cfg));
    if (copyMode) {
        // CFBundleName stays: Electron and its fuses read it.
        mac.setPlistString(plist, 'CFBundleDisplayName', 'Claude RTL');
        if (fs.existsSync(ICON)) {
            fs.copyFileSync(ICON, path.join(res, 'electron.icns'));
            mac.deletePlistKey(plist, 'CFBundleIconName'); // else the asset-catalog icon wins
        }
    }

    log.step('Phase 3: signing');
    const ent = path.join(work, 'entitlements.plist');
    const e = mac.writeAdhocEntitlements(source.path, ent);
    log.info('Entitlements kept: ' + (e.kept.join(', ') || 'none'));
    if (e.dropped.length) log.info('Entitlements dropped (need Anthropic\'s team ID): ' + e.dropped.join(', '));
    const dr = mac.designatedRequirement(source.path);
    // A stable local identity, so macOS can remember privacy grants (Documents,
    // microphone ...) for the patched app. Without one, fall back to ad-hoc.
    let identity = null;
    try {
        identity = ensureIdentity(path.join(STATE_DIR, 'signing'));
        log.info('Signing identity: local certificate ' + identity.hash.slice(0, 12) + '...');
    } catch (err) {
        log.warn('Could not set up the local signing identity (' + err.message + '); falling back to an ad-hoc signature. ' +
            'macOS will then ask for Documents, microphone and similar permissions again after every re-patch.');
    }
    // Anthropic's requirement stays (Claude's updater checks an update against it),
    // but an ad-hoc signature can never satisfy it, so then it is dropped.
    const requirement = identity ? localRequirement(dr, identity.hash) : null;
    mac.signBundle(staging, ent, requirement, { framework: digest === 'updated', identity });
    if (!mac.verifySignature(staging)) throw new Error('the re-signed bundle does not verify');
    if (!mac.satisfiesDesignatedRequirement(staging)) {
        throw new Error('the re-signed bundle does not satisfy its own designated requirement (macOS could not remember its permissions)');
    }
    report.signing = identity ? 'identity' : 'adhoc';
    log.ok('Bundle signed (' + (identity ? 'local identity' : 'ad-hoc') + ') and verified' +
        (identity ? '; designated requirement kept for Claude\'s updater.' : '.'));
    return report;
}

// ---- apply / remove ----------------------------------------------------------

/** Moves `staging` to `target`, keeping the old bundle until the new one is in place. */
function swapIn(staging, target) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let old = null;
    if (fs.existsSync(target)) {
        old = path.join(P.work, 'old-' + Date.now() + '.app');
        try { mac.movePath(target, old); }
        catch (e) {
            throw new Error('macOS did not allow replacing ' + target + ' (' + e.code + '). ' +
                'Allow your terminal app under System Settings > Privacy & Security > App Management, then try again.');
        }
    }
    try { mac.movePath(staging, target); }
    catch (e) {
        if (old) { try { mac.movePath(old, target); } catch (_) {} }
        throw e;
    }
    if (old) {
        try { mac.removeBundle(old); } catch (e) { log.warn('Old bundle left at ' + old + ': ' + e.message); }
    }
    // Refresh Finder/Dock's view (icon, name) of a bundle in an Applications folder.
    if (/\/Applications\/[^/]+\.app$/.test(target)) mac.run(LSREGISTER, ['-f', target], { allowFail: true });
}

/**
 * Applies the patch with these options. opts: { launch, quitOthers, auto }.
 * Returns { built, target, version, wasRunning }.
 */
export function apply(cfg, opts = {}) {
    return withLock(() => {
        const state = loadState();
        const blocks = loadUpstream(REPO_ROOT, { allowUnsigned: !!opts.allowUnsigned }).blocks;
        const nodePath = cfg.nodePath || process.env.CLAUDE_RTL_NODE || process.execPath;

        syncAppLanguages(cfg, state);
        saveState(state);

        let result = { built: false };
        if (!needsDesktopPatch(cfg)) {
            log.step('No Claude Desktop option is on');
            if (state.installed) removeDesktop(cfg, state, { relaunch: false });
            else log.info('Claude Desktop is left untouched.');
        } else {
            result = applyDesktop(cfg, state, opts, blocks);
        }

        log.step('Claude Code in Hebrew (F): ' + cfg.claudeCodeHebrew);
        if (!syncClaudeCodeHebrew(cfg.claudeCodeHebrew, blocks, nodePath) && cfg.claudeCodeHebrew === 'off') log.info('Nothing to change.');
        const after = loadState();
        after.claudeCodeHebrew = cfg.claudeCodeHebrew;
        saveState(after);
        if (result.launchAfter) mac.launchApp(result.target);
        return result;
    });
}

function applyDesktop(cfg, state, opts, blocks) {
    const copyMode = cfg.mode === 'copy';
    const target = targetPath(cfg, state);
    log.step('Finding Claude Desktop');
    const source = findSource(cfg, state);
    if (!source) {
        throw new Error('No untouched, Anthropic-signed Claude Desktop was found in /Applications. ' +
            'Install it from https://claude.ai/download (or let it update), then run the patcher again.');
    }
    log.ok('Source: Claude ' + source.version + ' at ' + source.path + (source.kind === 'installed' ? '' : ' (' + source.kind + ')'));
    log.info('Target: ' + target + (copyMode ? ' (separate copy; the original is not modified)' : ' (in place)'));

    // If the previous mode left a bundle elsewhere, clean it up.
    if (state.installed && state.target && state.target !== target) {
        log.info('Mode changed: removing the previous patched app at ' + state.target);
        removeDesktop(cfg, state, { relaunch: false });
    }

    fs.mkdirSync(P.work, { recursive: true });
    const buildDir = fs.mkdtempSync(path.join(P.work, 'build-'));
    const staging = path.join(buildDir, path.basename(target));
    try {
        const built = buildPatchedBundle({ source, staging, blocks, cfg, copyMode });

        log.step('Installing');
        // In place: keep an untouched clone first, for "remove".
        if (!copyMode && source.kind !== 'backup') {
            const backup = path.join(P.backup, 'Claude.app');
            mac.cloneBundle(source.path, backup);
            state.backupPath = backup;
            state.backupVersion = source.version;
            log.ok('Backup of the original kept at ' + backup);
        }
        let wasRunning = mac.quitApp(target);
        if (wasRunning) log.info('Closed the running ' + path.basename(target));
        if (copyMode && opts.quitOthers) {
            for (const c of SOURCE_CANDIDATES) {
                if (c !== target && mac.quitApp(c)) { log.info('Closed ' + c + ' (the patched copy shares its data and cannot run beside it)'); wasRunning = true; }
            }
        }
        swapIn(staging, target);
        log.ok('Patched Claude ' + source.version + ' installed at ' + target);

        Object.assign(state, {
            installed: true, mode: cfg.mode, target, sourceVersion: source.version, sourcePath: source.path,
            patchedAt: new Date().toISOString(), patcherVersion: PATCHER_VERSION, options: optionsSummary(cfg),
            signing: built.signing,
        });
        saveState(state);
        clearFailures();
        return { built: true, target, version: source.version, wasRunning, launchAfter: opts.launch === true || (opts.launch !== false && wasRunning) };
    } finally {
        fs.rmSync(buildDir, { recursive: true, force: true });
    }
}

/** Takes the patched app away: deletes the copy, or restores the in-place backup. */
export function removeDesktop(cfg, state, { relaunch = true } = {}) {
    const target = state.target;
    if (!state.installed || !target) { log.info('No patched Claude is installed.'); return false; }
    const wasRunning = mac.quitApp(target);
    if (state.mode === 'in-place') {
        const b = state.backupPath && mac.appInfo(state.backupPath);
        if (b && !b.patched) {
            const old = path.join(P.work, 'old-' + Date.now() + '.app');
            fs.mkdirSync(P.work, { recursive: true });
            if (fs.existsSync(target)) mac.movePath(target, old);
            mac.movePath(state.backupPath, target);
            try { mac.removeBundle(old); } catch (_) {}
            log.ok('Original Claude ' + b.version + ' restored at ' + target);
        } else {
            const cur = mac.appInfo(target);
            if (cur && !cur.patched) log.info(target + ' is already an untouched Claude ' + cur.version + '.');
            else log.warn('No backup of the original was found. Reinstall Claude from https://claude.ai/download.');
        }
        delete state.backupPath; delete state.backupVersion;
    } else {
        const how = mac.removeBundle(target);
        log.ok('Patched copy ' + (how === 'trashed' ? 'moved to the Trash' : 'removed') + ': ' + target);
    }
    fs.rmSync(P.fpPreload, { force: true });
    state.installed = false;
    delete state.target; delete state.sourceVersion; delete state.patchedAt; delete state.options;
    saveState(state);
    if (relaunch && wasRunning) {
        const orig = state.mode === 'in-place' ? target : SOURCE_CANDIDATES.find((c) => mac.appInfo(c));
        if (orig) mac.launchApp(orig);
    }
    return true;
}

/** "Remove the patch": the app, option C's language pin and option F. */
export function removeAll(cfg, opts = {}) {
    return withLock(() => {
        const state = loadState();
        log.step('Removing the patch');
        removeDesktop(cfg, state, { relaunch: opts.relaunch !== false });
        syncAppLanguages({ ...cfg, forceEnLocale: 'off' }, state);
        saveState(state);
        let blocks = null;
        try { blocks = loadUpstream(REPO_ROOT, { allowUnsigned: true }).blocks; } catch (_) {}
        if (blocks) syncClaudeCodeHebrew('off', blocks, cfg.nodePath || process.execPath);
    });
}

// ---- automatic re-apply ------------------------------------------------------

function loadFailures() { try { return JSON.parse(fs.readFileSync(P.failures, 'utf8')); } catch (_) { return {}; } }
function clearFailures() { fs.rmSync(P.failures, { force: true }); }

/**
 * Decides whether the installed patch needs rebuilding:
 * 'pristine'  -- Claude's updater replaced the patched app with a stock one;
 * 'newer'     -- a newer untouched Claude is installed than the one patched;
 * 'resign'    -- patched before the local signing identity existed (state.signing unset);
 * 'missing'   -- the in-place app is gone; null when nothing is needed.
 */
export function autoCheck(cfg, state = loadState()) {
    if (!state.installed || !state.target) return null;
    const t = mac.appInfo(state.target);
    if (!t) return state.mode === 'in-place' ? { reason: 'missing' } : null;
    if (!t.patched) return { reason: 'pristine', version: t.version };
    // Patched by a version that signed ad-hoc with a requirement it could never
    // satisfy: macOS kept asking for Documents/microphone permissions. Re-sign once.
    if (state.signing === undefined) return { reason: 'resign', version: t.version, running: mac.isRunning(state.target) };
    const src = findSource(cfg, state, { verify: false });
    if (src && mac.compareVersions(src.version, t.patchSourceVersion) > 0) {
        return { reason: 'newer', version: src.version, running: mac.isRunning(state.target) };
    }
    return null;
}

/** One watcher run. Returns what it did, for the log. */
export function autoRun(cfg, { checkOnly = false } = {}) {
    const state = loadState();
    const need = autoCheck(cfg, state);
    if (!need) return { action: 'none' };
    if (checkOnly) return { action: 'needed', ...need };
    // A newer Claude while the patched (older) one is open: wait for it to close
    // instead of interrupting work; the next watcher run picks it up.
    if ((need.reason === 'newer' || need.reason === 'resign') && need.running) {
        if (need.reason === 'resign') {
            log.info('The patched Claude will be re-signed (so macOS can remember its permissions) once Claude is closed.');
            return { action: 'postponed', ...need };
        }
        log.info('Claude ' + need.version + ' is available; the patch will be re-applied once Claude is closed.');
        return { action: 'postponed', ...need };
    }
    const f = loadFailures();
    if (f.version === need.version && f.count >= 3) {
        log.warn('Re-applying for Claude ' + need.version + ' failed ' + f.count + ' times; not retrying until the patcher is run by hand.');
        return { action: 'gave-up', ...need };
    }
    try {
        const r = apply(cfg, { auto: true });
        mac.notify('Claude RTL', (process.env.CLAUDE_RTL_LANG === 'en' ? 'Patch re-applied to Claude ' : 'הפאץ\' הוחל מחדש על Claude ') + (r.version || ''));
        return { action: 'applied', ...need };
    } catch (e) {
        const count = f.version === need.version ? (f.count || 0) + 1 : 1;
        writeJsonAtomic(P.failures, { version: need.version, count, last: new Date().toISOString(), error: e.message });
        log.error('Automatic re-apply failed: ' + e.message);
        if (count === 3) mac.notify('Claude RTL', 'Automatic re-apply failed: ' + e.message);
        throw e;
    }
}

// ---- status ------------------------------------------------------------------

export function status(cfg) {
    const state = loadState();
    const installed = SOURCE_CANDIDATES.map(mac.appInfo).find((i) => i && i.bundleId === mac.BUNDLE_ID) || null;
    const target = state.target ? mac.appInfo(state.target) : mac.appInfo(targetPath(cfg, state));
    return { state, installed, target };
}
