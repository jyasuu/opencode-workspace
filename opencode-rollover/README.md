# opencode rollover plugin

Opens a new session after auto compaction.

## Install
Copy `tui.ts` and `server.ts` to `.opencode/plugins/rollover/` and set
`"compaction": { "background": false }`. `LIMIT` in both files must match.

## Options
`ROLLOVER_USER_MESSAGES=1 opencode` also carries recent user messages verbatim (up to 4000
characters) across rollovers. Off by default.

## Test (fake model, no API cost)
Needs `opencode` (tested with 2.7.0), `node`, `tmux`.

    ./test.sh subagent
    ./test.sh shell
    ./test.sh goal
    ./test.sh messages

Runs in a temporary HOME. `PORT=xxxx` changes the port, `KEEP=1` keeps the files.

## /goal
At a counted auto compaction an active goal is paused so the run can end, then set again in the
new session, which starts running. Round and stall counters restart. A goal that was already
paused is only mentioned in the carried text.

## Not covered
Goal with two TUIs, goal pause racing the end of a run, Two TUIs on one server, `LIMIT` > 1, native compaction, real models, macOS.
