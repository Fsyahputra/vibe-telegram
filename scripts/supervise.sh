#!/usr/bin/env bash
# Run the bot forever: restart it whenever it exits, and keep the log across restarts so a
# crash can still be read afterwards. Usage: scripts/supervise.sh [extra log path]
set -u

cd "$(dirname "$0")/.." || exit 1

# Same environment as `npm start`: .env in the repo root.
if [ -f ./.env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

LOG="${1:-${VIBE_TELEGRAM_LOG:-$HOME/.local/state/vibe-telegram/bot.log}}"
mkdir -p "$(dirname "$LOG")"

while true; do
  printf '=== %s start (pid %s) ===\n' "$(date -Is)" "$$" >>"$LOG"
  node src/main.ts >>"$LOG" 2>&1
  code=$?
  printf '=== %s exit %s — restarting in 3s ===\n' "$(date -Is)" "$code" >>"$LOG"
  sleep 3
done
