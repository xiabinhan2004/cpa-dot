import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const workerPath = fileURLToPath(new URL("../worker/index.mjs", import.meta.url))
const SECRET = "test-access-SECRET-12345"
const RPC = "/oaiproto.codex_app_server_backend.ThreadService/"
const encode = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64")
const ndjson = (value) => `${JSON.stringify(value)}\n`

class Fixture {
  constructor(options = {}) {
    this.options = options
    this.messages = []
    this.host = []
    this.streams = new Map()
    this.waiters = []
    this.counter = 0
    this.threads = 0
    this.attach = new Map()
    this.closed = []
    this.child = spawn(process.execPath, [workerPath], { stdio: ["pipe", "pipe", "pipe"] })
    this.stderr = ""
    this.child.stderr.setEncoding("utf8")
    this.child.stderr.on("data", (data) => { this.stderr += data })
    this.exit = new Promise((resolve) => this.child.once("exit", resolve))
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      const msg = JSON.parse(line)
      this.messages.push(msg)
      if (msg.type === "host") this.handleHost(msg)
      for (const check of [...this.waiters]) check()
    })
  }
  send(msg) { if (!this.child.stdin.writableEnded) this.child.stdin.write(`${JSON.stringify(msg)}\n`) }
  reply(msg, result) { this.send({ type: "host_result", id: msg.id, call: msg.call, ok: true, result }) }
  wait(predicate, timeout = 5000) {
    const match = this.messages.find(predicate)
    if (match) return Promise.resolve(match)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.splice(this.waiters.indexOf(check), 1); reject(new Error(`Timed out; messages: ${this.messages.map((x) => x.type).join(",")}`)) }, timeout)
      const check = () => {
        const found = this.messages.find(predicate)
        if (!found) return
        clearTimeout(timer)
        this.waiters.splice(this.waiters.indexOf(check), 1)
        resolve(found)
      }
      this.waiters.push(check)
    })
  }
  async finish(id, autoAck = true) {
    let seen = 0
    while (true) {
      await this.wait((m) => m.id === id && ["chunk", "end", "failure"].includes(m.type) && this.messages.filter((x) => x.id === id && ["chunk", "end", "failure"].includes(x.type)).length > seen)
      const frames = this.messages.filter((m) => m.id === id && ["chunk", "end", "failure"].includes(m.type))
      while (seen < frames.length) {
        const frame = frames[seen++]
        if (frame.type === "chunk" && autoAck) this.send({ type: "ack", id })
        if (frame.type === "end" || frame.type === "failure") {
          return { terminal: frame, body: Buffer.concat(frames.filter((x) => x.type === "chunk").map((x) => Buffer.from(x.data, "base64"))).toString() }
        }
      }
    }
  }
  execute(id, protocol = "responses", stream = false, extra = {}) {
    const body = protocol === "responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }
    this.send({ type: "execute", id, protocol, output: protocol, stream, model: "gpt-6.2-astra", body: { ...body, model: "dot/wrong", stream: !stream }, credential: { accessToken: SECRET, accountId: "acct-test" }, callbackId: `cb-${id}`, ...extra })
  }
  async stop() {
    this.child.stdin.end()
    const exited = await Promise.race([this.exit.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 1000))])
    if (!exited) { this.child.kill(); await this.exit }
  }
  handleHost(msg) {
    this.host.push(msg)
    assert.equal(msg.request.host_callback_id, `cb-${msg.id}`)
    if (this.options.onHost?.(msg, this)) return
    if (msg.method === "host.http.operation_open") {
      this.reply(msg, { operation_id: `op-${++this.counter}` })
      return
    }
    if (msg.method === "host.http.cancel" || msg.method === "host.http.stream_close") {
      this.closed.push(msg)
      this.reply(msg, {})
      return
    }
    if (msg.method === "host.http.stream_read") {
      const stream = this.streams.get(msg.request.stream_id)
      assert.ok(stream, `unknown stream ${msg.request.stream_id}`)
      const chunk = stream.shift()
      if (chunk === undefined && (this.options.holdEmpty === true || this.options.holdEmpty?.(msg.request.stream_id))) return
      this.reply(msg, chunk === undefined ? { done: true } : { payload: encode(chunk) })
      return
    }
    assert.equal(msg.method, "host.http.do_stream")
    assert.ok(["https://codex-cloud-backend.chatgpt.com/grpc", "https://chatgpt.com/backend-api/codex/images/generations", "https://chatgpt.com/backend-api/codex/images/edits"].includes(msg.request.url))
    assert.equal(msg.request.headers.authorization[0], `Bearer ${SECRET}`)
    assert.ok(msg.request.operation_id)
    const rpc = JSON.parse(Buffer.from(msg.request.body, "base64"))
    const streamId = `stream-${++this.counter}`
    if (msg.request.url.includes("/images/")) {
      const image = this.options.imageResponse ?? { data: [{ generation_id: "img-1", b64_json: "aGVsbG8=" }], output_format: "webp", usage: { input_tokens: 2, output_tokens: 3 } }
      this.streams.set(streamId, [JSON.stringify(image)])
      this.reply(msg, { status_code: 200, headers: { "Content-Type": ["application/json"] }, stream_id: streamId })
      return
    }
    const method = rpc.method.slice(RPC.length)
    let chunks
    let contentType = "application/json"
    if (method === "Prewarm") {
      this.threads++
      chunks = [JSON.stringify({ thread: { id: `thread-${this.threads}` }, serviceTier: { null: {} } })]
    } else if (method === "Attach") {
      contentType = "application/x-ndjson"
      const thread = rpc.request.threadId
      const count = (this.attach.get(thread) || 0) + 1
      this.attach.set(thread, count)
      const frames = this.options.frames?.(thread, count, msg.id) ?? [
        { result: { notification: { turnStarted: { params: { threadId: thread, turn: { id: "turn-1" } } } } } },
        { result: { notification: { itemAgentMessageDelta: { params: { threadId: thread, turnId: "turn-1", itemId: "msg-1", delta: "PONG" } } } } },
        { result: { notification: { turnCompleted: { params: { threadId: thread, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } },
      ]
      chunks = frames.map(ndjson)
      this.options.onAttach?.(streamId, thread, count, msg.id, this)
    } else if (method === "AddUserMessage") {
      chunks = [JSON.stringify({ turn: { id: "turn-1" }, admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED" })]
    } else chunks = ["{}"]
    this.streams.set(streamId, chunks)
    this.reply(msg, { status_code: 200, headers: { "Content-Type": [contentType] }, stream_id: streamId })
  }
}

for (const protocol of ["responses", "chat", "anthropic"]) {
  for (const stream of [false, true]) {
    test(`${protocol}: ${stream ? "stream" : "JSON"} with host callbacks`, async (t) => {
      const f = new Fixture()
      t.after(() => f.stop())
      await f.wait((m) => m.type === "ready")
      f.execute("a", protocol, stream)
      const result = await f.finish("a")
      assert.equal(result.terminal.type, "end")
      const headersFrame = f.messages.find((m) => m.type === "headers" && m.id === "a")
      assert.equal(headersFrame.status, 200)
      assert.equal(headersFrame.headers["content-type"][0],
        stream && protocol === "chat" ? "application/json" : stream ? "text/event-stream; charset=utf-8" : "application/json")
      assert.match(result.body, /PONG/)
      // Chat streaming reaches CPA as bare JSON payloads (CPA re-wraps each chunk in `data:`),
      // while Responses and Anthropic streams stay framed as SSE.
      if (stream && protocol === "chat") {
        // Chunks are bare JSON payloads with no separator of their own; CPA re-wraps each one.
        const payloads = result.body.split(/(?<=\})(?=\{)/).filter(Boolean)
        assert.ok(payloads.length >= 2, `expected split chat payloads, got ${payloads.length}`)
        for (const payload of payloads) {
          assert.doesNotMatch(payload, /^data:/)
          assert.equal(JSON.parse(payload).object, "chat.completion.chunk")
        }
        assert.ok(!result.body.includes("[DONE]"))
        assert.ok(payloads.some((payload) => JSON.parse(payload).choices[0].finish_reason === "stop"))
      } else {
        assert.match(result.body, stream ? /text\/event-stream|data:/ : /gpt-6\.2-astra/)
      }
      const requests = f.host.filter((m) => m.method === "host.http.do_stream").map((m) => JSON.parse(Buffer.from(m.request.body, "base64")))
      assert.deepEqual(requests.map((x) => x.method.slice(RPC.length)), ["Prewarm", "Attach", "AddUserMessage"])
      assert.equal(requests[2].request.model, "gpt-6.2-astra")
      assert.ok(!f.stderr.includes(SECRET))
    })
  }
}

for (const protocol of ["responses", "chat", "anthropic"]) {
  for (const stream of [false, true]) {
    test(`${protocol}: image generation ${stream ? "stream" : "JSON"} uses the direct endpoint`, async (t) => {
      const f = new Fixture()
      t.after(() => f.stop())
      await f.wait((m) => m.type === "ready")
      const body = protocol === "responses" ? { input: "draw a dot" } : { messages: [{ role: "user", content: "draw a dot" }] }
      f.execute("image", protocol, stream, { model: "gpt-image-2", body: { ...body, output_format: "webp" } })
      const result = await f.finish("image")
      assert.equal(result.terminal.type, "end")
      const request = f.host.find((m) => m.method === "host.http.do_stream")
      assert.match(request.request.url, /images\/generations$/)
      assert.deepEqual(JSON.parse(Buffer.from(request.request.body, "base64")), { prompt: "draw a dot", model: "gpt-image-2", n: 1, output_format: "webp" })
      assert.match(result.body, /aGVsbG8=/)
      if (protocol === "responses") assert.match(result.body, /image_generation_call/)
      else assert.match(result.body, /data:image\/webp;base64/)
      if (stream && protocol === "anthropic") assert.doesNotMatch(result.body, /image_delta/)
      assert.ok(!f.stderr.includes(SECRET))
    })
  }
}

test("rc.3 chat image request accepts streaming options and returns usage", async (t) => {
  const f = new Fixture()
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("dsh-image", "chat", true, { model: "gpt-image-2", body: {
    messages: [{ role: "user", content: "draw a dot" }], store: false,
    stream_options: { include_usage: true }, max_completion_tokens: 8192,
  } })
  const result = await f.finish("dsh-image")
  assert.equal(result.terminal.type, "end")
  const frames = result.body.split(/(?<=\})(?=\{)/).map(JSON.parse)
  assert.ok(frames.some((frame) => frame.choices?.[0]?.delta?.content?.includes("aGVsbG8=")))
  assert.deepEqual(frames.at(-1).usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 })
})

test("rc.3 chat streaming options reach the upstream and preserve usage", async (t) => {
  const f = new Fixture({ frames(thread) {
    const turn = { threadId: thread, turnId: "turn-1" }
    return [
      { result: { notification: { itemAgentMessageDelta: { params: { ...turn, itemId: "msg-1", delta: "PONG" } } } } },
      { result: { notification: { threadTokenUsageUpdated: { params: { ...turn, tokenUsage: { last: { inputTokens: "12", outputTokens: "3", totalTokens: "15" } } } } } } },
      { result: { notification: { turnCompleted: { params: { threadId: thread, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } },
    ]
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("dsh-default", "chat", true, { body: { messages: [{ role: "user", content: "hello" }],
    stream_options: { include_usage: true }, store: false, max_completion_tokens: 8192, reasoning_effort: "high" } })
  const result = await f.finish("dsh-default")
  assert.equal(result.terminal.type, "end")
  const frames = result.body.split(/(?<=\})(?=\{)/).map(JSON.parse)
  assert.ok(frames.some((frame) => frame.choices?.[0]?.delta?.content === "PONG"))
  assert.deepEqual(frames.at(-1).usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })
})

test("Anthropic's required token limit reaches the Dot transport", async (t) => {
  const f = new Fixture()
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("anthropic-limit", "anthropic", false, { body: { max_tokens: 128, messages: [{ role: "user", content: "hello" }] } })
  assert.equal((await f.finish("anthropic-limit")).terminal.type, "end")
  assert.ok(f.host.some((m) => m.method === "host.http.do_stream"))
})

test("normal lifecycle notifications and string usage complete through the worker", async (t) => {
  const f = new Fixture({ frames(thread) {
    const notify = (name, params) => ({ result: { notification: { [name]: { params } } } })
    const turn = { threadId: thread, turnId: "turn-1" }
    return [
      notify("threadStatusChanged", { threadId: thread, status: { type: "active" } }),
      notify("turnStarted", { threadId: thread, turn: { id: "turn-1" } }),
      notify("itemStarted", { ...turn, item: { reasoning: { id: "r" } } }),
      notify("itemReasoningSummaryPartAdded", { ...turn, itemId: "r", summaryIndex: 0 }),
      notify("itemCompleted", { ...turn, item: { reasoning: { id: "r" } } }),
      notify("modelRerouted", { ...turn, fromModel: "model-a", toModel: "model-b" }),
      notify("rawResponseItemCompleted", { ...turn, item: {} }),
      notify("turnModerationMetadata", { ...turn, metadata: {} }),
      notify("itemAgentMessageDelta", { ...turn, itemId: "msg-1", delta: "PONG" }),
      notify("threadTokenUsageUpdated", { ...turn, tokenUsage: { last: { inputTokens: "12", outputTokens: "3", totalTokens: "15" } } }),
      notify("turnCompleted", { threadId: thread, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } }),
    ]
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("lifecycle", "responses")
  const result = await f.finish("lifecycle")
  assert.equal(result.terminal.type, "end")
  const body = JSON.parse(result.body)
  assert.equal(body.output[0].content[0].text, "PONG")
  assert.deepEqual(body.usage, { input_tokens: 12, output_tokens: 3, total_tokens: 15 })
})

test("missing credentials and missing previous_response_id fail without network", async (t) => {
  const f = new Fixture()
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("missing", "chat", false, { credential: {} })
  assert.equal((await f.finish("missing")).terminal.status, 401)
  f.execute("previous", "responses", false, { body: { input: "next", previous_response_id: "absent" } })
  const result = await f.finish("previous")
  assert.equal(result.terminal.status, 404)
  assert.match(result.terminal.message, /previous_response_id/)
  assert.equal(f.host.length, 0)
})

test("response chains reuse the same thread", async (t) => {
  const f = new Fixture()
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("first")
  const response = JSON.parse((await f.finish("first")).body)
  f.execute("next", "responses", false, { body: { input: "next", previous_response_id: response.id } })
  assert.equal((await f.finish("next")).terminal.type, "end")
  const calls = f.host.filter((m) => m.method === "host.http.do_stream").map((m) => JSON.parse(Buffer.from(m.request.body, "base64")))
  assert.equal(calls.filter((x) => x.method.endsWith("/Prewarm")).length, 1)
  assert.equal(calls.find((x) => x.method.endsWith("/Resume")).request.threadId, "thread-1")
})

test("callback errors never disclose credentials", async (t) => {
  const f = new Fixture({ onHost(msg, fixture) {
    if (msg.method !== "host.http.operation_open") return false
    fixture.send({ type: "host_result", id: msg.id, call: msg.call, ok: false, error: `Authorization: Bearer ${SECRET}` })
    return true
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("error")
  const result = await f.finish("error")
  assert.equal(result.terminal.status, 502)
  assert.ok(!JSON.stringify(result).includes(SECRET))
  assert.ok(!f.stderr.includes(SECRET))
})

test("cancel interrupts a pending host request and closes a late stream", async (t) => {
  let held
  const f = new Fixture({ onHost(msg) {
    if (msg.method === "host.http.do_stream" && !held) { held = msg; return true }
    return false
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("cancel")
  await f.wait((m) => m.type === "host" && m.method === "host.http.do_stream")
  f.send({ type: "cancel", id: "cancel" })
  assert.equal((await f.finish("cancel")).terminal.status, 499)
  await f.wait((m) => m.type === "host" && m.method === "host.http.cancel")
  f.reply(held, { status_code: 200, headers: {}, stream_id: "late-stream" })
  await f.wait((m) => m.type === "host" && m.method === "host.http.stream_close" && m.request.stream_id === "late-stream")
})

test("parallel requests handle out-of-order host results", async (t) => {
  const held = []
  const f = new Fixture({ onHost(msg, fixture) {
    if (msg.method !== "host.http.operation_open" || held.length >= 2) return false
    held.push(msg)
    if (held.length === 2) {
      fixture.reply(held[1], { operation_id: "op-b" })
      fixture.reply(held[0], { operation_id: "op-a" })
    }
    return true
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("one")
  f.execute("two")
  const [a, b] = await Promise.all([f.finish("one"), f.finish("two")])
  assert.equal(a.terminal.type, "end")
  assert.equal(b.terminal.type, "end")
  assert.match(a.body, /PONG/)
  assert.match(b.body, /PONG/)
})

test("late operation open is cancelled after request cancellation", async (t) => {
  let held
  const f = new Fixture({ onHost(msg) {
    if (msg.method === "host.http.operation_open") { held = msg; return true }
    return false
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("open-cancel")
  await f.wait((m) => m.type === "host" && m.method === "host.http.operation_open")
  f.send({ type: "cancel", id: "open-cancel" })
  assert.equal((await f.finish("open-cancel")).terminal.status, 499)
  f.reply(held, { operation_id: "late-operation" })
  await f.wait((m) => m.type === "host" && m.method === "host.http.cancel" && m.request.operation_id === "late-operation")
  assert.ok(!f.host.some((m) => m.method === "host.http.do_stream"))
})

test("cancel interrupts a pending host stream read", async (t) => {
  let held
  const f = new Fixture({ onHost(msg) {
    if (msg.method === "host.http.stream_read" && !held) { held = msg; return true }
    return false
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("read-cancel")
  await f.wait((m) => m.type === "host" && m.method === "host.http.stream_read")
  f.send({ type: "cancel", id: "read-cancel" })
  assert.equal((await f.finish("read-cancel")).terminal.status, 499)
  await f.wait((m) => m.type === "host" && m.method === "host.http.stream_close" && m.request.stream_id === held.request.stream_id)
  await f.wait((m) => m.type === "host" && m.method === "host.http.cancel")
  f.reply(held, { payload: encode("late"), done: true })
})

test("streamed upstream errors do not disclose credentials", async (t) => {
  const f = new Fixture({ frames(thread) {
    return [{ result: { notification: { error: { params: { threadId: thread, turnId: "turn-1", error: { message: `Authorization: Bearer ${SECRET}` }, willRetry: false } } } } }]
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("stream-error", "responses", true)
  const result = await f.finish("stream-error")
  assert.equal(result.terminal.type, "end")
  assert.match(result.body, /Upstream request failed/)
  assert.ok(!result.body.includes(SECRET))
  assert.ok(!f.stderr.includes(SECRET))
})

for (const stream of [false, true]) {
  for (const hasUsage of [false, true]) {
    test(`chat ${stream ? "stream" : "JSON"} preserves the local tool name and available usage`, async (t) => {
      const f = new Fixture({ frames(thread) {
        return [
          ...(hasUsage ? [{ result: { notification: { threadTokenUsageUpdated: { params: { threadId: thread, turnId: "turn-1", tokenUsage: { last: { inputTokens: 12, outputTokens: 3, totalTokens: 15 } } } } } } }] : []),
          { result: { serverRequest: { itemToolCall: { id: { string: "request-1" }, params: { threadId: thread, turnId: "turn-1", callId: "call-1", tool: "local__apply_patch", arguments: {} } } } } },
        ]
      } })
      t.after(() => f.stop())
      await f.wait((m) => m.type === "ready")
      f.execute("alias", "chat", stream, { body: {
        messages: [{ role: "user", content: "patch" }],
        tools: [{ type: "function", function: { name: "apply_patch", parameters: { type: "object" } } }],
        ...(stream ? { stream_options: { include_usage: true } } : {}),
      } })
      const reply = await f.finish("alias")
      assert.equal(reply.terminal.type, "end")
      const frames = stream ? reply.body.split(/(?<=\})(?=\{)/).map(JSON.parse) : [JSON.parse(reply.body)]
      const calls = frames.flatMap((frame) => frame.choices.flatMap((choice) => choice.delta?.tool_calls ?? choice.message?.tool_calls ?? []))
      assert.equal(calls[0].function.name, "apply_patch")
      const usage = frames.find((frame) => frame.usage)?.usage
      assert.equal(usage?.total_tokens, hasUsage ? 15 : undefined)
    })
  }
}

for (const protocol of ["responses", "chat", "anthropic"]) {
  test(`${protocol} resumes tool call on its original thread`, async (t) => {
    const parked = new Set()
    const f = new Fixture({
      onAttach(streamId, _thread, count) { if (count === 1) parked.add(streamId) },
      holdEmpty(streamId) { return parked.has(streamId) },
      frames(thread, count) {
        if (count !== 1) return [
          { result: { notification: { itemAgentMessageDelta: { params: { threadId: thread, turnId: "turn-1", itemId: "done", delta: "AFTER_TOOL" } } } } },
          { result: { notification: { turnCompleted: { params: { threadId: thread, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } },
        ]
        return [
          { result: { notification: { turnStarted: { params: { threadId: thread, turn: { id: "turn-1" } } } } } },
          { result: { serverRequest: { itemToolCall: { id: { string: "request-1" }, params: { threadId: thread, turnId: "turn-1", callId: "call-1", tool: "write", arguments: {} } } } } },
        ]
      },
    })
    t.after(() => f.stop())
    await f.wait((m) => m.type === "ready")
    const tools = protocol === "chat" ? [{ type: "function", function: { name: "write", parameters: { type: "object" } } }] : protocol === "responses" ? [{ type: "function", name: "write", parameters: { type: "object" } }] : [{ name: "write", input_schema: { type: "object" } }]
    const firstBody = protocol === "responses" ? { input: "write", tools } : { messages: [{ role: "user", content: "write" }], tools }
    f.execute("tool-first", protocol, true, { body: firstBody })
    const first = await f.finish("tool-first")
    assert.equal(first.terminal.type, "end")
    assert.match(first.body, /call-1/)
    const nextBody = protocol === "responses" ? { tools, input: [{ type: "function_call_output", call_id: "call-1", output: "ok" }] } : protocol === "chat" ? {
      tools,
      store: false,
      messages: [
        { role: "user", content: "write" },
        { role: "assistant", content: null, reasoning_content: "thinking", tool_calls: [{ id: "call-1", type: "function", function: { name: "write", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call-1", content: "ok" },
      ],
    } : { tools, messages: [
      { role: "user", content: "write" },
      { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "write", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "ok" }] },
    ] }
    f.execute("tool-next", protocol, false, { body: nextBody })
    const next = await f.finish("tool-next")
    assert.equal(next.terminal.type, "end")
    assert.match(next.body, /AFTER_TOOL/)
    const calls = f.host.filter((m) => m.method === "host.http.do_stream").map((m) => JSON.parse(Buffer.from(m.request.body, "base64")))
    assert.equal(calls.filter((x) => x.method.endsWith("/Prewarm")).length, 1)
    assert.equal(calls.find((x) => x.method.endsWith("/RespondServerRequest")).request.threadId, "thread-1")
  })
}

test("chat screenshot continuation responds on the original pending thread", async (t) => {
  const parked = new Set()
  const f = new Fixture({
    onAttach(streamId, _thread, count) { if (count === 1) parked.add(streamId) },
    holdEmpty(streamId) { return parked.has(streamId) },
    frames(thread, count) {
      return count === 1
        ? [{ result: { serverRequest: { itemToolCall: { id: { string: "request-1" }, params: { threadId: thread, turnId: "turn-1", callId: "call-1", tool: "screenshot", arguments: {} } } } } }]
        : [
          { result: { notification: { itemAgentMessageDelta: { params: { threadId: thread, turnId: "turn-1", itemId: "done", delta: "IMAGE_SEEN" } } } } },
          { result: { notification: { turnCompleted: { params: { threadId: thread, turn: { id: "turn-1", status: "TURN_STATUS_COMPLETED" } } } } } },
        ]
    },
  })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  const tools = [{ type: "function", function: { name: "screenshot", parameters: { type: "object" } } }]
  f.execute("screen-first", "chat", true, { body: { messages: [{ role: "user", content: "screenshot" }], tools } })
  assert.equal((await f.finish("screen-first")).terminal.type, "end")
  f.execute("screen-next", "chat", true, { body: { tools, store: false, stream_options: { include_usage: true }, messages: [
    { role: "user", content: "screenshot" },
    { role: "assistant", content: null, reasoning_content: "thinking", tool_calls: [{ id: "call-1", type: "function", function: { name: "screenshot", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-1", content: "captured screen" },
    { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", image_url: { url: "data:image/png;base64,aA==" } }] },
  ] } })
  const next = await f.finish("screen-next")
  assert.equal(next.terminal.type, "end")
  assert.match(next.body, /IMAGE_SEEN/)
  const calls = f.host.filter((m) => m.method === "host.http.do_stream").map((m) => JSON.parse(Buffer.from(m.request.body, "base64")))
  assert.equal(calls.filter((call) => call.method.endsWith("/Prewarm")).length, 1)
  const responded = calls.find((call) => call.method.endsWith("/RespondServerRequest")).request
  assert.equal(responded.threadId, "thread-1")
  assert.deepEqual(responded.result.dynamicToolCallResponse.contentItems.values, [
    { inputText: { text: "captured screen" } },
    { inputImage: { imageUrl: "data:image/png;base64,aA==" } },
  ])
})

test("ack gates worker chunks and a resumed ack continues the stream", async (t) => {
  const f = new Fixture({ frames(thread) {
    const delta = "x".repeat(16000)
    return Array.from({ length: 150 }, () => ({ result: { notification: { itemAgentMessageDelta: { params: { threadId: thread, turnId: "turn-1", itemId: "msg-1", delta } } } } }))
  } })
  t.after(() => f.stop())
  await f.wait((m) => m.type === "ready")
  f.execute("backpressure", "responses", true)
  await f.wait((m) => m.type === "chunk" && m.id === "backpressure")
  // Without an ack the worker must not produce a second chunk; the byte ceiling for a
  // single response belongs to the native host, which enforces it while decoding chunks.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(f.messages.filter((m) => m.type === "chunk" && m.id === "backpressure").length, 1)
  assert.ok(!f.host.some((m) => m.method === "host.http.cancel"))
  f.send({ type: "ack", id: "backpressure" })
  await f.wait((m) => m.type === "chunk" && m.id === "backpressure" && f.messages.filter((x) => x.type === "chunk" && x.id === "backpressure").length >= 2)
})
