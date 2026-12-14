// Command-line switches: upstream patch.ps1's parameter names and values
// (-Rtl off, -CustomFont Heebo, ...), accepted as --rtl off / --custom-font Heebo
// as well as in their PowerShell spelling.

import {
    FONT_NAME_RE, setHebrewUi, toOnOff, toLocale, toHebrewUi, toScope, toPlacement, toMode,
} from './config.mjs';

const VALUE_FLAGS = {
    rtl: 'rtl', customfont: 'font', arabicscriptfont: 'font', customfontscope: 'scope',
    customfontplacement: 'placement', forceenglishlocale: 'locale', fixbrowserfingerprint: 'fp',
    hebrewui: 'hebrewUi', claudecodehebrew: 'cc', mode: 'mode', lang: 'lang', autoupdate: 'autoUpdate',
};
const BOOL_FLAGS = {
    apply: 'apply', remove: 'remove', uninstall: 'remove', restore: 'remove', status: 'status',
    auto: 'auto', check: 'check', shortcut: 'shortcut', menu: 'menu', console: 'menu', gui: 'gui', launch: 'launch',
    nolaunch: 'noLaunch', yes: 'yes', y: 'yes', allowunsigned: 'allowUnsigned', help: 'help', h: 'help',
};

export function parseArgs(argv) {
    const out = { set: {}, act: {} };
    for (let i = 0; i < argv.length; i++) {
        let a = argv[i];
        if (!/^--?[A-Za-z]/.test(a)) throw new Error('unexpected argument: ' + a);
        let val = null;
        const eq = a.indexOf('=');
        if (eq > 0) { val = a.slice(eq + 1); a = a.slice(0, eq); }
        const key = a.replace(/^-+/, '').replace(/[-_]/g, '').toLowerCase();
        if (key in VALUE_FLAGS) {
            if (val === null) {
                if (i + 1 >= argv.length) throw new Error(a + ' needs a value');
                val = argv[++i];
            }
            out.set[VALUE_FLAGS[key]] = val;
        } else if (key in BOOL_FLAGS) {
            out.act[BOOL_FLAGS[key]] = true;
        } else {
            throw new Error('unknown option: ' + a);
        }
    }
    return out;
}

/** Applies parsed switches to the config; returns a list of problems. */
export function applySwitches(cfg, set) {
    const bad = [];
    const take = (name, v, conv, assign) => {
        if (v === undefined) return;
        const c = conv(v);
        if (c === null) bad.push('--' + name + ' ' + v); else assign(c);
    };
    take('rtl', set.rtl, toOnOff, (v) => { cfg.rtl = v; });
    if (set.font !== undefined) {
        if (String(set.font).toLowerCase() === 'none' || set.font === '') cfg.font.name = '';
        else if (FONT_NAME_RE.test(set.font)) cfg.font.name = set.font;
        else bad.push('--custom-font ' + set.font);
    }
    take('custom-font-scope', set.scope, toScope, (v) => { cfg.font.scope = v; });
    take('custom-font-placement', set.placement, toPlacement, (v) => { cfg.font.placement = v; });
    take('force-english-locale', set.locale, toLocale, (v) => { cfg.forceEnLocale = v; });
    take('fix-browser-fingerprint', set.fp, toOnOff, (v) => { cfg.browserFp = v; });
    take('hebrew-ui', set.hebrewUi, toHebrewUi, (v) => setHebrewUi(cfg, v));
    take('claude-code-hebrew', set.cc, toOnOff, (v) => { cfg.claudeCodeHebrew = v; });
    take('mode', set.mode, toMode, (v) => { cfg.mode = v; });
    take('lang', set.lang, (v) => (['he', 'en'].includes(String(v).toLowerCase()) ? String(v).toLowerCase() : null), (v) => { cfg.lang = v; });
    return bad;
}

