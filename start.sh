#!/usr/bin/env bash
# start.sh — run the Goose rate limiter (Node, zero deps) in the background.
#
#   ./start.sh              background + health wait (log: logs/limiter.out.log)
#   ./start.sh --foreground run in this terminal (Ctrl-C stops)
#   ./start.sh --stop       stop the background one
#
# Port: $PORT, or listen.port in config.yaml (default 4000 — the address Goose
# already points at, so the limiter is a drop-in for the LiteLLM proxy).
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG="${RATE_LIMITER_LOG:-$DIR/logs/limiter.out.log}"
PIDFILE="${RATE_LIMITER_PIDFILE:-$DIR/logs/limiter.pid}"
CFG="${RATE_LIMITER_CONFIG:-$DIR/config.yaml}"

# listen.host / listen.port from config.yaml (or config.json — same parser as
# server.js, so a YAML file needs no npm and the JSON shape still works).
eval "$(node -e '
  const fs = require("fs"), path = require("path");
  const raw = fs.readFileSync(process.argv[1], "utf8");
  const cfg = raw.trim().startsWith("{") ? JSON.parse(raw)
    : require(path.join(process.argv[2], "yaml.js")).parseYaml(raw);
  const l = cfg.listen || {};
  console.log("CFG_HOST=" + JSON.stringify(String(l.host || "127.0.0.1")));
  console.log("CFG_PORT=" + JSON.stringify(String(l.port || 4000)));
' "$CFG" "$DIR" 2>/dev/null || echo 'CFG_HOST="127.0.0.1"; CFG_PORT="4000"')"

PORT="${PORT:-$CFG_PORT}"
HOST="${HOST:-$CFG_HOST}"
BASE="http://$HOST:$PORT"

up() { curl -s -m 3 "$BASE/health" >/dev/null 2>&1; }

if [[ "${1:-}" == "--stop" ]]; then
  if [[ -f "$PIDFILE" ]]; then
    pid="$(cat "$PIDFILE")"
    if kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null || true; fi
    rm -f "$PIDFILE"
  fi
  pkill -f "node $DIR/server.js" 2>/dev/null || true
  echo "rate limiter stopped"; exit 0
fi

if up; then echo "rate limiter already listening on $BASE"; exit 0; fi

# .env → process.env for the launcher AND the server (standard: OPENROUTER_API_KEY).
# A variable already exported in the shell wins (same rule as env.js).
ENV_FILE="${RATE_LIMITER_ENV_FILE:-$DIR/.env}"
if [[ -f "$ENV_FILE" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    line="${line#export }"
    key="${line%%=*}"; val="${line#*=}"
    key="${key//[[:space:]]/}"
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    val="${val%\"}"; val="${val#\"}"; val="${val%\'}"; val="${val#\'}"
    [[ -n "${!key:-}" ]] && continue          # shell env wins
    export "$key=$val"
  done < "$ENV_FILE"
else
  echo "warning: $ENV_FILE missing — OPENROUTER_API_KEY must be in the environment" >&2
fi

if [[ "${1:-}" == "--foreground" ]]; then
  exec env PORT="$PORT" RATE_LIMITER_CONFIG="$CFG" node "$DIR/server.js"
fi

mkdir -p "$(dirname "$LOG")" "$DIR/logs"
PORT="$PORT" RATE_LIMITER_CONFIG="$CFG" nohup node "$DIR/server.js" >>"$LOG" 2>&1 &
echo $! >"$PIDFILE"
echo "pid $(cat "$PIDFILE") — log: $LOG"

for i in $(seq 1 20); do
  up && { echo "rate limiter ready on $BASE after ~${i}s"; exit 0; }
  sleep 1
done
echo "ERROR: rate limiter did not answer on $BASE — tail $LOG" >&2
exit 1
