// Unit tests for the macOS port: run with  node --test mac/test/
// They read the repository's own patch.ps1, so a merge of upstream that moves
// or renames something the port relies on fails here first.

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

process.env.CLAUDE_RTL_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-rtl-test-'));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { loadUpstream, extractHereStrings, verifyPatchSignature, upstreamPublicKey, readInstallPs1Key, claudeCodeHebrewFilesJson } =
    await import('../lib/upstream.mjs');
const { macBrowserFpMain } = await import('../lib/fp-mac.mjs');
const { buildPayloads } = await import('../lib/patcher.mjs');
const { parseArgs, applySwitches } = await import('../lib/cli.mjs');
const { DEFAULTS, needsDesktopPatch, setHebrewUi } = await import('../lib/config.mjs');
const { compareVersions, isRestrictedEntitlement } = await import('../lib/macos.mjs');
const { agentPlist } = await import('../lib/watcher.mjs');

const up = loadUpstream(ROOT);
const cfg = (over = {}) => ({ ...structuredClone(DEFAULTS), ...over });
const nodeCheck = (code) => spawnSync(process.execPath, ['--check', '--input-type=commonjs'], { input: code, encoding: 'utf8' });

test('patch.ps1 verifies against the upstream maintainer key', () => {
    assert.equal(up.signed, true);
    const bytes = fs.readFileSync(path.join(ROOT, 'patch.ps1'));
    const key = upstreamPublicKey(readInstallPs1Key(ROOT));
    const sig = fs.readFileSync(path.join(ROOT, 'patch.ps1.sig'), 'utf8');
    const tampered = Buffer.concat([bytes, Buffer.from('\n')]);
    assert.equal(verifyPatchSignature(tampered, sig, key), false);
});

test('a wrong key fingerprint is refused', () => {
    assert.throws(() => upstreamPublicKey(Buffer.from('{"Modulus":"AQAB","Exponent":"AQAB"}').toString('base64')), /fingerprint/);
});

test('here-strings are extracted verbatim', () => {
    const ps = "x\n$A_B = @'\nline1\n  $notvar '@ inline\nline3\n'@\n$C = @'\nc\n'@\n";
    assert.deepEqual(extractHereStrings(ps), { A_B: "line1\n  $notvar '@ inline\nline3", C: 'c' });
});

test('every payload block the port needs is present and parses', () => {
    for (const name of ['ASAR_HELPER_CODE', 'BROWSER_FP_MAIN_CODE', 'BROWSER_FP_PRELOAD_CODE', 'CLAUDE_CODE_HEBREW_HELPER', 'FORCE_EN_LOCALE_MAIN_CODE']) {
        const r = nodeCheck(up.blocks[name]);
        assert.equal(r.status, 0, name + ': ' + r.stderr);
    }
    JSON.parse(claudeCodeHebrewFilesJson(up.blocks.CLAUDE_CODE_HEBREW_FILES));
});

test('the browser fingerprint fix is rewritten to a macOS Chrome identity', () => {
    const out = macBrowserFpMain(up.blocks.BROWSER_FP_MAIN_CODE, '/x/fp-preload.js');
    assert.match(out, /Macintosh; Intel Mac OS X 10_15_7/);
    assert.match(out, /platform: 'macOS'/);
    assert.match(out, /platform: 'MacIntel'/);
    assert.match(out, /'"macOS"'/);
    assert.match(out, /var p = "\/x\/fp-preload\.js";/);
    assert.match(out, /sw_vers/);
    assert.equal(nodeCheck(out).status, 0);
});

test('default payload: RTL renderer only, no main-process code', () => {
    const p = buildPayloads(up.blocks, cfg());
    assert.match(p.renderer, /^\/\/ --- CLAUDE RTL PATCH START ---/);
    assert.match(p.renderer, /var RTL_TEXT = 'on' !== 'off'/);
    assert.equal(p.main, '');
    assert.equal(p.fpPreload, null);
    assert.ok(!p.renderer.includes('__RTL_CUSTOM_FONT'));
});

test('everything on: font, locale, fingerprint, Hebrew UI', () => {
    const c = cfg({ forceEnLocale: 'en-GB', browserFp: 'on' });
    c.font = { name: 'Heebo', scope: 'hebrew', placement: 'settings' };
    setHebrewUi(c, 'auto');
    const p = buildPayloads(up.blocks, c, { fpPreloadHash: 'ab'.repeat(32) });
    assert.match(p.renderer, /var CUSTOM_FONT = 'Heebo'/);
    assert.match(p.renderer, /var CUSTOM_FONT_SCOPE = 'hebrew'/);
    assert.match(p.renderer, /mode: 'auto', keepLtr: 'on' === 'on', applyId: '\d+'/);
    assert.match(p.main, /^\/\/ --- CLAUDE RTL MAIN PATCH START ---/);
    assert.match(p.main, /var LOCALE = 'en-GB'/);
    assert.match(p.main, /var PRELOAD_SHA256 = 'abab/);
    assert.ok(p.fpEnabled);
    assert.equal(nodeCheck(p.main).status, 0, nodeCheck(p.main).stderr);
});

// One run of the claude.ai window over the same localStorage. `payload` is the real
// injected renderer code (null: the stock app, as right after a Claude update).
function claudeRun(ls, payload) {
    const timers = [];
    const localStorage = {
        getItem: (k) => (k in ls ? ls[k] : null),
        setItem: (k, v) => { ls[k] = String(v); },
        removeItem: (k) => { delete ls[k]; },
    };
    const window = { localStorage, fetch() {}, setInterval: (f) => timers.push(f), addEventListener() {} };
    window.top = window;
    if (payload) {
        vm.runInNewContext(payload, {
            window, location: { hostname: 'claude.ai', href: 'https://claude.ai/' }, console, URL,
            process: { contextIsolated: false }, require: () => ({}), document: { querySelector: () => null },
        });
    }
    return { language: ls['spa:locale'], tick: () => timers.forEach((f) => f()) };
}
// What claude.ai does when the server reports the account's language.
const accountLanguage = (ls) => { ls['spa:locale'] = 'en-US'; ls['spa:account-locale'] = 'en-US'; };
const hebrewOnly = (state) => {
    const c = cfg({ rtl: 'off' });
    setHebrewUi(c, state);
    return { c, code: buildPayloads(up.blocks, c).renderer };
};

test('Hebrew interface comes back after the stock app ran for a moment (Claude update)', () => {
    const { code } = hebrewOnly('auto');
    const ls = { 'spa:locale': 'en-US' };
    assert.equal(claudeRun(ls, code).language, 'he');
    assert.equal(JSON.parse(ls['claude-rtl-patch:hebrew-ui-prev']).locale, 'en-US', 'upstream still saves the previous language');
    for (let i = 0; i < 2; i++) { // every update, not only the first
        claudeRun(ls, null);
        accountLanguage(ls);
        assert.equal(claudeRun(ls, code).language, 'he');
        assert.equal(ls['spa:locale-source'], 'user_choice');
    }
});

test('Hebrew interface: an install that already lost Hebrew is repaired', () => {
    const { c, code } = hebrewOnly('auto');
    const ls = { 'spa:locale': 'en-US', 'spa:locale-source': 'user_choice', 'claude-rtl-patch:hebrew-ui-applied': c.hebrewUiApplyId };
    assert.equal(claudeRun(ls, code).language, 'he');
});

test('Hebrew interface: a language picked in the patched app is respected', () => {
    const { code } = hebrewOnly('auto');
    const ls = {};
    const run = claudeRun(ls, code);
    ls['spa:locale'] = 'fr-FR';
    run.tick();
    assert.equal(claudeRun(ls, code).language, 'fr-FR');
    accountLanguage(ls);
    assert.equal(claudeRun(ls, code).language, 'en-US', 'only Hebrew needs putting back');
});

test('Hebrew interface in "menu" mode: never switched on, but kept once picked', () => {
    const { code } = hebrewOnly('menu');
    const ls = { 'spa:locale': 'en-US' };
    const run = claudeRun(ls, code);
    assert.equal(run.language, 'en-US');
    ls['spa:locale'] = 'he';
    run.tick();
    accountLanguage(ls);
    assert.equal(claudeRun(ls, code).language, 'he');
});

test('RTL off with only the layout option still gets the marker (for idempotency)', () => {
    const p = buildPayloads(up.blocks, cfg({ rtl: 'off', forceEnLocale: 'en-US' }));
    assert.match(p.renderer, /^\/\/ --- CLAUDE RTL PATCH START ---\n\/\/ --- CLAUDE HEBREW UI START ---/);
    assert.match(p.renderer, /\/\/ --- CLAUDE RTL PATCH END ---$/);
});

test('only F needs no desktop patch', () => {
    assert.equal(needsDesktopPatch(cfg({ rtl: 'off', claudeCodeHebrew: 'on' })), false);
    assert.equal(needsDesktopPatch(cfg()), true);
});

test('switches: GNU and PowerShell spellings, validation', () => {
    const a = parseArgs(['--rtl', 'off', '-CustomFont', 'Noto Naskh Arabic', '--custom-font-scope=arabic',
        '-ForceEnglishLocale', 'on', '--hebrew-ui', 'menu', '--mode', 'in-place', '--apply', '--no-launch']);
    const c = cfg();
    assert.deepEqual(applySwitches(c, a.set), []);
    assert.equal(c.rtl, 'off');
    assert.equal(c.font.name, 'Noto Naskh Arabic');
    assert.equal(c.forceEnLocale, 'en-GB');
    assert.equal(c.hebrewUi, 'menu');
    assert.equal(c.mode, 'in-place');
    assert.ok(a.act.apply && a.act.noLaunch);
    assert.deepEqual(applySwitches(cfg(), parseArgs(['--custom-font', 'x;rm -rf']).set), ['--custom-font x;rm -rf']);
    assert.throws(() => parseArgs(['--bogus']), /unknown option/);
});

test('version comparison and restricted entitlements', () => {
    assert.equal(compareVersions('19.9903.1', '19.9903.0'), 1);
    assert.equal(compareVersions('19.10.0', '19.9903.1'), -1);
    assert.equal(compareVersions('1.2', '1.2.0'), 0);
    assert.ok(isRestrictedEntitlement('keychain-access-groups'));
    assert.ok(isRestrictedEntitlement('com.apple.developer.associated-domains'));
    assert.ok(!isRestrictedEntitlement('com.apple.security.virtualization'));
});

test('watcher LaunchAgent plist is valid', () => {
    const file = path.join(process.env.CLAUDE_RTL_STATE_DIR, 'agent.plist');
    fs.writeFileSync(file, agentPlist({ nodePath: '/opt/homebrew/bin/node', watchPaths: ['/Applications/Claude.app/Contents/Info.plist', '/a & b'] }));
    const r = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('Electron integrity digest: known value from Claude 19.9903.1', async () => {
    const { integrityDictDigest } = await import('../lib/macos.mjs');
    const dict = {
        'Resources/ion-dist.asar': { algorithm: 'SHA256', hash: '82040917d82f1c0939e326f88f36a9c515d473f47dadcc95c452539bad201a59' },
        'Resources/app.asar': { algorithm: 'SHA256', hash: '3d155608ab48778036b0e5d59a99d295e11d8516d790d90f7c10b8c057a7b9da' },
    };
    assert.equal(integrityDictDigest(dict).toString('hex'), '498a6233eee19b9c4e4e172b7ccc81f6cb20da9373175ddd192fc3d10e97c820');
});

test('integrity digest slot is rewritten through a framework symlink', async () => {
    const { integrityDictDigest, updateIntegrityDigest, INTEGRITY_DIGEST_SENTINEL } = await import('../lib/macos.mjs');
    const dir = fs.mkdtempSync(path.join(process.env.CLAUDE_RTL_STATE_DIR, 'fw-'));
    const oldD = { 'Resources/app.asar': { algorithm: 'SHA256', hash: 'aa' } };
    const newD = { 'Resources/app.asar': { algorithm: 'SHA256', hash: 'bb' } };
    const real = path.join(dir, 'real');
    fs.writeFileSync(real, Buffer.concat([Buffer.alloc(100, 7), Buffer.from(INTEGRITY_DIGEST_SENTINEL), Buffer.from([1, 1]), integrityDictDigest(oldD), Buffer.alloc(50)]));
    fs.symlinkSync('real', path.join(dir, 'link'));
    assert.equal(updateIntegrityDigest(path.join(dir, 'link'), oldD, newD), 'updated');
    assert.ok(fs.lstatSync(path.join(dir, 'link')).isSymbolicLink());
    assert.ok(fs.readFileSync(real).subarray(134, 166).equals(integrityDictDigest(newD)));
    // A slot that does not match the old dictionary is never touched.
    assert.throws(() => updateIntegrityDigest(real, oldD, newD), /does not match/);
});

test('every string the patcher window uses exists in English and Hebrew', async () => {
    const { MAC_GUI_STRINGS } = await import('../lib/gui-strings.mjs');
    const up = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'patcher-gui-strings.json'), 'utf8').replace(/^﻿/, ''));
    const html = fs.readFileSync(path.join(ROOT, 'mac', 'gui', 'index.html'), 'utf8');
    const keys = new Set([...html.matchAll(/data-t="([A-Za-z]+)"/g), ...html.matchAll(/\bt\('([A-Za-z]+)'/g)].map((m) => m[1]));
    assert.ok(keys.size > 40);
    for (const lang of ['en', 'he']) {
        const all = { ...up[lang], ...MAC_GUI_STRINGS[lang] };
        const missing = [...keys].filter((k) => typeof all[k] !== 'string');
        assert.deepEqual(missing, [], lang + ' is missing: ' + missing.join(', '));
    }
    assert.deepEqual(Object.keys(MAC_GUI_STRINGS.en).sort(), Object.keys(MAC_GUI_STRINGS.he).sort());
});

test('the native window script is valid JavaScript', () => {
    const r = nodeCheck(fs.readFileSync(path.join(ROOT, 'mac', 'gui', 'window.js'), 'utf8'));
    assert.equal(r.status, 0, r.stderr);
});

// ---- signing: macOS must be able to match the patched app to its privacy grants ----

test('local requirement: Anthropic\'s OR the local identity\'s', async () => {
    const { localRequirement } = await import('../lib/signing-identity.mjs');
    const hash = 'AB'.repeat(20);
    assert.equal(
        localRequirement('identifier "x" and anchor apple generic', hash),
        '(identifier "x" and anchor apple generic) or (identifier "com.anthropic.claudefordesktop" and certificate leaf = H"' + 'ab'.repeat(20) + '")');
    assert.equal(localRequirement(null, hash), 'identifier "com.anthropic.claudefordesktop" and certificate leaf = H"' + 'ab'.repeat(20) + '"');
});

test('a bundle signed ad-hoc with Anthropic\'s requirement is caught; the local identity fixes it', { skip: process.platform !== 'darwin' }, async () => {
    const mac = await import('../lib/macos.mjs');
    const { ensureIdentity, localRequirement } = await import('../lib/signing-identity.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-rtl-sign-'));
    try {
        const app = path.join(dir, 'Fake.app');
        fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
        fs.copyFileSync('/bin/ls', path.join(app, 'Contents', 'MacOS', 'Fake'));
        fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'),
            '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>' +
            '<key>CFBundleExecutable</key><string>Fake</string>' +
            '<key>CFBundleIdentifier</key><string>' + mac.BUNDLE_ID + '</string>' +
            '<key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
        const ent = path.join(dir, 'ent.plist');
        fs.writeFileSync(ent, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>');
        const anthropic = 'identifier "' + mac.BUNDLE_ID + '" and anchor apple generic and certificate leaf[subject.OU] = "' + mac.ANTHROPIC_TEAM + '"';

        // What the patcher used to do: plain `codesign --verify` passes, the requirement is not met.
        mac.signBundle(app, ent, anthropic);
        assert.ok(mac.verifySignature(app), 'a plain verify does not notice the problem');
        assert.equal(mac.satisfiesDesignatedRequirement(app), false);

        const id = ensureIdentity(path.join(dir, 'signing'));
        mac.signBundle(app, ent, localRequirement(anthropic, id.hash), { identity: id });
        assert.ok(mac.verifySignature(app));
        assert.equal(mac.satisfiesDesignatedRequirement(app), true);

        // The identity is reused, so the requirement (and macOS's stored grants) stay the same.
        assert.equal(ensureIdentity(path.join(dir, 'signing')).hash, id.hash);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
