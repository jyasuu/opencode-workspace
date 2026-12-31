#!/usr/bin/env bash
# End-to-end test of the rollover plugin. Needs: opencode, node, tmux.
# Usage: ./test.sh [subagent|shell|goal|messages]     (PORT=4555 by default, KEEP=1 keeps the temp dir)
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
  "env HOME='$HOME' XDG_CONFIG_HOME='$XDG_CONFIG_HOME' XDG_DATA_HOME='$XDG_DATA_HOME' XDG_STATE_HOME='$XDG_STATE_HOME' XDG_CACHE_HOME='$XDG_CACHE_HOME' ROLLOVER_USER_MESSAGES='$([ "$scenario" = messages ] && echo 1)' opencode --standalone --auto"

# Type the first input only once the fake model is selected; a prompt passed at startup can race config loading.
for _ in $(seq 30); do
  tmux -L "$sock" capture-pane -pt tui 2>/dev/null | grep -q "m1 fake" && break
  sleep 1
done
sleep 2
first=START
[ "$scenario" = goal ] && first="/goal GOAL-OBJECTIVE"
tmux -L "$sock" send-keys -t tui -l "$first"
sleep 1
tmux -L "$sock" send-keys -t tui Enter

for _ in $(seq 60); do
  if [ "$scenario" = goal ]; then
    grep -q judge "$work/requests.log" 2>/dev/null && { sleep 2; break; }
  else
    tmux -L "$sock" capture-pane -pt tui 2>/dev/null | grep -q "Carried over" && break
  fi
  sleep 1
done

fail=0
check() { if eval "$2"; then echo "PASS  $1"; else echo "FAIL  $1"; fail=1; fi; }
check "compaction summary requested" "grep -q summary '$work/requests.log'"
check "rolled over to a new session" "tmux -L $sock capture-pane -pt tui | grep -q 'Carried over'"
if [ "$scenario" = shell ]; then
  check "summary was told the shell was stopped" "grep -q 'forcibly stopped' '$work/summary-request.json'"
  check "background shell is gone" "! pgrep -f '^sleep 599' >/dev/null"
elif [ "$scenario" = goal ]; then
  check "goal restarted with the carried context" "grep -q GOAL-OBJECTIVE '$work/carried-request.json'"
  check "goal was judged in the new session" "sed -n '/carried/,\$p' '$work/requests.log' | grep -q judge"
else
  [ "$scenario" = subagent ] && check "waited for the subagent" "grep -q final '$work/requests.log'"
fi
sleep 3
check "new session started running" "grep -q carried '$work/requests.log'"
if [ "$scenario" = messages ]; then
  tmux -L "$sock" send-keys -t tui -l SECOND
  sleep 1
  tmux -L "$sock" send-keys -t tui Enter
  for _ in $(seq 40); do [ "$(grep -c carried "$work/requests.log")" -ge 2 ] && break; sleep 1; done
  check "messages from both generations carried" "grep -q 'user-messages>\[[^]]*START[^]]*SECOND' '$work/carried-request.json'"
else
  check "user messages not carried by default" "! grep -q '<user-messages>' '$work/carried-request.json'"
fi
echo "requests: $(tr '\n' ' ' < "$work/requests.log")"
[ $fail = 0 ] || tmux -L "$sock" capture-pane -pt tui
exit $fail
