#!/bin/sh
# Keep stdout exclusively for Antigravity's JSON-RPC stream.
set -eu
umask 077
if [ "$(/usr/bin/uname -s)" = Darwin ] && [ "$(/usr/bin/uname -m)" != arm64 ] &&
  [ "$(/usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  exec /usr/bin/arch -arm64 /bin/sh "$0" "$@"
fi
if [ "$(/usr/bin/uname -s)" != Darwin ] || [ "$(/usr/bin/uname -m)" != arm64 ]; then
  echo '该安装包仅支持 Apple 芯片 Mac。请在这台 Mac 的本机终端运行。' >&2
  exit 1
fi
profile=${ANTIGRAVITY_USER_DATA_DIR:-"$HOME/Library/Application Support/Antigravity"}
# A Finder/Dock launch does not read .zshrc. Fall back to the verified native
# executable recorded at install time and the standard ARM Homebrew locations.
for runtime in "$profile/bin/agy-node" "${QUOTA_SPLIT_NODE_BIN:-}" \
  /opt/homebrew/bin/node /opt/homebrew/opt/node@24/bin/node \
  /opt/homebrew/opt/node@22/bin/node /usr/local/bin/node "$(command -v node || :)"; do
  case "$runtime" in /*) ;; *) continue ;; esac
  [ -x "$runtime" ] && [ -f "$runtime" ] || continue
  if "$runtime" -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (process.platform !== "darwin" || process.arch !== "arm64" ||
        major < 22 || (major === 22 && minor < 13) ||
        !process.getBuiltinModule("node:sqlite")?.DatabaseSync || !globalThis.WebSocket) process.exit(1);
  ' </dev/null >/dev/null 2>&1; then
    # agy-node may be a wrapper setting ELECTRON_RUN_AS_NODE. Remember the
    # wrapper itself, not process.execPath (the GUI app in that case).
    export QUOTA_SPLIT_NODE_BIN="$runtime"
    exec "$runtime" "$@"
  fi
done
echo '未找到兼容的 ARM64 Node.js。请先打开一次 Antigravity，或安装 Apple 芯片版 Node.js 24 LTS 后重试。' >&2
exit 1
