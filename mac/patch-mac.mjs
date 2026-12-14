#!/usr/bin/env node
// Claude Desktop RTL patch -- macOS entry point.
//
//   node mac/patch-mac.mjs                 the patcher window (Hebrew or English)
//   node mac/patch-mac.mjs --console       the same in a text menu
//   node mac/patch-mac.mjs --apply         apply with the saved choices
//   node mac/patch-mac.mjs --remove        remove the patch
//   node mac/patch-mac.mjs --status
//
// Feature switches use the same names and values as upstream's patch.ps1, so
// its README examples translate one to one (-Rtl off -> --rtl off, ...):
//   --rtl on|off  --custom-font NAME|none  --custom-font-scope all|hebrew|arabic
//   --custom-font-placement everywhere|settings  --force-english-locale on|off|en-GB|en-US
//   --fix-browser-fingerprint on|off  --hebrew-ui auto|menu|off  --claude-code-hebrew on|off
// macOS only:  --mode copy|in-place  --auto-update on|off  --shortcut  --no-launch
//              --launch  --yes  --lang he|en  --auto [--check]  --allow-unsigned
//              --console (text menu instead of the window)
// A switch is saved and used every time the patch is applied, including
// automatic re-applies after Claude updates. Without --apply the menu opens
// with the switches already set.

import fs from 'node:fs';
import readline from 'node:readline';

import {
    P, STATE_DIR, FONT_NAME_RE, PATCHER_VERSION,
    loadConfig, saveConfig, loadState, setHebrewUi, toOnOff,
} from './lib/config.mjs';
import * as patcher from './lib/patcher.mjs';
import * as mac from './lib/macos.mjs';
import * as watcher from './lib/watcher.mjs';
import { log, color } from './lib/log.mjs';
import { t } from './lib/strings.mjs';
import { parseArgs, applySwitches } from './lib/cli.mjs';

const REPO = process.env.CLAUDE_RTL_REPO || 'Y-PLONI/claude-desktop-rtl-patch';
const REF = process.env.CLAUDE_RTL_REF || 'mac-support';

// ---- prompts -----------------------------------------------------------------

let rl = null;
/** A line of text (closes its readline right after, so raw key reads can follow). */
function ask(q) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise((resolve) => rl.question(q, (a) => { rl.close(); rl = null; resolve((a || '').trim()); }));
}

/** One key press, no Enter needed (the menu choice). Pasted keys queue up. */
const keyQueue = [];
function askKey(q) {
    process.stdout.write(q);
    if (!process.stdin.isTTY) return ask('');
    const take = () => {
        const k = keyQueue.shift();
        if (k === '\u0003' || k === '\u0004') { process.stdout.write('\n'); process.exit(130); } // Ctrl-C / Ctrl-D
        process.stdout.write((/^[\x20-\x7e]$/.test(k) ? k : '') + '\n');
        return k === '\r' || k === '\n' ? '' : k;
    };
    if (keyQueue.length) return Promise.resolve(take());
    return new Promise((resolve) => {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        const onEnd = () => process.exit(0);
        process.stdin.once('end', onEnd);
        process.stdin.once('data', (d) => {
            process.stdin.removeListener('end', onEnd);
            process.stdin.setRawMode(false);
            process.stdin.pause();
            keyQueue.push(...Array.from(d.toString('utf8')));
            resolve(take());
        });
    });
}

// ---- actions -----------------------------------------------------------------

function langOf(cfg) {
    if (cfg.lang) return cfg.lang;
    return (mac.systemLanguages()[0] || '').toLowerCase().startsWith('he') ? 'he' : 'en';
}

// macOS Terminal does not lay out right-to-left text, so the text menu is in
// English unless Hebrew was picked there explicitly (the window has both).
function consoleLang(cfg) { return cfg.consoleLang === 'he' ? 'he' : 'en'; }

function setAutoUpdate(cfg, on, L) {
    if (on) {
        watcher.installWatcher({ nodePath: cfg.nodePath || process.execPath, target: loadState().target });
        cfg.autoUpdate = true;
        log.ok(t(L, 'autoOn'));
    } else {
        watcher.uninstallWatcher();
        cfg.autoUpdate = false;
        log.ok(t(L, 'autoOff'));
    }
    saveConfig(cfg);
}

async function doApply(cfg, L, { interactive, noLaunch, forceLaunch, assumeYes, allowUnsigned }) {
    const firstCopy = cfg.mode === 'copy' && !mac.appInfo(patcher.targetPath(cfg));
    let quitOthers = false;
    if (cfg.mode === 'copy') {
        const others = ['/Applications/Claude.app'].filter((p) => mac.isRunning(p));
        if (others.length) {
            quitOthers = assumeYes || (interactive && yes(await ask(t(L, 'quitOriginal'))));
        }
    }
    console.log('\n' + t(L, 'applying'));
    const r = patcher.apply(cfg, { launch: noLaunch ? false : (forceLaunch || interactive || quitOthers ? true : undefined), quitOthers, allowUnsigned });
    console.log('\n' + color('32', t(L, 'done')));
    if (r.built && firstCopy && !process.env.CLAUDE_RTL_FROM_GUI) {
        console.log('\n' + color('33', t(L, 'firstRunTitle')));
        for (const line of t(L, 'firstRun')) console.log('  - ' + line);
    }
    if (r.built && interactive && !cfg.autoUpdate && fs.existsSync(P.installSh)) {
        if (yes(await ask('\n' + t(L, 'offerAuto')))) setAutoUpdate(cfg, true, L);
    } else if (r.built && cfg.autoUpdate) {
        // Refresh the watched paths (the target may have changed with the mode).
        try { watcher.installWatcher({ nodePath: cfg.nodePath || process.execPath, target: r.target }); } catch (_) {}
    }
}

function printStatus(cfg, L) {
    const s = patcher.status(cfg);
    const on = (v) => (v ? color('32', t(L, 'on')) : color('90', t(L, 'off')));
    console.log('  ' + t(L, 'claude') + ': ' + (s.installed ? s.installed.version + '  (' + s.installed.path + ')' : color('31', t(L, 'notFound'))));
    let pt;
    if (s.state.installed && s.target) {
        pt = s.target.patched ? color('32', t(L, 'patchedOf', s.target.patchSourceVersion)) : color('33', t(L, 'stockUpdated', s.target.version));
        pt += '  (' + s.target.path + ')';
    } else pt = color('90', t(L, 'notPatched'));
    console.log('  ' + t(L, 'patched') + ': ' + pt);
    console.log('  ' + t(L, 'mode') + ': ' + (cfg.mode === 'copy' ? t(L, 'modeCopy') : t(L, 'modeInPlace')));
    console.log('  ' + t(L, 'autoUpdate') + ': ' + on(watcher.isWatcherInstalled()));
    return on;
}

function printMenu(cfg, L) {
    console.clear();
    console.log(color('36', '=== ' + t(L, 'title') + ' ===') + color('90', '  (' + PATCHER_VERSION + ')') + '\n');
    const on = printStatus(cfg, L);
    const val = (v, extra) => on(v) + (extra ? color('90', '  ' + extra) : '');
    console.log('\n' + t(L, 'features'));
    console.log('  [A] ' + t(L, 'A') + ': ' + val(cfg.rtl === 'on'));
    console.log('  [B] ' + t(L, 'B') + ': ' + val(!!cfg.font.name, cfg.font.name ? cfg.font.name + ' / ' + cfg.font.scope + ' / ' + cfg.font.placement : ''));
    console.log('  [C] ' + t(L, 'C') + ': ' + val(cfg.forceEnLocale !== 'off', cfg.forceEnLocale !== 'off' ? cfg.forceEnLocale : ''));
    console.log('  [D] ' + t(L, 'D') + ': ' + val(cfg.browserFp === 'on'));
    console.log('  [E] ' + t(L, 'E') + ': ' + val(cfg.hebrewUi !== 'off', cfg.hebrewUi !== 'off' ? cfg.hebrewUi : ''));
    console.log('  [F] ' + t(L, 'F') + ': ' + val(cfg.claudeCodeHebrew === 'on'));
    console.log('  [M] ' + t(L, 'M') + ': ' + color('90', cfg.mode));
    console.log('\n' + t(L, 'actions'));
    for (const k of ['1', '2', '3', '4', '5', 'L', '0']) console.log('  [' + k + '] ' + t(L, 'a' + k));
}

async function fontFlow(cfg, L) {
    for (;;) {
        const name = await ask(t(L, 'fontName'));
        if (!name) return;
        if (name.toLowerCase() === 'none') { cfg.font.name = ''; return; }
        if (!FONT_NAME_RE.test(name)) { console.log(t(L, 'fontInvalid')); continue; }
        const fams = mac.installedFontFamilies();
        if (fams.length && !fams.some((f) => f.toLowerCase() === name.toLowerCase() || f.toLowerCase().startsWith(name.toLowerCase() + ' '))) {
            console.log(color('33', t(L, 'fontMissing', name)));
            const similar = fams.filter((f) => f.toLowerCase().includes(name.toLowerCase().slice(0, 4))).slice(0, 8);
            if (similar.length) console.log(t(L, 'fontSimilar', similar.join(', ')));
            if (!yes(await ask(t(L, 'fontAnyway')), false)) continue;
        }
        cfg.font.name = name;
        break;
    }
    const defScope = { arabic: '1', hebrew: '2', all: '3' }[cfg.font.scope] || '1';
    const s = (await ask(t(L, 'fontScope', defScope))) || defScope;
    cfg.font.scope = { 1: 'arabic', 2: 'hebrew', 3: 'all' }[s] || cfg.font.scope;
    const defPlace = cfg.font.placement === 'settings' ? '2' : '1';
    const p = (await ask(t(L, 'fontPlace', defPlace))) || defPlace;
    cfg.font.placement = p === '2' ? 'settings' : 'everywhere';
}

async function menu(cfg, flags) {
    for (;;) {
        const L = consoleLang(cfg);
        printMenu(cfg, L);
        const k = (await askKey('\n' + t(L, 'choose') + ': ')).toUpperCase();
        try {
            switch (k) {
                case 'A': cfg.rtl = cfg.rtl === 'on' ? 'off' : 'on'; break;
                case 'B': await fontFlow(cfg, L); break;
                case 'C': {
                    const a = await ask(t(L, 'localeQ'));
                    cfg.forceEnLocale = { 1: 'en-GB', 2: 'en-US', 3: 'off' }[a] || cfg.forceEnLocale;
                    break;
                }
                case 'D': cfg.browserFp = cfg.browserFp === 'on' ? 'off' : 'on'; break;
                case 'E': {
                    const a = await ask(t(L, 'hebrewQ'));
                    const v = { 1: 'auto', 2: 'menu', 3: 'off' }[a];
                    if (v) setHebrewUi(cfg, v);
                    if (v && v !== 'off' && cfg.forceEnLocale !== 'off') { console.log(color('33', t(L, 'hebrewWithC'))); await ask(t(L, 'pressEnter')); }
                    break;
                }
                case 'F': cfg.claudeCodeHebrew = cfg.claudeCodeHebrew === 'on' ? 'off' : 'on'; break;
                case 'M': {
                    const a = await ask(t(L, 'modeQ'));
                    if (a === '1') cfg.mode = 'copy';
                    if (a === '2') { cfg.mode = 'in-place'; console.log(color('33', t(L, 'modeInPlaceWarn'))); await ask(t(L, 'pressEnter')); }
                    break;
                }
                case '1': saveConfig(cfg); await doApply(cfg, L, { interactive: true, noLaunch: flags.noLaunch, allowUnsigned: flags.allowUnsigned }); await ask('\n' + t(L, 'pressEnter')); break;
                case '2': patcher.removeAll(cfg); watcher.uninstallWatcher(); cfg.autoUpdate = false; console.log(color('32', t(L, 'removed'))); await ask('\n' + t(L, 'pressEnter')); break;
                case '3': console.log(t(L, 'shortcutMade', watcher.createShortcut({ repo: REPO, ref: REF }))); await ask(t(L, 'pressEnter')); break;
                case '4': setAutoUpdate(cfg, !watcher.isWatcherInstalled(), L); await ask(t(L, 'pressEnter')); break;
                case '5': console.log(); printStatus(cfg, L); console.log('  ' + t(L, 'logAt', P.log)); await ask('\n' + t(L, 'pressEnter')); break;
                case 'L': cfg.consoleLang = L === 'he' ? 'en' : 'he'; break;
                case '0': case 'Q': case '': saveConfig(cfg); return;
                default: break;
            }
            saveConfig(cfg);
        } catch (e) {
            log.error(t(L, 'error') + ': ' + e.message);
            console.log(t(L, 'logAt', P.log));
            await ask(t(L, 'pressEnter'));
        }
    }
}

// The node the hooks (option F) and the watcher run: a path that survives
// upgrades (Homebrew's /opt/homebrew/bin/node, not its versioned Cellar path).
function stableNodePath(saved) {
    const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return null; } };
    const me = real(process.execPath);
    for (const p of [process.env.CLAUDE_RTL_NODE, saved, '/opt/homebrew/bin/node', '/usr/local/bin/node']) {
        if (p && real(p) === me) return p;
    }
    return process.env.CLAUDE_RTL_NODE || process.execPath;
}

// ---- main --------------------------------------------------------------------

async function main() {
    if (process.platform !== 'darwin') throw new Error('this is the macOS patcher; on Windows use install.ps1');
    const { set, act } = parseArgs(process.argv.slice(2));
    if (act.help) {
        const text = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1).filter((l, i, a) => a.slice(0, i + 1).every((x) => x.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n');
        console.log(text);
        return 0;
    }
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const cfg = loadConfig();
    cfg.nodePath = stableNodePath(cfg.nodePath);
    const bad = applySwitches(cfg, set);
    if (bad.length) throw new Error('invalid value: ' + bad.join(', '));
    saveConfig(cfg);
    const L = langOf(cfg);
    process.env.CLAUDE_RTL_LANG = L;

    if (act.auto) {
        log.quiet = !process.stdout.isTTY;
        const r = patcher.autoRun(cfg, { checkOnly: !!act.check });
        log.info('auto: ' + JSON.stringify(r));
        return act.check && r.action === 'needed' ? 10 : 0;
    }
    if (set.autoUpdate !== undefined) {
        const v = toOnOff(set.autoUpdate);
        if (!v) throw new Error('--auto-update must be on or off');
        setAutoUpdate(cfg, v === 'on', L);
    }
    if (act.shortcut) console.log(t(L, 'shortcutMade', watcher.createShortcut({ repo: REPO, ref: REF })));
    if (act.status) { printStatus(cfg, L); return 0; }
    if (act.remove) {
        patcher.removeAll(cfg);
        watcher.uninstallWatcher();
        cfg.autoUpdate = false; saveConfig(cfg);
        console.log(t(L, 'removed'));
        return 0;
    }
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    if (act.apply) {
        await doApply(cfg, L, { interactive: interactive && !act.yes, noLaunch: act.noLaunch, forceLaunch: act.launch, assumeYes: act.yes, allowUnsigned: act.allowUnsigned });
        return 0;
    }
    if (set.autoUpdate !== undefined || act.shortcut) return 0;
    // The patcher window, as upstream opens by default; -Console / --console
    // is the text menu, which is also the fallback.
    if (!act.menu && (act.gui || interactive)) {
        try {
            const { runGui } = await import('./lib/gui-server.mjs');
            await runGui({ openWindow: !process.env.CLAUDE_RTL_GUI_HEADLESS });
            return 0;
        } catch (e) {
            log.warn('The patcher window could not open (' + e.message + '); using the text menu.');
        }
    }
    if (!interactive) { printStatus(cfg, L); console.log('\n(--apply to apply, --help for options)'); return 0; }
    await menu(cfg, act);
    return 0;
}

main().then((code) => { if (rl) rl.close(); process.exitCode = code; }, (e) => {
    if (rl) rl.close();
    log.error(e.message);
    console.error('Log: ' + P.log);
    process.exitCode = 1;
});
