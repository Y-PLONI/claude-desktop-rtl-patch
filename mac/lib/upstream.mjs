// Reads the payloads the macOS port injects straight out of the upstream,
// signed patch.ps1 -- the same bytes Windows users get. Nothing is copied into
// mac/: a merge of upstream brings every RTL / font / Hebrew-UI / browser fix to
// macOS too, with no rebuild step.
//
// patch.ps1 holds each payload as a PowerShell single-quoted here-string:
//     $NAME = @'
//     ...verbatim text...
//     '@
// whose body is taken literally (no escapes, no interpolation).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Upstream maintainer's RSA-4096 release key is read from install.ps1
// ($ExpectedPubKey: base64 of {"Modulus":..,"Exponent":..}). Its SHA-256
// fingerprint, as published in the upstream README, is pinned here, so a
// swapped key fails loudly.
export const UPSTREAM_PUBKEY_FINGERPRINT =
    '6e:f4:c2:a6:c2:42:34:a1:5f:e5:cd:e5:5d:a5:b0:3c:94:64:b4:56:7f:81:04:7c:83:9a:50:1c:7c:6f:07:c9';

// The blocks the mac driver needs, by here-string variable name.
export const BLOCK_NAMES = [
    'RTL_INJECTION_CODE',        // renderer: RTL fix + custom font + welcome banner
    'FORCE_EN_LOCALE_MAIN_CODE', // main: --lang switch (option C)
    'HEBREW_UI_CODE',            // renderer: Hebrew interface / keep layout LTR
    'BROWSER_FP_PRELOAD_CODE',   // preview-session preload (option D)
    'BROWSER_FP_MAIN_CODE',      // main: browser fingerprint fix (option D)
    'CLAUDE_CODE_HEBREW_HELPER', // installs/removes option F in ~/.claude
    'CLAUDE_CODE_HEBREW_FILES',  // the hook, output style and CLAUDE.md section
    'ASAR_HELPER_CODE',          // direct app.asar editor with integrity checks
];

/** Every single-quoted here-string `$NAME = @' ... '@` of a PowerShell script. */
export function extractHereStrings(text) {
    const src = text.replace(/\r\n/g, '\n');
    const out = {};
    const re = /^\$([A-Z0-9_]+) = @'\n([\s\S]*?)\n'@$/gm;
    let m;
    while ((m = re.exec(src)) !== null) {
        if (!(m[1] in out)) out[m[1]] = m[2];
    }
    return out;
}

/** The base64 key embedded in upstream's install.ps1. */
export function readInstallPs1Key(repoRoot) {
    const text = fs.readFileSync(path.join(repoRoot, 'install.ps1'), 'utf8');
    const m = /ExpectedPubKey\s*=\s*'([A-Za-z0-9+/=]+)'/.exec(text);
    if (!m) throw new Error('install.ps1 has no $ExpectedPubKey');
    return m[1];
}

/** The public key as a KeyObject, after checking its pinned fingerprint. */
export function upstreamPublicKey(b64) {
    const raw = Buffer.from(b64, 'base64');
    const fp = crypto.createHash('sha256').update(raw).digest('hex').match(/../g).join(':');
    if (fp !== UPSTREAM_PUBKEY_FINGERPRINT) {
        throw new Error('upstream public key fingerprint mismatch (' + fp + ')');
    }
    const { Modulus, Exponent } = JSON.parse(raw.toString('utf8'));
    const b64url = (s) => Buffer.from(s, 'base64').toString('base64url');
    return crypto.createPublicKey({ key: { kty: 'RSA', n: b64url(Modulus), e: b64url(Exponent) }, format: 'jwk' });
}

/**
 * Verifies patch.ps1 against patch.ps1.sig (RSA PKCS#1 v1.5 / SHA-256), as
 * upstream's install.ps1 does: the exact bytes first, then with CRLF -> LF
 * (the signature is always made over LF bytes).
 */
export function verifyPatchSignature(patchBytes, sigText, key) {
    const sig = Buffer.from(String(sigText).trim(), 'base64');
    if (sig.length < 256) return false;
    if (crypto.verify('sha256', patchBytes, key, sig)) return true;
    const lf = Buffer.from(patchBytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
    return !lf.equals(patchBytes) && crypto.verify('sha256', lf, key, sig);
}

/**
 * Loads and checks the upstream payloads from a repository checkout.
 * Returns { blocks, signed, sha256 }. Throws when patch.ps1 is missing, a block
 * is missing, or (unless allowUnsigned) the signature does not verify.
 */
export function loadUpstream(repoRoot, { allowUnsigned = false } = {}) {
    const patchPath = path.join(repoRoot, 'patch.ps1');
    const sigPath = path.join(repoRoot, 'patch.ps1.sig');
    const bytes = fs.readFileSync(patchPath);
    let signed = false;
    try {
        const key = upstreamPublicKey(readInstallPs1Key(repoRoot));
        signed = verifyPatchSignature(bytes, fs.readFileSync(sigPath, 'utf8'), key);
    } catch (_) { signed = false; }
    if (!signed && !allowUnsigned) {
        throw new Error('patch.ps1 does not match the upstream maintainer\'s signature (patch.ps1.sig). ' +
            'Refusing to use its payloads. Re-download, or pass --allow-unsigned if you built patch.ps1 yourself.');
    }
    const all = extractHereStrings(bytes.toString('utf8'));
    const blocks = {};
    for (const name of BLOCK_NAMES) {
        if (typeof all[name] !== 'string' || !all[name].trim()) {
            throw new Error('patch.ps1 no longer contains the $' + name + ' block; the macOS port needs an update.');
        }
        blocks[name] = all[name];
    }
    if (!blocks.RTL_INJECTION_CODE.includes('CLAUDE RTL PATCH START')) {
        throw new Error('$RTL_INJECTION_CODE has no CLAUDE RTL PATCH START marker.');
    }
    return { blocks, signed, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

/** The JSON between the first and last line (the START/END markers) of the files block. */
export function claudeCodeHebrewFilesJson(block) {
    const lines = block.split(/\r?\n/);
    const json = lines.slice(1, -1).join('\n');
    JSON.parse(json); // validate
    return json;
}
