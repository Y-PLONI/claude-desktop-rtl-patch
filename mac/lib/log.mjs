// Console + file log, in the style of patch.ps1 (Write-Step / Write-Log / ...).

import fs from 'node:fs';
import { P } from './config.mjs';

const tty = process.stdout.isTTY;
const color = (code, s) => (tty ? '\x1b[' + code + 'm' + s + '\x1b[0m' : s);

function toFile(level, msg) {
    try {
        fs.mkdirSync(P.logDir, { recursive: true });
        try { if (fs.statSync(P.log).size > 2 * 1024 * 1024) fs.renameSync(P.log, P.log + '.1'); } catch (_) {}
        fs.appendFileSync(P.log, new Date().toISOString() + ' [' + level + '] ' + msg + '\n');
    } catch (_) { /* logging never breaks a run */ }
}

export const log = {
    quiet: false,
    step(msg) { toFile('STEP', msg); if (!this.quiet) console.log('\n' + color('35', '► ' + msg)); },
    info(msg) { toFile('INFO', msg); if (!this.quiet) console.log(color('36', '  [*] ') + msg); },
    ok(msg) { toFile('OK', msg); if (!this.quiet) console.log(color('32', '  [+] ') + msg); },
    warn(msg) { toFile('WARN', msg); if (!this.quiet) console.log(color('33', '  [!] ') + msg); },
    error(msg) { toFile('ERROR', msg); console.error(color('31', '  [x] ') + msg); },
};

export { color };
