#!/bin/bash
# Claude Desktop RTL patch -- macOS installer.
#
#   curl -fsSL https://raw.githubusercontent.com/Y-PLONI/claude-desktop-rtl-patch/mac-support/mac/install.sh | bash
#
# Downloads the patcher into ~/Library/Application Support/ClaudeRtlPatch/repo
# and opens its menu. Any arguments are passed on to it, e.g.
#   ... | bash -s -- --apply                      apply with the saved choices
#   ... | bash -s -- --hebrew-ui auto --apply      (same switches as upstream's patch.ps1)
#   ... | bash -s -- --remove
#
# The automatic re-apply job runs a copy of this script with --auto: it checks
# offline whether a re-patch is needed and only then downloads the latest patcher.
set -euo pipefail

REPO="${CLAUDE_RTL_REPO:-Y-PLONI/claude-desktop-rtl-patch}"
REF="${CLAUDE_RTL_REF:-mac-support}"
STATE="${CLAUDE_RTL_STATE_DIR:-$HOME/Library/Application Support/ClaudeRtlPatch}"
REPO_DIR="$STATE/repo"
MIN_NODE_MAJOR=18

say()  { printf '  \033[36m[*]\033[0m %s\n' "$*"; }
fail() { printf '  \033[31m[x]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "This installer is for macOS. On Windows use: irm https://raw.githubusercontent.com/shraga100/claude-desktop-rtl-patch/main/install.ps1 | iex"

AUTO=0
for a in "$@"; do [ "$a" = "--auto" ] && AUTO=1; done

# ---- Node.js ------------------------------------------------------------------
find_node() {
    local c
    for c in "${CLAUDE_RTL_NODE:-}" "$(command -v node 2>/dev/null || true)" /opt/homebrew/bin/node /usr/local/bin/node \
             "$HOME/.volta/bin/node" "$HOME/.local/share/fnm/aliases/default/bin/node"; do
        [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return 0; }
    done
    c="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1 || true)"
    [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return 0; }
    return 1
}
NODE="$(find_node)" || fail "Node.js was not found. Install it (https://nodejs.org or: brew install node) and run this again."
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
[ "$NODE_MAJOR" -ge "$MIN_NODE_MAJOR" ] || fail "Node.js $("$NODE" -v) is too old; version $MIN_NODE_MAJOR or newer is needed."
export CLAUDE_RTL_NODE="$NODE" CLAUDE_RTL_REPO="$REPO" CLAUDE_RTL_REF="$REF"

# ---- download -----------------------------------------------------------------
download() {
    mkdir -p "$STATE"
    rm -rf "$STATE"/dl.* 2>/dev/null || true
    local tmp; tmp="$(mktemp -d "$STATE/dl.XXXXXX")"
    if [ -n "${CLAUDE_RTL_LOCAL:-}" ]; then
        # Development: use a local checkout instead of GitHub.
        say "Using the local checkout $CLAUDE_RTL_LOCAL"
        mkdir -p "$tmp/src"
        (cd "$CLAUDE_RTL_LOCAL" && tar --exclude .git -cf - .) | (cd "$tmp/src" && tar -xf -)
    else
        [ "$AUTO" = 1 ] || say "Downloading the patcher ($REPO@$REF)..."
        curl -fsSL --retry 3 "https://codeload.github.com/$REPO/tar.gz/refs/heads/$REF" -o "$tmp/repo.tgz" \
            || curl -fsSL --retry 3 "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$tmp/repo.tgz" \
            || fail "Download failed. Check the internet connection and try again."
        mkdir -p "$tmp/src"
        tar -xzf "$tmp/repo.tgz" -C "$tmp/src" --strip-components 1
    fi
    [ -f "$tmp/src/mac/patch-mac.mjs" ] && [ -f "$tmp/src/patch.ps1" ] || fail "The download is incomplete."
    rm -rf "$REPO_DIR.old"
    [ -d "$REPO_DIR" ] && mv "$REPO_DIR" "$REPO_DIR.old"
    mv "$tmp/src" "$REPO_DIR"
    rm -rf "$REPO_DIR.old" "$tmp"
    # The copy the automatic re-apply job runs.
    cp "$REPO_DIR/mac/install.sh" "$STATE/install.sh.tmp" && mv "$STATE/install.sh.tmp" "$STATE/install.sh"
    chmod 755 "$STATE/install.sh"
}

run_patcher() { "$NODE" "$REPO_DIR/mac/patch-mac.mjs" "$@"; }

if [ "$AUTO" = 1 ]; then
    # Offline check first; download only when a re-patch is actually needed.
    rc=10
    if [ -f "$REPO_DIR/mac/patch-mac.mjs" ]; then
        set +e; run_patcher --auto --check; rc=$?; set -e
    fi
    if [ "$rc" = 10 ]; then
        download || true
        run_patcher --auto
    fi
    exit 0
fi

download
if [ -t 0 ]; then
    run_patcher "$@"
elif (exec < /dev/tty) 2>/dev/null; then
    # Piped through curl | bash: give the menu the terminal.
    run_patcher "$@" < /dev/tty
else
    run_patcher "$@"
fi
