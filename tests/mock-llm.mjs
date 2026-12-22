// A tiny OpenAI-compatible mock model server for integration tests.
// Streams one assistant text chunk (delayed) and finishes.
import http from "node:http"

const port = Number(process.argv[2] || 4999)
const delayMs = Number(process.argv[3] || 250)

const server = http.createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString("utf8")
  let body = {}
  try { body = raw ? JSON.parse(raw) : {} } catch {}
  console.log(`[mock-llm] ${req.method} ${req.url} model=${body.model ?? "?"} stream=${body.stream ?? "?"}`)

  if (req.method === "GET" && req.url && req.url.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model", owned_by: "mock" }, { id: "mock-2", object: "model", owned_by: "mock" }] }))
    return
  }
  if (req.method !== "POST" || !req.url || !req.url.includes("chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: { message: "not found" } }))
    return
  }

  const model = body.model || "mock-1"
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUser = [...messages].reverse().find((m) => m.role === "user")
  const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "")
  const short = userText.slice(0, 80)
  // system prompts (titles etc.) get a short quiet reply
  const isTitle = /title/i.test(short) && messages.length <= 2
  const reply = isTitle ? "Mock session title" : `Mock reply (${model}) to: ${short}`

  const id = "chatcmpl-" + Math.random().toString(36).slice(2)
  const created = Math.floor(Date.now() / 1000)

  if (!body.stream) {
    await new Promise((r) => setTimeout(r, delayMs))
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
    }))
    return
  }

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  })
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
  const chunk = (delta, finish = null) => ({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  send(chunk({ role: "assistant", content: "" }))
  await new Promise((r) => setTimeout(r, delayMs))
  const mid = Math.ceil(reply.length / 2)
  send(chunk({ content: reply.slice(0, mid) }))
  await new Promise((r) => setTimeout(r, delayMs))
  send(chunk({ content: reply.slice(mid) }))
  send({ ...chunk({}, "stop"), usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })
  res.write("data: [DONE]\n\n")
  res.end()
})

server.listen(port, "127.0.0.1", () => console.log(`[mock-llm] listening on http://127.0.0.1:${port}`))
