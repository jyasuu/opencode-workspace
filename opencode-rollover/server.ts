import { Plugin } from "@opencode/plugin"
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Stop background shells from this compaction on. Keep in step with tui.ts.
const LIMIT = 1
const root = join(tmpdir(), "opencode-rollover")
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

export default Plugin.define({
  id: "local.rollover-server",
  async setup(ctx) {
    const count = new Map<string, number>()

    // Each background shell records its own PID and command, and removes the record when it exits.
    await ctx.tool.hook("execute.before", (event) => {
      const input = event.input as { command?: string; background?: boolean }
      if (event.tool !== "shell" || !input.background || !input.command) return
      const dir = join(root, event.sessionID)
      mkdirSync(dir, { recursive: true })
      const file = quote(join(dir, `${event.id}.pid`))
      event.input = {
        ...input,
        command: `trap ${quote(`rm -f ${file}`)} EXIT; printf '%s\\n%s' $$ ${quote(input.command)} > ${file}\n${input.command}`,
      }
    })

    // Runs before the summary request, so the summary can say what was stopped.
    await ctx.session.hook("compaction", (event) => {
      const n = (count.get(event.sessionID) ?? 0) + 1
      count.set(event.sessionID, n)
      if (n < LIMIT) return
      const dir = join(root, event.sessionID)
      let files: string[] = []
      try {
        files = readdirSync(dir)
      } catch {
        return
      }
      const stopped: string[] = []
      for (const name of files) {
        try {
          const [pid, ...command] = readFileSync(join(dir, name), "utf8").split("\n")
          if (Number(pid) > 1) {
            process.kill(-Number(pid), "SIGTERM") // the whole process group
            stopped.push(command.join(" "))
          }
        } catch {
          // already gone
        }
        rmSync(join(dir, name), { force: true })
      }
      if (stopped.length === 0) return
      event.messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `Note: these background shells were forcibly stopped just before this summary and did NOT finish. Record this under Blocked:\n${stopped.map((c) => `- ${c}`).join("\n")}`,
          },
        ],
      })
    })
  },
})
