#!/usr/bin/env bash
set -euo pipefail
: "${MONGOD:?Set MONGOD to an independently obtained compatible MongoDB standalone binary}"
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TEMP=$(mktemp -d /tmp/r56-mover-loopback.XXXXXX)
cleanup() {
  if [[ -f "$TEMP/mongod.pid" ]]; then
    PID=$(cat "$TEMP/mongod.pid")
    kill -TERM "$PID" 2>/dev/null || true
    for _ in $(seq 1 100); do kill -0 "$PID" 2>/dev/null || break; sleep 0.1; done
  fi
  rm -rf "$TEMP"
}
trap cleanup EXIT INT TERM
# Refuse a busy test port rather than attach to an existing process/database.
node -e 'const net=require("node:net");const s=net.createServer();s.once("error",()=>process.exit(1));s.listen(27956,"127.0.0.1",()=>s.close());'
mkdir "$TEMP/data"
"$MONGOD" --dbpath "$TEMP/data" --bind_ip 127.0.0.1 --port 27956 --nounixsocket \
  --logpath "$TEMP/mongod.log" --pidfilepath "$TEMP/mongod.pid" --fork
cd "$ROOT"
node --test ops/r56-mover/integration.test.mjs
