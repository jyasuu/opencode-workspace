// Minimal OpenAI-compatible model that scripts an auto compaction. No real LLM, no cost.
// Usage: node fake-model.js <subagent|shell> <output-dir> [port]
const http = require("http"), fs = require("fs"), path = require("path")
const [scenario, out, port = 4555] = process.argv.slice(2)
const headings = ["Objective", "Requirements", "Decisions"].map((h) => `## ${h}\n- SUMMARY-MARK`).join("\n\n")
const summary = `${headings}\n\n## Work State\n### Completed\n- (none)\n\n### Active\n- job\n\n### Blocked\n- (none)\n\n## Next Move\n1. wait\n\n## Relevant Files\n(none)\n\n## Important Context\n- SUMMARY-MARK`
let again = false
const tool = (name, args) => ({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } })

http.createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", async () => {
    if (!req.url.includes("chat/completions")) return res.writeHead(404).end()
    const { messages, tools } = JSON.parse(body)
    const all = JSON.stringify(messages)
    const users = messages.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content))
    let kind, text = "ok", call, tokens = 1000
    if (/MUST summarize|Update the existing checkpoint/.test(users.at(-1) || "")) {
      kind = "summary"; text = summary
      await new Promise((r) => setTimeout(r, 3000)) // a real summary takes a while
      fs.writeFileSync(path.join(out, "summary-request.json"), JSON.stringify(messages, null, 1))
    } else if ((users.at(-1) || "").includes("verdict")) {
      kind = "judge"; text = '{"verdict":"done","reason":"ok"}'
    } else if (!tools?.length) { kind = "title"; text = "Test" }
    else if (scenario === "messages" && (users.at(-1) || "").includes("SECOND") && !again) {
      again = true; kind = "spawn2"; tokens = 95000; call = tool("shell", { command: "true" })
    }
    else if (all.includes("Context from session")) {
      kind = "carried"; text = "CARRIED-REPLY"
      fs.writeFileSync(path.join(out, "carried-request.json"), all)
    }
    else if (scenario === "goal") {
      if (all.includes("SUMMARY-MARK")) { kind = "waiting"; text = "waiting" }
      else { kind = "spawn"; tokens = 95000; call = tool("shell", { command: "sleep 5" }) }
    }
    else if (users[0].includes("CHILD-TASK") && !all.includes("SUMMARY-MARK")) {
      kind = "child"; await new Promise((r) => setTimeout(r, 12000)); text = "CHILD-RESULT"
    } else if (all.includes("CHILD-RESULT")) { kind = "final"; text = "FINAL-REPLY" }
    else if (all.includes("SUMMARY-MARK")) { kind = "waiting"; text = "waiting" }
    else {
      kind = "spawn"; tokens = 95000 // high usage forces auto compaction before the next step
      call = scenario === "messages" ? tool("shell", { command: "true" })
        : scenario === "shell"
        ? tool("shell", { command: "sleep 599", background: true })
        : tool("subagent", { agent: "general", description: "child job", prompt: "CHILD-TASK", background: true })
    }
    fs.appendFileSync(path.join(out, "requests.log"), kind + "\n")
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (o) => res.write("data: " + JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m1", ...o }) + "\n\n")
    send({ choices: [{ index: 0, delta: call ? { role: "assistant", tool_calls: [{ index: 0, ...call }] } : { role: "assistant", content: text } }] })
    send({ choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] })
    send({ choices: [], usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 } })
    res.end("data: [DONE]\n\n")
  })
}).listen(Number(port), "127.0.0.1")
