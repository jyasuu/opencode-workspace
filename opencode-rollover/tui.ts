import { Plugin } from "@opencode/plugin/tui"

// Roll over at this auto compaction of a session. Keep in step with server.ts.
const LIMIT = 1

export default Plugin.define({
  id: "local.rollover",
  setup(context) {
    // sessionID -> summary of its latest auto compaction
    const pending = new Map<string, string>()
    const count = new Map<string, number>()

    const stopCompaction = context.data.on("session.compaction.ended", (event) => {
      const { sessionID, reason, text } = event.data
      const session = context.data.session.get(sessionID)
      if (reason !== "auto" || !session || session.parentID) return
      const n = (count.get(sessionID) ?? 0) + 1
      count.set(sessionID, n)
      if (n < LIMIT) return
      // Provider-native compaction has no readable summary, so there is nothing to carry over.
      if (!text.trim()) return void pending.delete(sessionID)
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
      const route = context.ui.router.current()
      if (!old || route.type !== "session" || route.sessionID !== sessionID) return
      pending.delete(sessionID)

      try {
        await context.data.session.message.sync(sessionID)
        const last = context.data.session.message
          .list(sessionID)
          .findLast((message) => message.type === "assistant" && message.content.some((part) => part.type === "text"))
        const reply =
          last?.type === "assistant"
            ? last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n")
            : ""

        // IDs derived from the old session make this safe when several TUIs react to the same event.
        const next = await context.client.session.create({
          id: `${sessionID}_next`,
          agent: old.agent,
          model: old.model,
          location: { directory: old.location.directory },
        })
        await context.client.session.synthetic({
          id: `msg_${sessionID.slice(4)}_next`,
          sessionID: next.id,
          text: `Context from session ${sessionID}.\n\n## Summary\n${summary}\n\n## Last reply\n${reply}`,
          description: "Carried over after auto compaction",
          resume: false, // wait for the next prompt instead of running now
        })
        context.ui.router.navigate({ type: "session", sessionID: next.id })
      } catch (error) {
        context.ui.toast.show({ message: `Rollover failed: ${String(error)}`, variant: "error" })
      }
    })

    return () => {
      stopCompaction()
      stopSucceeded()
    }
  },
})
