import { Plugin } from "@opencode/plugin/tui"

// Roll over at this auto compaction of a session. Keep in step with server.ts.
const LIMIT = 1

// Opt in with ROLLOVER_USER_MESSAGES=1: also carry recent user messages verbatim.
const CARRY_USER_MESSAGES = process.env.ROLLOVER_USER_MESSAGES === "1"
const BUDGET = 4000 // characters, newest kept first
const BLOCK = /<user-messages>(.*)<\/user-messages>/g

// Newest messages that fit the budget, returned oldest first.
const recent = (texts: string[]) => {
  const kept: string[] = []
  let left = BUDGET
  for (let i = texts.length - 1; i >= 0 && left > 0; i--) {
    const text = texts[i]!.slice(0, left)
    kept.unshift(text)
    left -= text.length
  }
  return kept
}

// The goal plugin's read-only RPC, declared here because plugins cannot import @opencode/schema at runtime.
type GoalState = { objective: string; status: "active" | "paused" | "complete" }
const GOAL = {
  id: "opencode.goal",
  methods: {
    get: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
      output: {},
    },
  },
  events: {},
} as const

export default Plugin.define({
  id: "local.rollover",
  setup(context) {
    // sessionID -> summary of its latest auto compaction
    const pending = new Map<string, string>()
    const count = new Map<string, number>()
    // sessionID -> objective of the goal this TUI paused so that the run can end and roll over
    const held = new Map<string, Promise<string | undefined>>()

    const readGoal = async (sessionID: string) => {
      const directory = context.data.session.get(sessionID)?.location.directory
      if (!directory) return
      try {
        const goal = await context.client.rpc(GOAL).get({ sessionID }, { location: { directory } })
        return (goal ?? undefined) as GoalState | undefined
      } catch {
        return // no goal plugin
      }
    }
    const goalCommand = (sessionID: string, text: string) =>
      context.client.session.command({ sessionID, name: "goal", text })
    const viewing = (sessionID: string) => {
      const route = context.ui.router.current()
      return route.type === "session" && route.sessionID === sessionID
    }

    // An active goal keeps the run going, so pause it. Only one TUI's pause succeeds, so only one restarts it.
    const hold = async (sessionID: string) => {
      const goal = await readGoal(sessionID)
      if (goal?.status !== "active") return
      try {
        await goalCommand(sessionID, "pause")
        return goal.objective
      } catch {
        return
      }
    }

    const release = async (sessionID: string) => {
      const ours = await held.get(sessionID)
      held.delete(sessionID)
      if (ours) await goalCommand(sessionID, "resume").catch(() => {})
    }

    // Pause while the summary is still being written; after it ends the goal can finish before the pause lands.
    const stopStarted = context.data.on("session.compaction.started", (event) => {
      const { sessionID, reason } = event.data
      const session = context.data.session.get(sessionID)
      if (reason !== "auto" || !session || session.parentID || !viewing(sessionID)) return
      if ((count.get(sessionID) ?? 0) + 1 < LIMIT) return
      const before = held.get(sessionID)
      held.set(sessionID, Promise.resolve(before).then((objective) => objective ?? hold(sessionID)))
    })
    const stopFailed = context.data.on("session.compaction.failed", (event) => {
      // An earlier summary still waiting to roll over keeps the goal paused.
      if (!pending.has(event.data.sessionID)) void release(event.data.sessionID)
    })

    const stopCompaction = context.data.on("session.compaction.ended", (event) => {
      const { sessionID, reason, text } = event.data
      const session = context.data.session.get(sessionID)
      if (reason !== "auto" || !session || session.parentID) return
      const n = (count.get(sessionID) ?? 0) + 1
      count.set(sessionID, n)
      if (n < LIMIT) return
      // Provider-native compaction has no readable summary, so there is nothing to carry over.
      if (!text.trim()) {
        pending.delete(sessionID)
        return void release(sessionID)
      }
      pending.set(sessionID, text)
      context.ui.toast.show({ message: "Will open a new session once this run and its subagents finish" })
    })

    // Also fires again after a background subagent wakes the parent and it finishes.
    const stopSucceeded = context.data.on("session.execution.succeeded", async (event) => {
      const { sessionID } = event.data
      const summary = pending.get(sessionID)
      if (summary === undefined) return

      // Join: wait while anything in the session tree is running or queued.
      const busy = context.data.session.family(sessionID).some((id) => context.data.session.status(id) === "running")
      if (busy || context.data.session.pending.list(sessionID).length > 0) return

      // Background shells too. A finished one wakes the parent, so this handler runs again.
      const directory = context.data.session.get(sessionID)?.location.directory
      if (!directory) return
      const tree = new Set([sessionID, ...context.data.session.family(sessionID)])
      const shells = await context.client.shell.list({ location: { directory } })
      if (shells.data.some((shell) => shell.status === "running" && tree.has(String(shell.metadata.sessionID)))) {
        context.ui.toast.show({ message: "Rollover is waiting for a background shell" })
        return
      }

      const old = context.data.session.get(sessionID)
      // Cannot switch now, so do not leave the goal paused.
      if (!old || !viewing(sessionID)) return void release(sessionID)
      const ours = await held.get(sessionID)
      pending.delete(sessionID)
      held.delete(sessionID)

      try {
        await context.data.session.message.sync(sessionID)
        const last = context.data.session.message
          .list(sessionID)
          .findLast((message) => message.type === "assistant" && message.content.some((part) => part.type === "text"))
        const reply =
          last?.type === "assistant"
            ? last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
            : ""

        // Earlier generations arrive inside the carried-over message, so copy them forward as they are.
        let users = ""
        if (CARRY_USER_MESSAGES) {
          const texts = context.data.session.message.list(sessionID).flatMap((message) => {
            if (message.type === "user") return [message.text]
            if (message.type !== "synthetic") return []
            const block = [...message.text.matchAll(BLOCK)].at(-1)?.[1]
            return block ? (JSON.parse(block) as string[]) : []
          })
          const kept = recent(texts.filter((text) => text.trim()))
          if (kept.length)
            users = `\n\n## Recent user messages (oldest first; later ones win over earlier ones and the summary)\n<user-messages>${JSON.stringify(kept)}</user-messages>`
        }

        // Skip a goal the user cleared or replaced while we were waiting.
        const goal = await readGoal(sessionID)
        const paused = goal?.status === "paused" ? goal.objective : undefined
        const carry = ours !== undefined && ours === paused ? ours : undefined
        const note = paused && !carry ? `\n\n## Paused goal (not restarted)\n${paused}` : ""

        // IDs derived from the old session make this safe when several TUIs react to the same event.
        const next = await context.client.session.create({
          id: `${sessionID}_next`,
          agent: old.agent,
          model: old.model,
          location: { directory: old.location.directory },
        })
        // Run now, unless a goal does it (carried) or the user paused one.
        const resume = !paused
        const next_step = resume
          ? "\n\nContinue with the Next Move now. If nothing is left to do or you need the user, say so and stop."
          : ""
        await context.client.session.synthetic({
          id: `msg_${sessionID.slice(4)}_next`,
          sessionID: next.id,
          text: `Context from session ${sessionID}.\n\n## Summary\n${summary}\n\n## Last reply\n${reply}${users}${note}${next_step}`,
          description: "Carried over after auto compaction",
          resume,
        })
        context.ui.router.navigate({ type: "session", sessionID: next.id })
        // Setting the goal starts a run in the new session.
        if (carry)
          await goalCommand(next.id, carry).catch(() =>
            context.ui.toast.show({ message: `Goal not restarted. Run: /goal ${carry}`, variant: "error" }),
          )
      } catch (error) {
        // Keep the summary so the next finished run tries again, unless a newer one has arrived.
        if (!pending.has(sessionID)) pending.set(sessionID, summary)
        context.ui.toast.show({ message: `Rollover failed: ${String(error)}`, variant: "error" })
        if (ours) await goalCommand(sessionID, "resume").catch(() => {})
      }
    })

    return () => {
      stopStarted()
      stopFailed()
      stopCompaction()
      stopSucceeded()
    }
  },
})
