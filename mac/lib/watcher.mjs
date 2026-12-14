// Keeping the patch applied (upstream options 3 and 4), the macOS way:
// - option 4: a LaunchAgent that watches Claude's Info.plist (it changes on every
//   update) plus an hourly fallback, and re-applies the patch with the saved
//   choices -- upstream's scheduled-task watcher.
// - option 3: an "Update Claude RTL.command" file on the Desktop that downloads
//   the latest patcher and re-applies, for people who prefer no background job.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { P, STATE_DIR, COPY_TARGET, SOURCE_CANDIDATES } from './config.mjs';
import { run } from './macos.mjs';

export const LABEL = 'io.github.claude-rtl-patch.watcher';
export const AGENT_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
export const SHORTCUT = path.join(os.homedir(), 'Desktop', 'Update Claude RTL.command');

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function agentPlist({ nodePath, watchPaths }) {
    const pathEnv = [path.dirname(nodePath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
        .filter((v, i, a) => a.indexOf(v) === i).join(':');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${xml(P.installSh)}</string>
        <string>--auto</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key><string>${xml(pathEnv)}</string>
        <key>CLAUDE_RTL_NODE</key><string>${xml(nodePath)}</string>
    </dict>
    <key>WatchPaths</key>
    <array>
${watchPaths.map((p) => '        <string>' + xml(p) + '</string>').join('\n')}
    </array>
    <key>StartInterval</key><integer>3600</integer>
    <key>RunAtLoad</key><true/>
    <key>ThrottleInterval</key><integer>60</integer>
    <key>LowPriorityIO</key><true/>
    <key>StandardOutPath</key><string>${xml(path.join(P.logDir, 'watcher.log'))}</string>
    <key>StandardErrorPath</key><string>${xml(path.join(P.logDir, 'watcher.log'))}</string>
</dict>
</plist>
`;
}

export function isWatcherInstalled() { return fs.existsSync(AGENT_PLIST); }

export function installWatcher({ nodePath, target }) {
    if (!fs.existsSync(P.installSh)) {
        throw new Error('the patcher is not installed in ' + STATE_DIR + ' (run it with the install command first)');
    }
    // Info.plist of every place a new Claude can appear, and the folder holding
    // each (an update replaces the whole bundle, which a file watch can miss).
    const watch = new Set();
    for (const app of [...SOURCE_CANDIDATES, target || COPY_TARGET]) {
        watch.add(path.join(app, 'Contents', 'Info.plist'));
        watch.add(path.dirname(app));
    }
    fs.mkdirSync(path.dirname(AGENT_PLIST), { recursive: true });
    fs.mkdirSync(P.logDir, { recursive: true });
    uninstallWatcher();
    fs.writeFileSync(AGENT_PLIST, agentPlist({ nodePath, watchPaths: [...watch] }));
    const uid = String(process.getuid());
    const r = run('/bin/launchctl', ['bootstrap', 'gui/' + uid, AGENT_PLIST], { allowFail: true });
    if (r.status !== 0) run('/bin/launchctl', ['load', '-w', AGENT_PLIST], { allowFail: true });
}

export function uninstallWatcher() {
    const uid = String(process.getuid());
    run('/bin/launchctl', ['bootout', 'gui/' + uid + '/' + LABEL], { allowFail: true });
    if (fs.existsSync(AGENT_PLIST)) {
        run('/bin/launchctl', ['unload', AGENT_PLIST], { allowFail: true });
        fs.rmSync(AGENT_PLIST, { force: true });
    }
}

export function createShortcut({ repo, ref }) {
    const url = 'https://raw.githubusercontent.com/' + repo + '/' + ref + '/mac/install.sh';
    const body = `#!/bin/bash
# Downloads the latest Claude RTL patcher for macOS and re-applies the patch
# with your saved choices.
curl -fsSL '${url}' | bash -s -- --apply
echo
read -n 1 -s -r -p "Done. Press any key to close..."
`;
    fs.mkdirSync(path.dirname(SHORTCUT), { recursive: true });
    fs.writeFileSync(SHORTCUT, body, { mode: 0o755 });
    return SHORTCUT;
}
