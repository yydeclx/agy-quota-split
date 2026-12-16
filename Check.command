#!/bin/sh
set -eu
cd -P "$(dirname "$0")"
exec /bin/sh "$PWD/Install.command" --check
