#!/usr/bin/env bash
# Start, restart, or stop the pure-Blood server on 127.0.0.1.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${BD_PORT:-48913}"
BIN="${BD_BIN:-$ROOT/target/blood-design}"
DIST="${BD_DIST:-$ROOT/dist}"
PID_FILE="$ROOT/.blood/server.pid"
LOG_FILE="$ROOT/.blood/server.log"

mkdir -p "$ROOT/.blood"

if [ "${1:-}" = "stop" ]; then
  if [ -f "$PID_FILE" ]; then
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    rm -f "$PID_FILE"
  fi
  echo "stopped"
  exit 0
fi

if [ ! -x "$BIN" ]; then
  echo "error: $BIN not built yet (run ./scripts/build.sh)" >&2
  exit 1
fi

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  kill "$(cat "$PID_FILE")" 2>/dev/null || true
  sleep 0.3
fi

nohup "$BIN" serve --host 127.0.0.1 --port "$PORT" --dist "$DIST" >"$LOG_FILE" 2>&1 </dev/null &
echo $! > "$PID_FILE"

for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done
curl -sf "http://127.0.0.1:$PORT/healthz" && echo ""
