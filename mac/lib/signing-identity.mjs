// A stable, local code-signing identity for the patched Claude.
//
// Why: an ad-hoc signature has no identity of its own, so macOS cannot tie a
// privacy grant (Documents folder, microphone, camera ...) to it. Worse, the
// patcher used to keep Anthropic's designated requirement on that ad-hoc
// signature; the bundle can never satisfy it, so macOS never matched the app
// to a stored grant and asked again, over and over.
//
// The fix: sign with a self-signed certificate that is created once, kept in a
// private keychain next to the patcher's other files, and reused for every
// re-patch. The bundle then satisfies its own designated requirement, and the
// requirement stays the same across re-patches, so a grant given once is kept.
// Nothing is added to the user's keychains or to the system trust settings.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { run, BUNDLE_ID } from './macos.mjs';

export const IDENTITY_NAME = 'Claude RTL Patch (local signing)';
const OPENSSL = '/usr/bin/openssl';
const SECURITY = '/usr/bin/security';

const OPENSSL_CONFIG = `[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = ${IDENTITY_NAME}
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
`;

/** SHA-1 of a PEM certificate, as the 40 hex digits codesign and requirements use. */
export function certificateHash(pem) {
    return new crypto.X509Certificate(pem).fingerprint.replace(/:/g, '').toUpperCase();
}

/**
 * The designated requirement of the patched bundle: Anthropic's own (so Claude's
 * updater still accepts Anthropic-signed updates, which it checks against the
 * running app's requirement) OR "this bundle, signed with the local identity".
 */
export function localRequirement(anthropicRequirement, hash) {
    const mine = 'identifier "' + BUNDLE_ID + '" and certificate leaf = H"' + hash.toLowerCase() + '"';
    return anthropicRequirement ? '(' + anthropicRequirement + ') or (' + mine + ')' : mine;
}

function unlock(keychain, password) {
    run(SECURITY, ['unlock-keychain', '-p', password, keychain]);
}

function listsIdentity(keychain, hash) {
    // No -v: a self-signed certificate is "untrusted", which -v would hide.
    const r = run(SECURITY, ['find-identity', '-p', 'codesigning', keychain], { allowFail: true });
    return r.status === 0 && (r.stdout || '').toUpperCase().includes(hash);
}

function readExisting(dir) {
    try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, 'identity.json'), 'utf8'));
        const password = fs.readFileSync(path.join(dir, 'keychain.pass'), 'utf8').trim();
        const keychain = path.join(dir, 'signing.keychain-db');
        if (!meta.hash || !password || !fs.existsSync(keychain)) return null;
        return { hash: meta.hash, keychain, password };
    } catch (_) { return null; }
}

function create(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = fs.mkdtempSync(path.join(dir, 'tmp-'));
    const keychain = path.join(dir, 'signing.keychain-db');
    const password = crypto.randomBytes(24).toString('hex');
    try {
        const cfg = path.join(tmp, 'openssl.cnf'), key = path.join(tmp, 'key.pem'), cert = path.join(tmp, 'cert.pem'), p12 = path.join(tmp, 'id.p12');
        fs.writeFileSync(cfg, OPENSSL_CONFIG);
        run(OPENSSL, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-config', cfg, '-keyout', key, '-out', cert]);
        run(OPENSSL, ['pkcs12', '-export', '-inkey', key, '-in', cert, '-name', IDENTITY_NAME, '-out', p12, '-passout', 'pass:' + password]);
        const hash = certificateHash(fs.readFileSync(cert));

        run(SECURITY, ['create-keychain', '-p', password, keychain]);
        run(SECURITY, ['set-keychain-settings', keychain]);   // never auto-lock
        unlock(keychain, password);
        run(SECURITY, ['import', p12, '-k', keychain, '-P', password, '-T', '/usr/bin/codesign']);
        // Lets codesign use the key without a "wants to sign using key" prompt.
        run(SECURITY, ['set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', password, keychain]);
        if (!listsIdentity(keychain, hash)) throw new Error('the new signing identity is not usable');

        fs.writeFileSync(path.join(dir, 'keychain.pass'), password + '\n', { mode: 0o600 });
        fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify({ name: IDENTITY_NAME, hash, created: new Date().toISOString() }, null, 2));
        return { hash, keychain, password };
    } catch (e) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw e;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });   // the private key lives only in the keychain from here on
    }
}

/**
 * Returns { hash, keychain } for the local signing identity, creating it on the
 * first run. Throws when it cannot be created or used; callers fall back to an
 * ad-hoc signature then.
 */
export function ensureIdentity(dir) {
    let id = readExisting(dir);
    if (id) {
        try {
            unlock(id.keychain, id.password);
            if (listsIdentity(id.keychain, id.hash)) return { hash: id.hash, keychain: id.keychain };
        } catch (_) { /* rebuilt below */ }
    }
    id = create(dir);
    return { hash: id.hash, keychain: id.keychain };
}
