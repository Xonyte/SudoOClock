#!/bin/sh
# Sudo O'Clock hook. Usage: hook.sh start|event|decide|wait   (hook JSON on stdin)
# Never breaks Claude Code: if the bridge is not running, every mode exits 0 silently.
DIR="${CLAUDEWATCH_HOME:-$HOME/.claudewatch}"
SOCK="$DIR/hook.sock"
HERE=$(cd "$(dirname "$0")" && pwd)
CLAUDE_PID=$PPID

post() { # path, max seconds
  curl -s -m "$2" --unix-socket "$SOCK" -H "X-Claude-Pid: $CLAUDE_PID" \
    -H "X-Entrypoint: ${CLAUDE_CODE_ENTRYPOINT:-}" -H "X-Project: ${CLAUDE_PROJECT_DIR:-}" -H 'Content-Type: application/json' \
    --data-binary @- "http://bridge$1"
}

case "$1" in
  start) # SessionStart: bring the bridge up if needed, then register the session
    INPUT=$(cat)
    [ -e "$DIR/off" ] || node "$HERE/cli.mjs" start --quiet >/dev/null 2>&1
    printf '%s' "$INPUT" | post /hook/event 2 2>/dev/null
    ;;
  event)
    if [ -S "$SOCK" ]; then post /hook/event 2 2>/dev/null; else cat >/dev/null; fi
    ;;
  decide) # blocks until the watch answers, or the bridge withdraws the request
    if [ -S "$SOCK" ]; then post /hook/decide 3590 2>/dev/null; else cat >/dev/null; fi
    ;;
  wait) # asyncRewake: exit 2 hands the text on stderr to Claude, even when it is idle
    INPUT=$(cat)
    FAILS=0
    ID="$$-$(date +%s)"
    while kill -0 "$CLAUDE_PID" 2>/dev/null; do
      if OUT=$(printf '%s' "$INPUT" | post "/hook/wait?id=$ID" 60 2>/dev/null); then
        FAILS=0
        case "$OUT" in
          again) ;;
          send*) printf '%s\n' "${OUT#send}" >&2; exit 2 ;;
          *) exit 0 ;;
        esac
      else
        FAILS=$((FAILS + 1)); [ $FAILS -gt 40 ] && exit 0
        sleep 3
      fi
    done
    ;;
esac
exit 0
