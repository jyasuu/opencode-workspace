# opencode rollover plugin

Opens a new session after auto compaction.

## Install
Copy `tui.ts` and `server.ts` to `.opencode/plugins/rollover/` and set
`"compaction": { "background": false }`. `LIMIT` in both files must match.

## Test (fake model, no API cost)
Needs `opencode` (tested with 2.7.0), `node`, `tmux`.

    ./test.sh subagent
    ./test.sh shell

Runs in a temporary HOME. `PORT=xxxx` changes the port, `KEEP=1` keeps the files.

## Not covered
Two TUIs on one server, `LIMIT` > 1, native compaction, real models, macOS.
