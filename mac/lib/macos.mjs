// Thin wrappers around the macOS tools the patcher needs. All of them ship with
// macOS itself (no Xcode needed): plutil, PlistBuddy, codesign, defaults, cp,
// ps, osascript, open.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

export const BUNDLE_ID = 'com.anthropic.claudefordesktop';
export const ANTHROPIC_TEAM = 'Q6L2SF6YDW';
const PLISTBUDDY = '/usr/libexec/PlistBuddy';

export function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
    if (r.error) throw r.error;
    if (r.status !== 0 && !opts.allowFail) {
        const msg = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(-6).join(' | ');
        throw new Error(cmd + ' ' + args.join(' ') + ' failed (' + r.status + '): ' + msg);
    }
    return r;
}

// ---- plist -------------------------------------------------------------------

export function readPlist(file) {
    const r = run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]);
    return JSON.parse(r.stdout);
}

export function plistBuddy(file, ...commands) {
    const args = [];
    for (const c of commands) args.push('-c', c);
    run(PLISTBUDDY, [...args, file]);
}

/** Sets (or adds) a string key at the top level of a plist. */
export function setPlistString(file, key, value) {
    const q = '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
    const r = run(PLISTBUDDY, ['-c', 'Print :' + key, file], { allowFail: true });
    if (r.status === 0) plistBuddy(file, 'Set :' + key + ' ' + q);
    else plistBuddy(file, 'Add :' + key + ' string ' + q);
}

export function deletePlistKey(file, key) {
    run(PLISTBUDDY, ['-c', 'Delete :' + key, file], { allowFail: true });
}

// ---- bundles -----------------------------------------------------------------

export function appInfo(appPath) {
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    if (!fs.existsSync(plistPath)) return null;
    let p;
    try { p = readPlist(plistPath); } catch (_) { return null; }
    return {
        path: appPath,
        plistPath,
        bundleId: p.CFBundleIdentifier || '',
        version: p.CFBundleShortVersionString || p.CFBundleVersion || '0',
        patched: typeof p.ClaudeRtlPatchVersion === 'string' && p.ClaudeRtlPatchVersion !== '',
        patchVersion: p.ClaudeRtlPatchVersion || '',
        patchSourceVersion: p.ClaudeRtlPatchSourceVersion || '',
        patchOptions: p.ClaudeRtlPatchOptions || '',
        integrity: p.ElectronAsarIntegrity || null,
        executable: p.CFBundleExecutable || 'Claude',
    };
}

/** -1 / 0 / 1 for dotted numeric versions ("19.9903.1"). */
export function compareVersions(a, b) {
    const pa = String(a || '0').split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '0').split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d) return d > 0 ? 1 : -1;
    }
    return 0;
}

/** APFS clone of a bundle (instant, no extra disk); plain copy elsewhere. */
export function cloneBundle(src, dest) {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const r = run('/bin/cp', ['-cRp', src, dest], { allowFail: true });
    if (r.status !== 0) {
        fs.rmSync(dest, { recursive: true, force: true });
        run('/usr/bin/ditto', [src, dest]);
    }
    run('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', dest], { allowFail: true });
}

/** rename(), or mv when the two paths are on different volumes. */
export function movePath(src, dest) {
    try { fs.renameSync(src, dest); }
    catch (e) {
        if (e.code !== 'EXDEV') throw e;
        run('/bin/mv', [src, dest]);
    }
}

/** Deletes a path; if macOS refuses (App Management), moves it to the Trash. */
export function removeBundle(p) {
    if (!fs.existsSync(p)) return 'absent';
    try { fs.rmSync(p, { recursive: true, force: true }); return 'deleted'; }
    catch (_) {
        const trash = path.join(os.homedir(), '.Trash', path.basename(p, '.app') + ' ' + Date.now() + '.app');
        try { movePath(p, trash); return 'trashed'; } catch (e2) { throw new Error('could not remove ' + p + ': ' + e2.message); }
    }
}

// ---- ASAR integrity ----------------------------------------------------------

/** SHA-256 of an ASAR's header JSON: what Electron checks against Info.plist. */
export function asarHeaderHash(asarPath) {
    const fd = fs.openSync(asarPath, 'r');
    try {
        const pre = Buffer.alloc(16);
        fs.readSync(fd, pre, 0, 16, 0);
        const size = pre.readUInt32LE(12);
        if (size <= 0 || size > 10 * 1024 * 1024) throw new Error('abnormal ASAR header size ' + size);
        const json = Buffer.alloc(size);
        fs.readSync(fd, json, 0, size, 16);
        return crypto.createHash('sha256').update(json).digest('hex');
    } finally { fs.closeSync(fd); }
}

// Electron 45+ also pins the whole ElectronAsarIntegrity dictionary: a SHA-256
// of it sits in Electron Framework (section __DATA_CONST,__asar_integrity),
// after this sentinel, followed by `used`, `version` and the digest
// (electron/shell/common/asar/integrity_digest.mm). The macOS counterpart of
// the hash upstream rewrites inside claude.exe.
export const INTEGRITY_DIGEST_SENTINEL = 'AGbevlPCksUGKNL8TSn7wGmJEuJsXb2A';

/** Electron's digest of an ElectronAsarIntegrity dictionary. */
export function integrityDictDigest(dict) {
    const h = crypto.createHash('sha256');
    for (const key of Object.keys(dict).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        h.update(key, 'utf8');
        h.update(String(dict[key].algorithm), 'utf8');
        h.update(String(dict[key].hash), 'utf8');
    }
    return h.digest();
}

/**
 * Rewrites the pinned digest in an Electron Framework binary (every slice of a
 * universal binary). Each slot must hold the digest of `oldDict`, else nothing
 * is written. Returns 'updated' | 'absent' (older Electron) | 'unused'.
 */
export function updateIntegrityDigest(linkPath, oldDict, newDict) {
    // Frameworks reach their binary through symlinks (X.framework/X ->
    // Versions/Current/X): write the real file, never replace the link.
    const binaryPath = fs.realpathSync(linkPath);
    const bin = fs.readFileSync(binaryPath);
    const sentinel = Buffer.from(INTEGRITY_DIGEST_SENTINEL, 'latin1');
    const oldDigest = integrityDictDigest(oldDict);
    const newDigest = integrityDictDigest(newDict);
    const slots = [];
    for (let i = bin.indexOf(sentinel); i !== -1; i = bin.indexOf(sentinel, i + 1)) slots.push(i);
    if (!slots.length) return 'absent';
    let used = 0;
    for (const i of slots) {
        const isUsed = bin[i + 32] !== 0, version = bin[i + 33];
        if (!isUsed) continue;
        if (version !== 1) throw new Error('unknown asar integrity digest version ' + version + ' in Electron Framework');
        if (!bin.subarray(i + 34, i + 66).equals(oldDigest)) {
            throw new Error('the integrity digest in Electron Framework does not match Info.plist; refusing to change it');
        }
        used++;
    }
    if (!used) return 'unused';
    for (const i of slots) if (bin[i + 32] !== 0) newDigest.copy(bin, i + 34);
    const tmp = binaryPath + '.rtl-tmp';
    fs.writeFileSync(tmp, bin, { mode: fs.statSync(binaryPath).mode });
    fs.renameSync(tmp, binaryPath);
    return 'updated';
}

// ---- code signing ------------------------------------------------------------

export function signingInfo(appPath) {
    const r = run('/usr/bin/codesign', ['-dvv', appPath], { allowFail: true });
    const text = (r.stderr || '') + (r.stdout || '');
    const team = /TeamIdentifier=(\S+)/.exec(text);
    return {
        signed: r.status === 0,
        team: team ? team[1] : '',
        adhoc: /Signature=adhoc/.test(text),
        anthropic: /Authority=Developer ID Application: Anthropic/.test(text) && team && team[1] === ANTHROPIC_TEAM,
    };
}

export function verifySignature(appPath) {
    return run('/usr/bin/codesign', ['--verify', appPath], { allowFail: true }).status === 0;
}

/**
 * True when the bundle satisfies its own designated requirement. A plain
 * `codesign --verify` exits 0 even when it does not ("valid on disk" but "does
 * not satisfy its designated Requirement" -- only visible in verbose output),
 * and macOS then cannot match the app to any privacy grant it stored.
 */
export function satisfiesDesignatedRequirement(appPath) {
    const r = run('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', appPath], { allowFail: true });
    const text = (r.stderr || '') + (r.stdout || '');
    return r.status === 0 && !/does not satisfy/i.test(text);
}

/** The app's designated requirement text ("identifier ... and anchor apple generic ..."). */
export function designatedRequirement(appPath) {
    const r = run('/usr/bin/codesign', ['-d', '-r-', appPath], { allowFail: true });
    const m = /designated => (.+)/.exec((r.stdout || '') + (r.stderr || ''));
    return m ? m[1].trim() : null;
}

// Entitlements an ad-hoc signature cannot carry: they name Anthropic's team or
// need a provisioning profile, and macOS refuses to launch an app that claims
// them without one. Everything else (virtualization for Cowork, camera,
// microphone, Apple Events, ...) is kept.
export function isRestrictedEntitlement(key) {
    return key === 'com.apple.application-identifier' ||
        key === 'keychain-access-groups' ||
        key.startsWith('com.apple.developer.');
}

/** Writes the source app's entitlements, minus the restricted ones, to `out`. */
export function writeAdhocEntitlements(appPath, out) {
    const r = run('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', appPath], { allowFail: true });
    let ents = {};
    const xml = (r.stdout || '').trim();
    if (xml.startsWith('<?xml')) {
        const tmp = out + '.src.plist';
        fs.writeFileSync(tmp, xml);
        try { ents = readPlist(tmp); } finally { fs.rmSync(tmp, { force: true }); }
    }
    const kept = {}, dropped = [];
    for (const [k, v] of Object.entries(ents)) {
        if (isRestrictedEntitlement(k)) dropped.push(k); else kept[k] = v;
    }
    fs.writeFileSync(out, JSON.stringify(kept));
    run('/usr/bin/plutil', ['-convert', 'xml1', out]);
    return { kept: Object.keys(kept), dropped };
}

/**
 * Signs what the patch changed, innermost first:
 * - Electron Framework (its integrity digest was rewritten), when `framework`;
 * - the Electron helper apps, which load that framework: their hardened runtime
 *   would reject a framework without Anthropic's team ID (library validation),
 *   so they are re-signed without it, keeping their own entitlements;
 * - the outer bundle (app.asar, Info.plist), also without hardened runtime.
 * Squirrel, Mantle, native modules and the rest keep Anthropic's signatures.
 *
 * `identity` is { hash, keychain } of the local signing identity (see
 * signing-identity.mjs); without it the signature is ad-hoc, which macOS cannot
 * tie a privacy grant to. `requirement` becomes the outer designated requirement.
 * It must be one the signature satisfies: Anthropic's own requirement, kept so
 * Claude's updater still accepts Anthropic-signed updates, cannot be satisfied
 * by an ad-hoc signature, so it is only ever passed together with an `or` clause
 * for the local identity (localRequirement) -- and the caller checks the result
 * with satisfiesDesignatedRequirement.
 */
export function signBundle(appPath, entitlementsFile, requirement, { framework = false, identity = null } = {}) {
    const id = identity ? ['--sign', identity.hash, '--keychain', identity.keychain] : ['--sign', '-'];
    const fw = path.join(appPath, 'Contents', 'Frameworks');
    if (framework) {
        // A framework is signed through its current version ("ambiguous bundle" otherwise).
        const efw = path.join(fw, 'Electron Framework.framework');
        const versioned = path.join(efw, 'Versions', 'Current');
        run('/usr/bin/codesign', ['--force', ...id, fs.existsSync(versioned) ? fs.realpathSync(versioned) : efw]);
        for (const name of fs.readdirSync(fw)) {
            if (/Helper.*\.app$/.test(name)) {
                run('/usr/bin/codesign', ['--force', ...id, '--preserve-metadata=entitlements', path.join(fw, name)]);
            }
        }
    }
    const args = ['--force', ...id, '--entitlements', entitlementsFile];
    if (requirement) args.push('-r=designated => ' + requirement);
    run('/usr/bin/codesign', [...args, appPath]);
}

// ---- processes ---------------------------------------------------------------

/** PIDs of processes whose executable lives in this bundle's Contents/MacOS. */
export function bundlePids(appPath) {
    const prefix = path.resolve(appPath) + '/Contents/MacOS/';
    const r = run('/bin/ps', ['-axo', 'pid=,args='], { allowFail: true });
    const pids = [];
    for (const line of (r.stdout || '').split('\n')) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (m && m[2].startsWith(prefix)) pids.push(Number(m[1]));
    }
    return pids;
}

export function isRunning(appPath) { return bundlePids(appPath).length > 0; }

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Quits the app at this path only (never another copy that shares its bundle
 * id): SIGTERM, which Electron treats as a normal quit, then SIGKILL after a
 * timeout. Returns true if it was running.
 */
export function quitApp(appPath, timeoutMs = 20000) {
    let pids = bundlePids(appPath);
    if (!pids.length) return false;
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch (_) {} }
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        sleep(300);
        pids = bundlePids(appPath);
        if (!pids.length) return true;
    }
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
    sleep(1000);
    return true;
}

export function launchApp(appPath) {
    if (process.env.CLAUDE_RTL_NO_LAUNCH) return; // tests
    run('/usr/bin/open', ['-n', appPath], { allowFail: true });
}

// ---- misc --------------------------------------------------------------------

export function notify(title, body) {
    const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    run('/usr/bin/osascript', ['-e', 'display notification "' + esc(body) + '" with title "' + esc(title) + '"'], { allowFail: true });
}

/** Installed font families, via AppKit (empty list if that fails). */
export function installedFontFamilies() {
    const r = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
        'ObjC.import("AppKit"); ObjC.deepUnwrap($.NSFontManager.sharedFontManager.availableFontFamilies).join("\\n")'],
    { allowFail: true });
    return r.status === 0 ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

export function systemLanguages() {
    const r = run('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], { allowFail: true });
    return (r.stdout || '').match(/[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*/g) || [];
}

/** Claude's own per-app language list (null when not set). */
export function appLanguages() {
    const r = run('/usr/bin/defaults', ['read', BUNDLE_ID, 'AppleLanguages'], { allowFail: true });
    if (r.status !== 0) return null;
    return (r.stdout || '').match(/[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*/g) || [];
}

export function setAppLanguages(list) {
    if (list && list.length) run('/usr/bin/defaults', ['write', BUNDLE_ID, 'AppleLanguages', '-array', ...list]);
    else run('/usr/bin/defaults', ['delete', BUNDLE_ID, 'AppleLanguages'], { allowFail: true });
}

export function macosVersion() {
    try { return execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(); } catch (_) { return ''; }
}
