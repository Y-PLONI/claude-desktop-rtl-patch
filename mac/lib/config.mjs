// Persisted choices (config.json) and what was done (state.json), the macOS
// counterpart of upstream's %ProgramData%\ClaudeRtlPatch\*.txt files. Choices
// survive automatic re-patches after Claude updates.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PATCHER_VERSION = 'mac-1.0.0';

export const STATE_DIR = process.env.CLAUDE_RTL_STATE_DIR ||
    path.join(os.homedir(), 'Library', 'Application Support', 'ClaudeRtlPatch');

export const P = {
    config: path.join(STATE_DIR, 'config.json'),
    state: path.join(STATE_DIR, 'state.json'),
    fpPreload: path.join(STATE_DIR, 'fp-preload.js'),
    ccManifest: path.join(STATE_DIR, 'claude-code-hebrew.json'),
    failures: path.join(STATE_DIR, 'auto-failures.json'),
    lock: path.join(STATE_DIR, 'patch.lock'),
    logDir: path.join(STATE_DIR, 'logs'),
    log: path.join(STATE_DIR, 'logs', 'patch.log'),
    work: path.join(STATE_DIR, 'work'),
    backup: path.join(STATE_DIR, 'backup'),
    repo: path.join(STATE_DIR, 'repo'),
    installSh: path.join(STATE_DIR, 'install.sh'),
};

export const COPY_TARGET = process.env.CLAUDE_RTL_COPY_TARGET || path.join(os.homedir(), 'Applications', 'Claude-RTL.app');
export const SOURCE_CANDIDATES = process.env.CLAUDE_RTL_SOURCES
    ? process.env.CLAUDE_RTL_SOURCES.split(':').filter(Boolean)   // tests only
    : ['/Applications/Claude.app', path.join(os.homedir(), 'Applications', 'Claude.app')];

export const FONT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._\-]{0,62}$/;

export const DEFAULTS = {
    rtl: 'on',                 // A
    font: { name: '', scope: 'arabic', placement: 'everywhere' }, // B
    forceEnLocale: 'off',      // C: off | en-GB | en-US
    browserFp: 'off',          // D
    hebrewUi: 'off',           // E: off | menu | auto
    hebrewUiApplyId: '1',
    claudeCodeHebrew: 'off',   // F
    mode: 'copy',              // copy (~/Applications/Claude-RTL.app) | in-place
    autoUpdate: false,
    lang: '',                  // '' = follow macOS
};

// ---- value normalizers (same vocabulary as patch.ps1's parameters) ----------

export function toOnOff(v) {
    const s = String(v ?? '').trim().toLowerCase();
    if (['on', 'true', '1', 'yes'].includes(s)) return 'on';
    if (['off', 'false', '0', 'no', 'none'].includes(s)) return 'off';
    return null;
}

export function toLocale(v) {
    const s = String(v ?? '').trim().toLowerCase();
    if (['on', 'true', '1', 'yes', 'en-gb', 'en_gb', 'en-il', 'en_il'].includes(s)) return 'en-GB';
    if (['en-us', 'en_us'].includes(s)) return 'en-US';
    if (['off', 'false', '0', 'no', 'none'].includes(s)) return 'off';
    return null;
}

export function toHebrewUi(v) {
    const s = String(v ?? '').trim().toLowerCase();
    if (['auto', 'on', 'true', '1', 'yes', 'he'].includes(s)) return 'auto';
    if (['menu', 'list', 'picker'].includes(s)) return 'menu';
    if (['off', 'false', '0', 'no', 'none'].includes(s)) return 'off';
    return null;
}

export function toScope(v) {
    const s = String(v ?? '').trim().toLowerCase();
    return ['all', 'arabic', 'hebrew'].includes(s) ? s : null;
}

export function toPlacement(v) {
    const s = String(v ?? '').trim().toLowerCase();
    return ['everywhere', 'settings'].includes(s) ? s : null;
}

export function toMode(v) {
    const s = String(v ?? '').trim().toLowerCase();
    if (['copy', 'separate', 'claude-rtl'].includes(s)) return 'copy';
    if (['in-place', 'inplace', 'in_place', 'original'].includes(s)) return 'in-place';
    return null;
}

// ---- files -------------------------------------------------------------------

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

export function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(tmp, file);
}

/** The saved config, every value validated (anything invalid falls back). */
export function loadConfig() {
    const raw = readJson(P.config, {});
    const c = structuredClone(DEFAULTS);
    c.rtl = toOnOff(raw.rtl) || c.rtl;
    if (raw.font && typeof raw.font === 'object') {
        c.font.name = typeof raw.font.name === 'string' && FONT_NAME_RE.test(raw.font.name) ? raw.font.name : '';
        c.font.scope = toScope(raw.font.scope) || c.font.scope;
        c.font.placement = toPlacement(raw.font.placement) || c.font.placement;
    }
    c.forceEnLocale = toLocale(raw.forceEnLocale) || c.forceEnLocale;
    c.browserFp = toOnOff(raw.browserFp) || c.browserFp;
    c.hebrewUi = toHebrewUi(raw.hebrewUi) || c.hebrewUi;
    c.hebrewUiApplyId = /^\d{1,20}$/.test(String(raw.hebrewUiApplyId)) ? String(raw.hebrewUiApplyId) : c.hebrewUiApplyId;
    c.claudeCodeHebrew = toOnOff(raw.claudeCodeHebrew) || c.claudeCodeHebrew;
    c.mode = toMode(raw.mode) || c.mode;
    c.autoUpdate = raw.autoUpdate === true;
    c.lang = raw.lang === 'he' || raw.lang === 'en' ? raw.lang : '';
    c.consoleLang = raw.consoleLang === 'he' ? 'he' : 'en';
    if (typeof raw.nodePath === 'string' && path.isAbsolute(raw.nodePath)) c.nodePath = raw.nodePath;
    return c;
}

export function saveConfig(c) { writeJsonAtomic(P.config, c); }

/** Switching Hebrew UI to 'auto' gets a new apply id, so it switches once more. */
export function setHebrewUi(c, state) {
    if (state === 'auto' && c.hebrewUi !== 'auto') c.hebrewUiApplyId = String(Date.now());
    c.hebrewUi = state;
}

export function loadState() { return readJson(P.state, {}); }
export function saveState(s) { writeJsonAtomic(P.state, s); }

/** True when anything has to go into Claude Desktop itself (all but F). */
export function needsDesktopPatch(c) {
    return c.rtl === 'on' || !!c.font.name || c.forceEnLocale !== 'off' || c.browserFp === 'on' || c.hebrewUi !== 'off';
}

/** A short, stable summary of the options baked into a build. */
export function optionsSummary(c) {
    return [
        'rtl=' + c.rtl,
        'font=' + (c.font.name ? c.font.name + '/' + c.font.scope + '/' + c.font.placement : 'none'),
        'locale=' + c.forceEnLocale,
        'fp=' + c.browserFp,
        'hebrewUi=' + c.hebrewUi + (c.hebrewUi === 'auto' ? '#' + c.hebrewUiApplyId : ''),
    ].join(';');
}
