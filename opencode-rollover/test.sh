#!/usr/bin/env bash
# End-to-end test of the rollover plugin. Needs: opencode, node, tmux.
# Usage: ./test.sh [subagent|shell]     (PORT=4555 by default, KEEP=1 keeps the temp dir)
set -u
scenario=${1:-subagent}
port=${PORT:-4555}
src=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
sock=rollover-$$
export HOME="$work/home" XDG_CONFIG_HOME="$work/home/.config" XDG_DATA_HOME="$work/home/.local/share"
export XDG_STATE_HOME="$work/home/.local/state" XDG_CACHE_HOME="$work/home/.cache"
mkdir -p "$HOME" "$work/proj/.opencode/plugins/rollover"
cp "$src/tui.ts" "$src/server.ts" "$work/proj/.opencode/plugins/rollover/"
cat > "$work/proj/.opencode/opencode.jsonc" <<JSON
{
  "model": "fake/m1",
  "providers": { "fake": {
    "package": "@opencode/ai/providers/openai-compatible",
    "settings": { "baseURL": "http://127.0.0.1:$port/v1", "apiKey": "x" },
    "models": { "m1": { "capabilities": { "tools": true, "input": ["text"], "output": ["text"] },
                        "limit": { "context": 100000, "output": 4000 } } }
  } },
  "compaction": { "background": false, "keep": { "tokens": 0 } }
}
JSON
cleanup() {
  tmux -L "$sock" kill-server 2>/dev/null
  [ "${KEEP:-}" = 1 ] && echo "kept: $work" || rm -rf "$work"
}
trap cleanup EXIT

# tmux uses a private socket, so your own sessions are untouched.
tmux -L "$sock" new-session -d -s model "node '$src/fake-model.js' $scenario '$work' $port"
tmux -L "$sock" new-session -d -s tui -x 160 -y 45 -c "$work/proj" \
  "env HOME='$HOME' XDG_CONFIG_HOME='$XDG_CONFIG_HOME' XDG_DATA_HOME='$XDG_DATA_HOME' XDG_STATE_HOME='$XDG_STATE_HOME' XDG_CACHE_HOME='$XDG_CACHE_HOME' opencode --standalone --auto --prompt START"

for _ in $(seq 60); do
  tmux -L "$sock" capture-pane -pt tui 2>/dev/null | grep -q "Carried over" && break
  sleep 1
done

fail=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi; }
check "compaction summary requested" "grep -q summary '$work/requests.log'"
check "rolled over to a new session" "tmux -L $sock capture-pane -pt tui | grep -q 'Carried over'"
if [ "$scenario" = shell ]; then
  check "summary was told the shell was stopped" "grep -q 'forcibly stopped' '$work/summary-request.json'"
  check "background shell is gone" "! pgrep -f '^sleep 599' >/dev/null"
else
  check "waited for the subagent" "grep -q final '$work/requests.log'"
fi
echo "requests: $(tr '\n' ' ' < "$work/requests.log")"
[ $fail = 0 ] || tmux -L "$sock" capture-pane -pt tui
exit $fail
