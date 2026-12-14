// The patcher window for macOS: the same window as upstream's (same layout and
// the same English/Hebrew text, from src/patcher-gui-strings.json), served on
// 127.0.0.1 behind a random token and shown in a native macOS window
// (WKWebView, mac/gui/window.js) -- or in the default browser if that fails.
//
// Actions run as a child `node patch-mac.mjs --apply ...`, so the window stays
// responsive and shows the log live.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

import { P, loadConfig, saveConfig, loadState, optionsSummary, needsDesktopPatch } from './config.mjs';
import { applySwitches } from './cli.mjs';
import * as patcher from './patcher.mjs';
import * as mac from './macos.mjs';
import * as watcher from './watcher.mjs';
import { MAC_GUI_STRINGS } from './gui-strings.mjs';

const GUI_DIR = path.join(patcher.REPO_ROOT, 'mac', 'gui');
const ENTRY = path.join(patcher.REPO_ROOT, 'mac', 'patch-mac.mjs');

function guiStrings() {
    let up = { en: {}, he: {} };
    try { up = JSON.parse(fs.readFileSync(path.join(patcher.REPO_ROOT, 'src', 'patcher-gui-strings.json'), 'utf8').replace(/^﻿/, '')); } catch (_) {}
    return { en: { ...up.en, ...MAC_GUI_STRINGS.en }, he: { ...up.he, ...MAC_GUI_STRINGS.he } };
}

let fontCache = null;
function fonts() {
    if (!fontCache) fontCache = [...new Set(mac.installedFontFamilies())].sort((a, b) => a.localeCompare(b));
    return fontCache;
}

function systemLang() {
    return (mac.systemLanguages()[0] || '').toLowerCase().startsWith('he') ? 'he' : 'en';
}

function snapshot() {
    const cfg = loadConfig();
    const s = patcher.status(cfg);
    const st = s.state;
    const installed = !!(st.installed && s.target);
    const patched = installed && s.target.patched;
    return {
        cfg: { ...cfg, nodePath: undefined },
        lang: cfg.lang || systemLang(),
        claude: s.installed ? { version: s.installed.version, path: s.installed.path, running: mac.isRunning(s.installed.path) } : null,
        target: s.target ? { path: s.target.path, version: s.target.version, patched: s.target.patched, from: s.target.patchSourceVersion } : null,
        installed, patched,
        stockUpdated: installed && !s.target.patched,
        everApplied: !!st.patchedAt || installed,
        changed: installed && (st.options !== optionsSummary(cfg) || st.mode !== cfg.mode ||
            (st.claudeCodeHebrew || 'off') !== cfg.claudeCodeHebrew),
        desktopNeeded: needsDesktopPatch(cfg),
        autoUpdate: watcher.isWatcherInstalled(),
        canAuto: fs.existsSync(P.installSh),
        logFile: P.log,
    };
}

export async function runGui({ openWindow = true } = {}) {
    const token = crypto.randomBytes(18).toString('hex');
    const strings = guiStrings();
    const logLines = [];
    const clients = new Set();
    let busy = null;          // action name while a child runs
    let lastPing = Date.now();
    let closing = false;

    const send = (event, data) => {
        const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
        for (const res of clients) res.write(msg);
    };
    const addLog = (line) => {
        line = line.replace(/\x1b\[[0-9;]*m/g, '').replace(/\s+$/, '');
        if (!line) return;
        logLines.push(line);
        if (logLines.length > 3000) logLines.splice(0, logLines.length - 3000);
        send('log', { line });
    };

    function runAction(action, opts = {}) {
        const args = [ENTRY];
        if (action === 'apply') { args.push('--apply', '--launch'); if (opts.quitOriginal) args.push('--yes'); }
        else if (action === 'remove') args.push('--remove');
        else if (action === 'shortcut') args.push('--shortcut');
        else if (action === 'auto-on') args.push('--auto-update', 'on');
        else if (action === 'auto-off') args.push('--auto-update', 'off');
        else throw new Error('unknown action');
        busy = action;
        send('busy', { action });
        addLog('');
        const child = spawn(process.execPath, args, { env: { ...process.env, CLAUDE_RTL_FROM_GUI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
        let buf = '';
        const onData = (d) => {
            buf += d.toString('utf8');
            let i;
            while ((i = buf.indexOf('\n')) !== -1) { addLog(buf.slice(0, i)); buf = buf.slice(i + 1); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('close', (code) => {
            if (buf) addLog(buf);
            busy = null;
            send('done', { action, code, state: snapshot() });
            if (closing) shutdown();
        });
    }

    const readBody = (req) => new Promise((resolve, reject) => {
        let b = '';
        req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
        req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
    });
    const json = (res, code, obj) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(obj));
    };

    const server = http.createServer(async (req, res) => {
        try {
            const u = new URL(req.url, 'http://127.0.0.1');
            // Same-origin page only; every request carries the token.
            const tok = u.searchParams.get('t') || req.headers['x-token'];
            if (tok !== token) { res.writeHead(403); res.end('forbidden'); return; }
            if (req.method === 'GET' && u.pathname === '/') {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
                    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:" });
                res.end(fs.readFileSync(path.join(GUI_DIR, 'index.html')));
                return;
            }
            if (req.method === 'GET' && /^\/font\/heebo-(regular|semibold)\.ttf$/.test(u.pathname)) {
                res.writeHead(200, { 'Content-Type': 'font/ttf', 'Cache-Control': 'max-age=3600' });
                res.end(fs.readFileSync(path.join(patcher.REPO_ROOT, 'src', 'gui-font', path.basename(u.pathname))));
                return;
            }
            if (req.method === 'GET' && u.pathname === '/api/init') {
                json(res, 200, { strings, state: snapshot(), log: logLines, busy });
                return;
            }
            if (req.method === 'GET' && u.pathname === '/api/fonts') { json(res, 200, fonts()); return; }
            if (req.method === 'GET' && u.pathname === '/api/state') { json(res, 200, snapshot()); return; }
            if (req.method === 'GET' && u.pathname === '/api/events') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
                res.write(': hi\n\n');
                clients.add(res);
                req.on('close', () => clients.delete(res));
                return;
            }
            if (req.method !== 'POST') { res.writeHead(404); res.end(); return; }
            const body = await readBody(req);
            lastPing = Date.now();
            if (u.pathname === '/api/ping') { json(res, 200, { ok: true }); return; }
            if (u.pathname === '/api/config') {
                if (busy) { json(res, 409, { error: 'busy' }); return; }
                const cfg = loadConfig();
                const bad = applySwitches(cfg, body || {});
                if (!bad.length) saveConfig(cfg);
                json(res, bad.length ? 400 : 200, { bad, state: snapshot() });
                return;
            }
            if (u.pathname === '/api/action') {
                if (busy) { json(res, 409, { error: 'busy' }); return; }
                runAction(String(body.action || ''), { quitOriginal: !!body.quitOriginal });
                json(res, 202, { ok: true });
                return;
            }
            if (u.pathname === '/api/open-log') {
                if (fs.existsSync(P.log)) mac.run('/usr/bin/open', ['-a', 'Console', P.log], { allowFail: true });
                json(res, 200, { ok: true });
                return;
            }
            if (u.pathname === '/api/quit') { json(res, 200, { ok: true }); closing = true; if (!busy) setTimeout(shutdown, 100); return; }
            res.writeHead(404); res.end();
        } catch (e) {
            json(res, 500, { error: String(e && e.message || e) });
        }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/?t=' + token;
    let win = null;

    let done;
    const finished = new Promise((r) => { done = r; });
    function shutdown() {
        if (busy) { closing = true; return; } // let the running action finish first
        for (const res of clients) { try { res.end(); } catch (_) {} }
        server.close();
        if (win && win.exitCode === null) { try { win.kill(); } catch (_) {} }
        done();
    }

    function openBrowser() {
        mac.run('/usr/bin/open', [url], { allowFail: true });
        // Without a window of our own, the page's heartbeat keeps us alive.
        const t = setInterval(() => {
            if (!busy && Date.now() - lastPing > 60000) { clearInterval(t); shutdown(); }
        }, 5000);
    }

    if (process.env.CLAUDE_RTL_GUI_URL_FILE) fs.writeFileSync(process.env.CLAUDE_RTL_GUI_URL_FILE, url); // tests
    if (!openWindow) {
        // Headless (tests): live until /api/quit.
    } else {
        const title = strings[snapshot().lang]?.appTitle || 'Claude RTL';
        const started = Date.now();
        win = spawn('/usr/bin/osascript', ['-l', 'JavaScript', path.join(GUI_DIR, 'window.js'), url, title, path.join(patcher.REPO_ROOT, 'mac', 'assets', 'Claude-RTL.icns')], { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        win.stderr.on('data', (d) => { err += d; });
        win.on('close', (code) => {
            if (code !== 0 && Date.now() - started < 5000) {
                console.log('Could not open a window (' + err.trim().split('\n').pop() + '); opening the browser instead.');
                openBrowser();
            } else {
                closing = true;
                shutdown();
            }
        });
    }
    console.log('  [*] ' + (openWindow ? 'The patcher window is open. Closing it ends the patcher.' : 'GUI at ' + url));
    await finished;
}
