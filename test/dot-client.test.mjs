import test from "node:test"
import assert from "node:assert/strict"
import { createDotClient, DotError } from "../worker/dot-client.mjs"

const RPC = "/oaiproto.codex_app_server_backend.ThreadService/"
const URL = "https://codex-cloud-backend.chatgpt.com/grpc"
const credentials = { accessToken: "fixture-token", accountId: "fixture-account" }
const normalRequest = { model: "model-a", inputItems: [{ text: { text: "hello" } }] }
const encode = (event) => `${JSON.stringify(event)}\n`
const notification = (name, params) => ({ result: { notification: { [name]: { params } } } })
const text = (delta, turnId = "turn-1", itemId = "item-1") => notification("itemAgentMessageDelta", { threadId: "thread-1", turnId, itemId, delta })
const completed = (turnId = "turn-1", status = "TURN_STATUS_COMPLETED") => notification("turnCompleted", { threadId: "thread-1", turn: { id: turnId, status } })
const tool = (id = "request-1", callId = "call-1") => ({ result: { serverRequest: { itemToolCall: {
  id: { string: id }, params: { threadId: "thread-1", turnId: "turn-1", callId, tool: "weather", arguments: { city: "北京" } },
} } } })

function makeFixture({ frames = [text("ok"), completed()], attachFrames, chunkBytes, hold = false, overrides = {} } = {}) {
  const calls = []
  const streams = []
  let attachCount = 0
  const fetchImpl = async (url, init) => {
    assert.equal(url, URL)
    assert.equal(init.method, "POST")
    const body = JSON.parse(init.body)
    assert.ok(body.method.startsWith(RPC))
    const method = body.method.slice(RPC.length)
    calls.push({ method, request: body.request, headers: init.headers, signal: init.signal, redirect: init.redirect })
    if (overrides[method]) return overrides[method](body.request, init, calls)
    if (method === "Attach") {
      const source = attachFrames ? attachFrames[attachCount] : frames
      attachCount++
      const data = new TextEncoder().encode((source || []).map(encode).join(""))
      const chunks = []
      const size = chunkBytes || Math.max(data.length, 1)
      for (let i = 0; i < data.length; i += size) chunks.push(data.slice(i, i + size))
      const state = { cancelled: 0 }
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
          if (!hold) controller.close()
        },
        cancel() { state.cancelled++ },
      })
      streams.push(state)
      return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8" } })
    }
    if (method === "Prewarm") return Response.json({ thread: { id: "thread-1" } })
    if (method === "AddUserMessage") return Response.json({ turn: { id: "turn-1" }, admissionOutcome: "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED" })
    return Response.json({})
  }
  const client = createDotClient({ fetchImpl, credential: credentials })
  return { calls, streams, client, fetchImpl }
}

async function collect(iterable) {
  const result = []
  for await (const event of iterable) result.push(event)
  return result
}

test("prewarm, attach, add use native requests and filter unrelated turns", async () => {
  const f = makeFixture({ chunkBytes: 1, frames: [
    notification("turnStarted", { threadId: "thread-1", turn: { id: "old" } }),
    text("WRONG", "old"), text("你🌟好"),
    notification("itemReasoningTextDelta", { threadId: "thread-1", turnId: "turn-1", itemId: "reason-1", delta: "思考" }),
    notification("itemCompleted", { threadId: "thread-1", turnId: "turn-1", item: { agentMessage: { id: "item-1", text: "你🌟好" } } }),
    notification("threadTokenUsageUpdated", { threadId: "thread-1", turnId: "turn-1", tokenUsage: { last: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } } }),
    completed("old"), completed(),
  ] })
  const request = { ...normalRequest, effort: "high", developerInstructions: "rules", baseInstructions: "base", serviceTier: "fast", outputSchema: { type: "object" }, dynamicTools: [
    { name: "weather", description: "forecast", parameters: { type: "object", properties: { city: { type: "string" } } } },
  ] }
  const events = await collect(f.client.run(request))
  assert.deepEqual(f.calls.map((call) => call.method), ["Prewarm", "Attach", "AddUserMessage"])
  for (const call of f.calls) {
    assert.equal(call.headers.Authorization, "Bearer fixture-token")
    assert.equal(call.headers["ChatGPT-Account-Id"], "fixture-account")
    assert.equal(call.headers["Content-Type"], "application/json")
    assert.equal(call.redirect, "error")
  }
  assert.equal(f.calls[1].headers.Accept, "application/x-ndjson")
  assert.equal(f.calls[0].request.model, "model-a")
  assert.equal(f.calls[0].request.developerInstructions, "rules")
  assert.equal(f.calls[0].request.baseInstructions, "base")
  assert.deepEqual(f.calls[0].request.dynamicTools.values, [{ function: { name: "weather", description: "forecast", inputSchema: request.dynamicTools[0].parameters } }])
  assert.deepEqual(f.calls[1].request, { threadId: "thread-1" })
  assert.deepEqual(f.calls[2].request.input, { values: request.inputItems })
  assert.equal(f.calls[2].request.effort, "high")
  assert.deepEqual(f.calls[2].request.outputSchema, { type: "object" })
  assert.match(f.calls[2].request.clientUserMessageId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(events.map((e) => e.type), ["thread", "text_delta", "reasoning_delta", "completed"])
  assert.equal(events[1].delta, "你🌟好")
  assert.equal(events[2].delta, "思考")
  assert.deepEqual(events[3].usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 })
})

test("thread-level usage is retained, while other turns and threads are filtered", async () => {
  const f = makeFixture({ frames: [
    notification("threadTokenUsageUpdated", { threadId: "thread-1", turnId: "old", tokenUsage: { last: { inputTokens: 999 } } }),
    notification("threadTokenUsageUpdated", { threadId: "other", tokenUsage: { last: { inputTokens: 888 } } }),
    notification("threadTokenUsageUpdated", { threadId: "thread-1", tokenUsage: { last: { inputTokens: 8, outputTokens: 2 } } }),
    completed(),
  ] })
  const events = await collect(f.client.run(normalRequest))
  assert.deepEqual(events.at(-1).usage, { inputTokens: 8, outputTokens: 2 })
  const ambiguous = makeFixture({ frames: [notification("threadTokenUsageUpdated", { tokenUsage: { last: { inputTokens: 3 } } })] })
  await assert.rejects(collect(ambiguous.client.run(normalRequest)), /missing its threadId and turnId/)
})

test("JWT metadata supplies account and FedRamp headers without leaking token data", async () => {
  const jwt = (payload) => `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
  const accessToken = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "claim-account", chatgpt_account_is_fedramp: true }, marker: "payload-marker" })
  const idToken = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "id-account" } })
  const f = makeFixture()
  const client = createDotClient({ fetchImpl: f.fetchImpl, credential: { accessToken, idToken, accountId: "explicit-account" } })
  await collect(client.run(normalRequest))
  assert.equal(f.calls[0].headers["ChatGPT-Account-Id"], "claim-account")
  assert.equal(f.calls[0].headers["X-OpenAI-Fedramp"], "true")
  const idOnly = makeFixture()
  await collect(createDotClient({ fetchImpl: idOnly.fetchImpl, credential: { accessToken: "not-a-jwt", idToken } }).run(normalRequest))
  assert.equal(idOnly.calls[0].headers["ChatGPT-Account-Id"], "id-account")
  const malformed = makeFixture()
  await collect(createDotClient({ fetchImpl: malformed.fetchImpl, credential: { accessToken: "malformed.token", accountId: "fallback-account" } }).run(normalRequest))
  assert.equal(malformed.calls[0].headers["ChatGPT-Account-Id"], "fallback-account")
  const errorFixture = makeFixture({ overrides: { Prewarm: () => Response.json({ message: `${accessToken} ${accessToken.split(".")[1]} ${JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "claim-account", chatgpt_account_is_fedramp: true }, marker: "payload-marker" })}` }, { status: 401 }) } })
  await assert.rejects(collect(createDotClient({ fetchImpl: errorFixture.fetchImpl, credential: { accessToken, idToken } }).run(normalRequest)), (error) => {
    assert.ok(!error.message.includes(accessToken))
    assert.ok(!error.message.includes(accessToken.split(".")[1]))
    assert.ok(!error.message.includes("payload-marker"))
    return true
  })
})

test("plain completed item is emitted as text, once", async () => {
  const f = makeFixture({ frames: [notification("itemCompleted", { threadId: "thread-1", turnId: "turn-1", item: { agentMessage: { id: "x", text: "only final" } } }), completed()] })
  const events = await collect(f.client.run(normalRequest))
  assert.deepEqual(events.filter((e) => e.type === "text_delta").map((e) => e.delta), ["only final"])
})

test("conflicting final text raises an error", async () => {
  const f = makeFixture({ frames: [text("one"), notification("itemCompleted", { threadId: "thread-1", turnId: "turn-1", item: { agentMessage: { id: "item-1", text: "different" } } }), completed()] })
  await assert.rejects(collect(f.client.run(normalRequest)), /conflicts with text deltas/)
})

test("notifications are observable rather than silently dropped", async () => {
  const f = makeFixture({ frames: [notification("futureFeature", { threadId: "thread-1", turnId: "turn-1", payload: "value" }), completed()] })
  const events = await collect(f.client.run(normalRequest))
  assert.deepEqual(events[1], { type: "notification", name: "futureFeature", params: { threadId: "thread-1", turnId: "turn-1", payload: "value" } })
})

test("early EOF is an error even after output", async () => {
  const f = makeFixture({ frames: [text("partial")] })
  const seen = []
  await assert.rejects(async () => { for await (const event of f.client.run(normalRequest)) seen.push(event) }, /before turn completion/)
  assert.ok(seen.some((event) => event.type === "text_delta"))
  assert.ok(!seen.some((event) => event.type === "completed"))
})

test("upstream failed turn, envelope, HTTP and RPC errors propagate", async (t) => {
  const cases = [
    { name: "failed turn", fixture: { frames: [completed("turn-1", "TURN_STATUS_FAILED")] }, match: /TURN_STATUS_FAILED/ },
    { name: "stream error", fixture: { frames: [{ error: { code: 7, message: "blocked" } }] }, match: /blocked/, status: 403 },
    { name: "HTTP", fixture: { overrides: { Prewarm: () => Response.json({ message: "bad fixture-token" }, { status: 401 }) } }, match: /bad \[redacted\]/, status: 401 },
    { name: "RPC", fixture: { overrides: { AddUserMessage: () => Response.json({ code: "RESOURCE_EXHAUSTED", message: "limited" }) } }, match: /limited/, status: 429 },
  ]
  for (const item of cases) await t.test(item.name, async () => {
    const f = makeFixture(item.fixture)
    await assert.rejects(collect(f.client.run(normalRequest)), (error) => {
      assert.ok(error instanceof DotError)
      assert.match(error.message, item.match)
      if (item.status) assert.equal(error.httpStatus, item.status)
      return true
    })
  })
})

test("reject invalid stream type and malformed NDJSON", async (t) => {
  await t.test("content type", async () => {
    const f = makeFixture({ overrides: { Attach: () => new Response("{}", { headers: { "content-type": "application/json" } }) } })
    await assert.rejects(collect(f.client.run(normalRequest)), /expected an NDJSON/)
    assert.deepEqual(f.calls.map((x) => x.method), ["Prewarm", "Attach"])
  })
  await t.test("malformed line", async () => {
    const f = makeFixture({ overrides: { Attach: () => new Response("{broken}\n", { headers: { "content-type": "application/x-ndjson" } }) } })
    await assert.rejects(collect(f.client.run(normalRequest)), /Invalid NDJSON/)
  })
  await t.test("malformed UTF-8", async () => {
    const f = makeFixture({ overrides: { Attach: () => new Response(new Uint8Array([255, 10]), { headers: { "content-type": "application/x-ndjson" } }) } })
    await assert.rejects(collect(f.client.run(normalRequest)), /Invalid UTF-8/)
  })
})

test("signal cancellation releases stalled Attach and does not report completion", async () => {
  const f = makeFixture({ frames: [], hold: true })
  const controller = new AbortController()
  const iterator = f.client.run(normalRequest, { signal: controller.signal })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, "thread")
  const pending = iterator.next()
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.equal(f.streams[0].cancelled, 1)
  assert.ok(f.calls.every((call) => call.signal.aborted))
})

test("an already aborted signal sends no requests", async () => {
  const f = makeFixture()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(collect(f.client.run(normalRequest, { signal: controller.signal })), { name: "AbortError" })
  assert.equal(f.calls.length, 0)
})

test("cancellation rejects even if injected fetch ignores signal", async () => {
  const f = makeFixture({ overrides: { Prewarm: () => new Promise(() => {}) } })
  const controller = new AbortController()
  const pending = collect(f.client.run(normalRequest, { signal: controller.signal }))
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  assert.deepEqual(f.calls.map((x) => x.method), ["Prewarm"])
})

test("tool call can be parked and resumed with ordered text and image results", async () => {
  const f = makeFixture({ hold: true, attachFrames: [[tool()], [text("after"), completed()]] })
  const iterator = f.client.run({ ...normalRequest, dynamicTools: [{ name: "weather", parameters: { type: "object" } }] })[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.type, "thread")
  const call = (await iterator.next()).value
  assert.deepEqual(call, { type: "tool_call", id: "call-1", callId: "call-1", name: "weather", arguments: '{"city":"北京"}', requestId: "request-1", threadId: "thread-1", turnId: "turn-1", namespace: "", index: 0 })
  await iterator.return()
  assert.equal(f.streams[0].cancelled, 1)
  const result = await collect(f.client.resume({ threadId: call.threadId, turnId: call.turnId, toolResults: [{
    requestId: call.requestId, content: [{ type: "text", text: "sunny" }, { type: "image", source: { type: "url", url: "https://example.test/a.png" } }, { type: "text", text: "last" }], success: false,
  }] }))
  assert.equal(result.find((event) => event.type === "text_delta").delta, "after")
  assert.equal(result.at(-1).type, "completed")
  assert.deepEqual(f.calls.map((entry) => entry.method), ["Prewarm", "Attach", "AddUserMessage", "Attach", "RespondServerRequest"])
  assert.deepEqual(f.calls.at(-1).request, { threadId: "thread-1", requestId: "request-1", result: { dynamicToolCallResponse: {
    contentItems: { values: [{ inputText: { text: "sunny" } }, { inputImage: { imageUrl: "https://example.test/a.png" } }, { inputText: { text: "last" } }] }, success: false,
  } } })
})

test("online tool results unblock an open Attach without reporting false completion", async () => {
  const calls = []
  let attachController
  const fetchImpl = async (_url, init) => {
    const rpc = JSON.parse(init.body)
    const method = rpc.method.slice(RPC.length)
    calls.push({ method, request: rpc.request })
    if (method === "Prewarm") return Response.json({ thread: { id: "thread-1" } })
    if (method === "AddUserMessage") return Response.json({ turn: { id: "turn-1" } })
    if (method === "Attach") return new Response(new ReadableStream({ start(controller) { attachController = controller; controller.enqueue(new TextEncoder().encode(encode(tool()))) } }), { headers: { "content-type": "application/x-ndjson" } })
    if (method === "RespondServerRequest") {
      attachController.enqueue(new TextEncoder().encode(encode(text("result")) + encode(completed())))
      attachController.close()
      return Response.json({})
    }
    throw new Error("unexpected method")
  }
  const client = createDotClient({ credential: credentials, fetchImpl })
  const events = []
  for await (const event of client.run(normalRequest)) {
    events.push(event)
    if (event.type === "tool_call") await client.respondTool({ threadId: event.threadId, requestId: event.requestId, content: "done" })
  }
  assert.deepEqual(events.map((event) => event.type), ["thread", "tool_call", "text_delta", "completed"])
  assert.deepEqual(calls.map((entry) => entry.method), ["Prewarm", "Attach", "AddUserMessage", "RespondServerRequest"])
  assert.deepEqual(calls.at(-1).request.result.dynamicToolCallResponse.contentItems, { values: [{ inputText: { text: "done" } }] })
})

test("continuation resumes thread, attaches, then sends a message", async () => {
  const f = makeFixture()
  const events = await collect(f.client.continue({ ...normalRequest, threadId: "thread-1", developerInstructions: "updated" }))
  assert.deepEqual(f.calls.map((call) => call.method), ["Resume", "Attach", "AddUserMessage"])
  assert.deepEqual(f.calls[0].request, { threadId: "thread-1", wait: true, sharedAccess: false })
  assert.equal(f.calls[2].request.developerInstructions, "updated")
  assert.equal(events.at(-1).type, "completed")
})

test("unsupported requests and collisions fail before network", async () => {
  const f = makeFixture()
  await assert.rejects(collect(f.client.run({ ...normalRequest, tool_choice: "auto" })), /Unsupported request field/)
  await assert.rejects(collect(f.client.run({ ...normalRequest, dynamicTools: [{ name: "exec_command" }] })), /conflicts with a cloud built-in/)
  await assert.rejects(collect(f.client.continue({ ...normalRequest, threadId: "thread-1", dynamicTools: [] })), /cannot change dynamicTools/)
  await assert.rejects(collect(f.client.resume({ threadId: "thread-1", turnId: "turn-1", toolResults: [{ requestId: "r", content: [{ type: "future" }] }] })), /Unsupported tool content part/)
  assert.equal(f.calls.length, 0)
})

test("unsupported server requests and ambiguous turn events fail explicitly", async () => {
  const unsupported = makeFixture({ frames: [{ result: { serverRequest: { approval: { id: { string: "r" }, params: {} } } } }] })
  await assert.rejects(collect(unsupported.client.run(normalRequest)), /Unsupported Dot server request/)
  const noTurn = makeFixture({ frames: [notification("itemAgentMessageDelta", { itemId: "x", delta: "ambiguous" })] })
  await assert.rejects(collect(noTurn.client.run(normalRequest)), /missing turnId/)
})

const retryable = (message = "Reconnecting... 1/5") => notification("error", { threadId: "thread-1", turnId: "turn-1", willRetry: true, error: { message } })

test("a retryable turn error before output reattaches the same turn", async () => {
  const f = makeFixture({ attachFrames: [[retryable()], [text("ok"), completed()]] })
  const events = await collect(f.client.run(normalRequest))
  assert.equal(f.calls.filter((call) => call.method === "Attach").length, 2)
  assert.equal(f.calls.filter((call) => call.method === "AddUserMessage").length, 1)
  assert.equal(events.filter((event) => event.type === "text_delta").map((event) => event.delta).join(""), "ok")
  assert.equal(events.at(-1).type, "completed")
})

test("a retryable turn error after output fails rather than replaying ambiguous deltas", async () => {
  const f = makeFixture({ attachFrames: [[text("ok"), retryable()], [text("ok"), completed()]] })
  const seen = []
  await assert.rejects(async () => { for await (const event of f.client.run(normalRequest)) seen.push(event) }, /replay is ambiguous/)
  assert.equal(f.calls.filter((call) => call.method === "Attach").length, 1)
  assert.equal(seen.filter((event) => event.type === "text_delta").map((event) => event.delta).join(""), "ok")
})

test("an empty EOF reconnects once before output, without resubmitting the turn", async () => {
  const started = notification("turnStarted", { threadId: "thread-1", turn: { id: "turn-1" } })
  const f = makeFixture({ attachFrames: [[started], [text("ok"), completed()]] })
  const events = await collect(f.client.run(normalRequest))
  assert.equal(events.at(-1).type, "completed")
  assert.equal(f.calls.filter((call) => call.method === "Attach").length, 2)
  assert.equal(f.calls.filter((call) => call.method === "AddUserMessage").length, 1)
  const empty = makeFixture({ attachFrames: [[], []] })
  await assert.rejects(collect(empty.client.run(normalRequest)), /before turn completion/)
  assert.equal(empty.calls.filter((call) => call.method === "Attach").length, 2)
})

test("a non-retryable turn error is terminal", async () => {
  const fatal = notification("error", { threadId: "thread-1", turnId: "turn-1", willRetry: false, error: { message: "bad model" } })
  const f = makeFixture({ frames: [fatal] })
  await assert.rejects(collect(f.client.run(normalRequest)), /bad model/)
  assert.equal(f.calls.filter((call) => call.method === "Attach").length, 1)
})

test("reattach gives up after the retry limit", async () => {
  const f = makeFixture({ attachFrames: Array.from({ length: 6 }, () => [retryable()]) })
  await assert.rejects(collect(f.client.run(normalRequest)), /reconnect limit reached/)
  assert.equal(f.calls.filter((call) => call.method === "Attach").length, 6)
})

