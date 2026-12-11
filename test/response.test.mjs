import test from "node:test"
import assert from "node:assert/strict"
import { encodeResponse, createStreamEncoder } from "../worker/response.mjs"

const protocols = ["chat", "responses", "anthropic"]
const usage = {
  inputTokens: 13, cachedInputTokens: 4, cacheWriteInputTokens: 3,
  outputTokens: 7, reasoningOutputTokens: 2, totalTokens: 20,
}
const toolCalls = [
  { id: "call-a", name: "lookup", arguments: '{"q":"天气"}' },
  { id: "call-b", name: "write", arguments: '{"line":2}' },
]
const result = { id: "resp-test", model: "model-test", text: "你好!", reasoning: "think", toolCalls, usage }

function sse(frame) {
  const match = /^event: ([^\n]+)\ndata: ([^\n]+)\n\n$/.exec(frame)
  assert.ok(match, `Expected one complete SSE frame, got ${JSON.stringify(frame)}`)
  const payload = JSON.parse(match[2])
  assert.equal(payload.type, match[1])
  return payload
}

function runStream(protocol, events) {
  const encoder = createStreamEncoder(protocol, { id: result.id, model: result.model, includeUsage: true })
  const frames = [...encoder.start()]
  for (const event of events) frames.push(...encoder.event(event))
  frames.push(...encoder.end())
  return frames.map(protocol === "chat" ? JSON.parse : sse)
}

for (const protocol of protocols) {
  test(`${protocol} non-streaming preserves text, reasoning, tools and measured usage`, () => {
    const body = JSON.parse(encodeResponse(protocol, result))
    assert.equal(body.id, result.id)
    assert.equal(body.model, result.model)
    if (protocol === "chat") {
      assert.equal(body.object, "chat.completion")
      assert.equal(body.choices[0].message.content, result.text)
      assert.equal(body.choices[0].message.reasoning_content, result.reasoning)
      assert.equal(body.choices[0].finish_reason, "tool_calls")
      assert.deepEqual(body.choices[0].message.tool_calls.map(({ id, function: fn }) => ({ id, name: fn.name, arguments: fn.arguments })), toolCalls)
      assert.deepEqual(body.usage, { prompt_tokens: 13, completion_tokens: 7, total_tokens: 20, prompt_tokens_details: { cached_tokens: 4 }, completion_tokens_details: { reasoning_tokens: 2 } })
    } else if (protocol === "responses") {
      assert.equal(body.object, "response")
      assert.equal(body.status, "completed")
      assert.deepEqual(body.output.map((item) => item.type), ["reasoning", "message", "function_call", "function_call"])
      assert.equal(body.output[0].summary[0].text, result.reasoning)
      assert.equal(body.output[1].content[0].text, result.text)
      assert.deepEqual(body.output.slice(2).map(({ call_id, name, arguments: args }) => ({ id: call_id, name, arguments: args })), toolCalls)
      assert.deepEqual(body.usage, { input_tokens: 13, output_tokens: 7, total_tokens: 20, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } })
    } else {
      assert.equal(body.type, "message")
      assert.deepEqual(body.content.map((item) => item.type), ["thinking", "text", "tool_use", "tool_use"])
      assert.equal(body.content[0].thinking, result.reasoning)
      assert.equal(body.content[1].text, result.text)
      assert.deepEqual(body.content.slice(2).map(({ id, name, input }) => ({ id, name, input })), toolCalls.map((call) => ({ id: call.id, name: call.name, input: JSON.parse(call.arguments) })))
      assert.equal(body.stop_reason, "tool_use")
      assert.deepEqual(body.usage, { input_tokens: 13, output_tokens: 7, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 })
    }
  })

  test(`${protocol} non-streaming preserves upstream errors and missing usage`, () => {
    const body = JSON.parse(encodeResponse(protocol, { error: { message: "upstream failure", code: "bad_gateway", type: "api_error" } }))
    assert.equal(body.error.message, "upstream failure")
    assert.equal(body.error.type, "api_error")
    if (protocol !== "anthropic") assert.equal(body.error.code, "bad_gateway")
    const success = JSON.parse(encodeResponse(protocol, { id: "r", model: "m", text: "hello", usage: null }))
    assert.equal(success.usage, undefined)
  })

  test(`${protocol} streaming accumulates text and tools; preserves measured usage`, () => {
    const events = [
      { type: "thread", threadId: "thread-1", turnId: "turn-1" },
      { type: "reasoning_delta", delta: "th", itemId: "reason" },
      { type: "reasoning_delta", delta: "ink", itemId: "reason" },
      { type: "text_delta", delta: "你", itemId: "msg" },
      { type: "text_delta", delta: "好!", itemId: "msg" },
      ...toolCalls.map((call, index) => ({ type: "tool_call", ...call, callId: call.id, index, requestId: "request", threadId: "thread-1" })),
      { type: "completed", usage },
    ]
    const frames = runStream(protocol, events)
    if (protocol === "chat") {
      assert.ok(frames.every((frame) => frame.object === "chat.completion.chunk"))
      assert.equal(frames[0].choices[0].delta.role, "assistant")
      assert.equal(frames.flatMap((frame) => frame.choices).map((choice) => choice.delta.content ?? "").join(""), result.text)
      assert.equal(frames.flatMap((frame) => frame.choices).map((choice) => choice.delta.reasoning_content ?? "").join(""), result.reasoning)
      const calls = frames.flatMap((frame) => frame.choices.flatMap((choice) => choice.delta.tool_calls ?? []))
      assert.deepEqual(calls.map(({ id, function: fn }) => ({ id, name: fn.name, arguments: fn.arguments })), toolCalls)
      assert.equal(frames.at(-2).choices[0].finish_reason, "tool_calls")
      assert.deepEqual(frames.at(-1).choices, [])
      assert.equal(frames.at(-1).usage.total_tokens, 20)
    } else if (protocol === "responses") {
      assert.equal(frames[0].type, "response.created")
      assert.equal(frames[1].type, "response.in_progress")
      assert.deepEqual(frames.map((frame) => frame.sequence_number), frames.map((_, index) => index))
      assert.equal(frames.filter((frame) => frame.type === "response.output_text.delta").map((frame) => frame.delta).join(""), result.text)
      assert.equal(frames.filter((frame) => frame.type === "response.reasoning_summary_text.delta").map((frame) => frame.delta).join(""), result.reasoning)
      assert.deepEqual(frames.filter((frame) => frame.type === "response.function_call_arguments.delta").map((frame) => frame.delta), toolCalls.map((call) => call.arguments))
      assert.deepEqual(frames.filter((frame) => frame.type === "response.output_item.added").map((frame) => frame.output_index), [0, 1, 2, 3])
      const response = frames.at(-1).response
      assert.equal(frames.at(-1).type, "response.completed")
      assert.equal(response.id, result.id)
      assert.deepEqual(response.output.map((item) => item.type), ["reasoning", "message", "function_call", "function_call"])
      assert.equal(response.output[1].content[0].text, result.text)
      assert.equal(response.usage.total_tokens, 20)
    } else {
      assert.equal(frames[0].type, "message_start")
      assert.deepEqual(frames[0].message.usage, {})
      assert.equal(frames.filter((frame) => frame.delta?.type === "text_delta").map((frame) => frame.delta.text).join(""), result.text)
      assert.equal(frames.filter((frame) => frame.delta?.type === "thinking_delta").map((frame) => frame.delta.thinking).join(""), result.reasoning)
      assert.deepEqual(frames.filter((frame) => frame.delta?.type === "input_json_delta").map((frame) => frame.delta.partial_json), toolCalls.map((call) => call.arguments))
      assert.deepEqual(frames.filter((frame) => frame.type === "content_block_start").map((frame) => frame.index), [0, 1, 2, 3])
      assert.equal(frames.at(-2).type, "message_delta")
      assert.equal(frames.at(-2).delta.stop_reason, "tool_use")
      assert.equal(frames.at(-2).usage.input_tokens, 13)
      assert.equal(frames.at(-2).usage.output_tokens, 7)
      assert.equal(frames.at(-1).type, "message_stop")
    }
  })

  test(`${protocol} stream has explicit errors and no success terminal afterward`, () => {
    const encoder = createStreamEncoder(protocol, { id: "r", model: "m" })
    encoder.start()
    encoder.event({ type: "text_delta", delta: "partial" })
    const frames = encoder.error(new Error("network down"))
    const parsed = frames.map(protocol === "chat" ? JSON.parse : sse)
    // A stream error frame must not echo an arbitrary upstream message; it carries a
    // fixed sentence plus the upstream status code when one is known.
    const message = parsed[0].error?.message ?? parsed[0].message
    assert.equal(message, "Upstream request failed")
    if (protocol === "responses") {
      assert.equal(parsed[0].type, "error")
      assert.equal(parsed[1].type, "response.failed")
      assert.equal(parsed[1].response.status, "failed")
    }
    if (protocol === "anthropic") assert.equal(parsed[0].type, "error")
    assert.throws(() => encoder.end(), /ended/)
    assert.throws(() => encoder.event({ type: "completed" }), /ended/)
  })

  test(`${protocol} stream error keeps the upstream status and never leaks text`, () => {
    const encoder = createStreamEncoder(protocol, { id: "r", model: "m" })
    encoder.start()
    const error = Object.assign(new Error("Authorization: Bearer secret-value"), { httpStatus: 429 })
    const parsed = encoder.error(error).map(protocol === "chat" ? JSON.parse : sse)
    const message = parsed[0].error?.message ?? parsed[0].message
    assert.equal(message, "Upstream request failed (HTTP 429)")
    assert.ok(!JSON.stringify(parsed).includes("secret-value"))
  })

  test(`${protocol} requires_action terminates only after a tool call`, () => {
    const encoder = createStreamEncoder(protocol, { id: "r", model: "m" })
    encoder.start()
    assert.throws(() => encoder.event({ type: "requires_action" }), /needs a tool call/)
    encoder.event({ type: "tool_call", ...toolCalls[0] })
    assert.deepEqual(encoder.event({ type: "requires_action", usage: null }), [])
    assert.throws(() => encoder.event({ type: "completed" }), /after completion/)
    const frames = encoder.end().map(protocol === "chat" ? JSON.parse : sse)
    if (protocol === "chat") assert.equal(frames.at(-1).choices[0].finish_reason, "tool_calls")
    else if (protocol === "anthropic") assert.equal(frames.at(-2).delta.stop_reason, "tool_use")
    else {
      assert.equal(frames.at(-1).type, "response.completed")
      assert.equal(frames.at(-1).response.output[0].call_id, toolCalls[0].id)
    }
  })

  test(`${protocol} success requires completed and missing usage stays unknown`, () => {
    const encoder = createStreamEncoder(protocol, { id: "r", model: "m" })
    encoder.start()
    assert.throws(() => encoder.end(), /not completed/)
    encoder.event({ type: "completed", usage: null })
    const frames = encoder.end().map(protocol === "chat" ? JSON.parse : sse)
    if (protocol === "chat") {
      assert.equal(frames.length, 1)
      assert.equal(frames[0].choices[0].finish_reason, "stop")
      assert.equal(frames[0].usage, undefined)
    } else if (protocol === "responses") {
      assert.equal(frames.at(-1).response.usage, undefined)
    } else {
      assert.equal(frames.at(-2).usage, undefined)
      assert.equal(frames.at(-2).delta.stop_reason, "end_turn")
    }
  })
}

test("chat emits a usage chunk only when requested and measured", () => {
  for (const includeUsage of [undefined, false, true]) {
    for (const measured of [null, usage]) {
      const encoder = createStreamEncoder("chat", { id: "r", model: "m", includeUsage })
      encoder.start()
      encoder.event({ type: "completed", usage: measured })
      const frames = encoder.end().map(JSON.parse)
      assert.equal(frames.some((frame) => frame.usage !== undefined), includeUsage === true && measured !== null)
    }
  }
})

test("interleaved content yields distinct Anthropic blocks and stable Responses items", () => {
  const events = [
    { type: "text_delta", delta: "a" },
    { type: "reasoning_delta", delta: "b" },
    { type: "text_delta", delta: "c" },
    { type: "tool_call", ...toolCalls[0] },
    { type: "reasoning_delta", delta: "d" },
    { type: "completed" },
  ]
  const anthropic = runStream("anthropic", events)
  assert.deepEqual(anthropic.filter((frame) => frame.type === "content_block_start").map((frame) => frame.content_block.type), ["text", "thinking", "text", "tool_use", "thinking"])
  assert.deepEqual(anthropic.filter((frame) => frame.type === "content_block_stop").map((frame) => frame.index), [0, 1, 2, 3, 4])
  const responses = runStream("responses", events)
  assert.deepEqual(responses.at(-1).response.output.map((item) => item.type), ["message", "reasoning", "function_call"])
  assert.equal(responses.at(-1).response.output[0].content[0].text, "ac")
  assert.equal(responses.at(-1).response.output[1].summary[0].text, "bd")
})

test("invalid state, unknown events and invalid tool arguments fail explicitly", () => {
  assert.throws(() => createStreamEncoder("unknown", { id: "r", model: "m" }), /Unsupported/)
  const encoder = createStreamEncoder("anthropic", { id: "r", model: "m" })
  assert.throws(() => encoder.event({ type: "thread" }), /not started/)
  encoder.start()
  assert.throws(() => encoder.start(), /already started/)
  assert.throws(() => encoder.event({ type: "unknown" }), /Unknown/)
  assert.throws(() => encoder.event({ type: "tool_call", id: "a", name: "x", arguments: "[1]" }), /JSON object/)
  assert.throws(() => encodeResponse("anthropic", { id: "r", model: "m", toolCalls: [{ id: "a", name: "x", arguments: "{" }] }), /valid JSON/)
  encoder.event({ type: "tool_call", ...toolCalls[0] })
  assert.throws(() => encoder.event({ type: "tool_call", ...toolCalls[0] }), /Duplicate/)
  encoder.event({ type: "completed" })
  assert.throws(() => encoder.event({ type: "text_delta", delta: "late" }), /after completion/)
  assert.throws(() => encoder.end({ text: "different" }), /differs/)
  encoder.end()
})

test("known partial token counts stay partial and supplied totals remain unchanged", () => {
  const chat = JSON.parse(encodeResponse("chat", { id: "r", model: "m", usage: { inputTokens: 3 } }))
  assert.deepEqual(chat.usage, { prompt_tokens: 3 })
  const responses = JSON.parse(encodeResponse("responses", { id: "r", model: "m", usage: { inputTokens: 3, outputTokens: 5 } }))
  assert.deepEqual(responses.usage, { input_tokens: 3, output_tokens: 5, total_tokens: 8 })
  assert.throws(() => encodeResponse("chat", { id: "r", model: "m", usage: { inputTokens: -1 } }), /Invalid usage/)
})

test("decimal-string usage counts are accepted without accepting unsafe values", () => {
  for (const protocol of protocols) {
    const measured = { inputTokens: "13", outputTokens: "7", totalTokens: "20" }
    const body = JSON.parse(encodeResponse(protocol, { id: "r", model: "m", usage: measured }))
    assert.equal(body.usage[protocol === "chat" ? "prompt_tokens" : "input_tokens"], 13)
    const frames = runStream(protocol, [{ type: "completed", usage: measured }])
    assert.ok(frames.length)
    for (const invalid of ["", "-1", "1.5", "1e2", " 1", "9007199254740992", true]) {
      assert.throws(() => encodeResponse(protocol, { id: "r", model: "m", usage: { inputTokens: invalid } }), /Invalid usage/)
    }
  }
})
