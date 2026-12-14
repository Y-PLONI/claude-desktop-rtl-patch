// macOS identity for the browser fingerprint fix (option D).
//
// Upstream's $BROWSER_FP_MAIN_CODE makes the built-in browser look like Chrome
// on Windows, and loads its preload from %ProgramData%. On a Mac that identity
// would itself be a red flag (a "Windows" UA from a macOS TLS/font stack), so
// the few platform-specific spots are rewritten to what a real Chrome on macOS
// reports. Every rewrite is anchored on exact upstream text and must match once:
// if upstream changes one of them, this throws and the patcher leaves option D
// out (with a warning) instead of shipping a half-Windows identity.

export const MAC_UA_PREFIX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';

// [description, upstream text, replacement]
function rewrites(preloadPath) {
    return [
        ['default user agent',
            "'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "'" + MAC_UA_PREFIX + " AppleWebKit/537.36"],
        ['platform version (registry -> sw_vers)',
            "var out = require('child_process').execFileSync('reg', ['query',\n" +
            "                    'HKLM\\\\SOFTWARE\\\\Microsoft\\\\WindowsRuntime\\\\WellKnownContracts',\n" +
            "                    '/v', 'Windows.Foundation.UniversalApiContract'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });\n" +
            "                var m = /0x([0-9a-f]+)/i.exec(out);\n" +
            "                if (m) { var v = parseInt(m[1], 16); platformVersionCache = (v >>> 16) + '.' + (v & 0xffff) + '.0'; }",
            // Chrome on macOS reports the OS version as major.minor.patch.
            "var out = require('child_process').execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 3000 });\n" +
            "                var m = /^(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?/.exec(String(out).trim());\n" +
            "                if (m) { platformVersionCache = m[1] + '.' + (m[2] || '0') + '.' + (m[3] || '0'); }"],
        ['UA-CH platform',
            "platform: 'Windows', platformVersion: platformVersion()",
            "platform: 'macOS', platformVersion: platformVersion()"],
        ['navigator.platform',
            "platform: 'Win32', userAgentMetadata: uaMetadata()",
            "platform: 'MacIntel', userAgentMetadata: uaMetadata()"],
        ['sec-ch-ua-platform header',
            "headers['sec-ch-ua-platform'] = '\"Windows\"'",
            "headers['sec-ch-ua-platform'] = '\"macOS\"'"],
        ['preload location',
            "if (PRELOAD_SHA256.indexOf('__') !== 0 && process.env.ProgramData) {\n" +
            "                var p = path.join(process.env.ProgramData, 'ClaudeRtlPatch', 'fp-preload.js');",
            "if (PRELOAD_SHA256.indexOf('__') !== 0) {\n" +
            "                var p = " + JSON.stringify(preloadPath) + ";"],
    ];
}

/** Upstream's FP main payload, rewritten for macOS. Throws if an anchor is gone. */
export function macBrowserFpMain(code, preloadPath) {
    let out = code.replace(/\r\n/g, '\n');
    for (const [what, from, to] of rewrites(preloadPath)) {
        const n = out.split(from).length - 1;
        if (n !== 1) throw new Error('browser fingerprint fix: upstream code changed (' + what + ': ' + n + ' matches)');
        out = out.replace(from, () => to);
    }
    const codeOnly = out.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    if (/Windows NT|'Win32'|"Windows"|'Windows'|ProgramData|'reg'/.test(codeOnly)) {
        throw new Error('browser fingerprint fix: a Windows-only value is left after the macOS rewrite');
    }
    return out;
}
