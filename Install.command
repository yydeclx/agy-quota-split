#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
exec /bin/sh "$PWD/scripts/macos-node.sh" "$PWD/scripts/install-macos.mjs" "$@"
