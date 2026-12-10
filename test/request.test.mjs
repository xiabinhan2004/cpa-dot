import test from "node:test"
import assert from "node:assert/strict"
import { parseRequest } from "../worker/request.mjs"

const text = (value) => ({ type: "text", text: value })
const chat = (changes = {}) => ({ model: "dot/gpt-test", messages: [{ role: "user", content: "hello" }], ...changes })
const responses = (changes = {}) => ({ model: "dot/gpt-test", input: "hello", ...changes })
const anthropic = (changes = {}) => ({ model: "dot/gpt-test", messages: [{ role: "user", content: "hello" }], max_tokens: 128, ...changes })

for (const [protocol, make] of Object.entries({ chat, responses, anthropic })) {
  test(`${protocol} normalizes a basic request and preserves a detached snapshot`, () => {
    const body = make({ stream: true, metadata: { fixture: "value" } })
    const before = structuredClone(body)
    const result = parseRequest(protocol, body)
    assert.equal(result.protocol, protocol)
    assert.equal(result.model, "gpt-test")
    assert.equal(result.stream, true)
    assert.deepEqual(result.messages, [{ role: "user", content: [text("hello")] }])
    assert.deepEqual(result.tools, [])
    assert.equal(result.tool_choice, null)
    assert.equal(result.reasoning_effort, null)
    assert.equal(result.previous_response_id, null)
    assert.deepEqual(result.raw, before)
    assert.deepEqual(result.extra.metadata, { fixture: "value" })
    body.metadata.fixture = "changed"
    assert.equal(result.raw.metadata.fixture, "value")
    assert.equal(result.extra.metadata.fixture, "value")
    assert.deepEqual(parseRequest(protocol, make()).stream, false)
  })
}

test("chat preserves ordered roles, function calls, results, configuration, and nested extras", () => {
  const body = chat({
    stream: false,
    messages: [
      { role: "system", content: "rules", name: "policy" },
      { role: "developer", content: [{ type: "text", text: "instructions", cache: 2 }] },
      { role: "user", content: "question" },
      { role: "assistant", content: null, tool_calls: [
        { id: "call-1", type: "function", function: { name: "lookup", arguments: '{"x":1}', vendor: "f" }, vendor: "call" },
        { id: "call-2", type: "function", function: { name: "fetch", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call-1", content: "result", name: "lookup" },
      { role: "tool", tool_call_id: "call-2", content: [{ type: "text", text: "other" }] },
      { role: "assistant", content: "answer" },
    ],
    tools: [{ type: "function", function: { name: "lookup", description: "Find", parameters: { type: "object" }, strict: true, vendor: 1 } }],
    tool_choice: { type: "function", function: { name: "lookup", vendor: 2 } },
    reasoning_effort: "high",
    temperature: 0.2,
  })
  const result = parseRequest("chat", body)
  assert.deepEqual(result.messages, [
    { role: "system", name: "policy", content: [text("rules")] },
    { role: "developer", content: [{ ...text("instructions"), extra: { cache: 2 } }] },
    { role: "user", content: [text("question")] },
    { role: "assistant", content: [
      { type: "tool_call", id: "call-1", name: "lookup", arguments: '{"x":1}', extra: { vendor: "call", function: { vendor: "f" } } },
      { type: "tool_call", id: "call-2", name: "fetch", arguments: "{}" },
    ] },
    { role: "tool", name: "lookup", content: [{ type: "tool_result", tool_call_id: "call-1", content: [text("result")] }] },
    { role: "tool", content: [{ type: "tool_result", tool_call_id: "call-2", content: [text("other")] }] },
    { role: "assistant", content: [text("answer")] },
  ])
  assert.deepEqual(result.tools, [{ type: "function", name: "lookup", description: "Find", parameters: { type: "object" }, strict: true, extra: { function: { vendor: 1 } } }])
  assert.deepEqual(result.tool_choice, { type: "function", name: "lookup", extra: { function: { vendor: 2 } } })
  assert.equal(result.reasoning_effort, "high")
  assert.deepEqual(result.extra, { temperature: 0.2 })
})

test("Responses preserves instructions, item IDs, call IDs, and result order", () => {
  const result = parseRequest("responses", responses({
    instructions: "be concise",
    input: [
      { role: "system", content: "rules" },
      { type: "message", id: "msg-1", role: "user", content: [{ type: "input_text", text: "query" }], status: "completed" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "checking", annotations: [{ type: "citation" }] }] },
      { type: "function_call", id: "fc-1", call_id: "call-1", name: "lookup", arguments: '{"q":"x"}', status: "completed" },
      { type: "function_call_output", id: "out-1", call_id: "call-1", output: "found", status: "completed" },
    ],
    tools: [{ type: "function", name: "lookup", description: "Find", parameters: { type: "object" }, strict: false }],
    tool_choice: { type: "function", name: "lookup" },
    reasoning: { effort: "medium", summary: "auto" },
    previous_response_id: "resp-1",
    text: { format: { type: "text" } },
  }))
  assert.deepEqual(result.messages, [
    { role: "developer", content: [text("be concise")] },
    { role: "system", content: [text("rules")] },
    { role: "user", id: "msg-1", content: [text("query")], extra: { status: "completed" } },
    { role: "assistant", content: [{ ...text("checking"), extra: { annotations: [{ type: "citation" }] } }] },
    { role: "assistant", content: [{ type: "tool_call", item_id: "fc-1", id: "call-1", name: "lookup", arguments: '{"q":"x"}', extra: { status: "completed" } }] },
    { role: "tool", content: [{ type: "tool_result", item_id: "out-1", tool_call_id: "call-1", content: [text("found")], extra: { status: "completed" } }] },
  ])
  assert.deepEqual(result.tools, [{ type: "function", name: "lookup", description: "Find", parameters: { type: "object" }, strict: false }])
  assert.deepEqual(result.tool_choice, { type: "function", name: "lookup" })
  assert.equal(result.reasoning_effort, "medium")
  assert.equal(result.previous_response_id, "resp-1")
  assert.deepEqual(result.extra, { reasoning: { summary: "auto" }, text: { format: { type: "text" } } })
})

test("Anthropic preserves text around multiple tool uses and tool results", () => {
  const result = parseRequest("anthropic", anthropic({
    system: [{ type: "text", text: "be careful", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: "question" },
      { role: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: "u-1", name: "lookup", input: { n: 2 } }, { type: "tool_use", id: "u-2", name: "other", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "u-1", content: "missing", is_error: true }, { type: "text", text: "continue" }, { type: "tool_result", tool_use_id: "u-2", content: [{ type: "text", text: "found", citations: [] }] }] },
    ],
    tools: [{ name: "lookup", description: "Find", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
    tool_choice: { type: "tool", name: "lookup", disable_parallel_tool_use: true },
    output_config: { effort: "high", format: { type: "json_schema" } },
  }))
  assert.deepEqual(result.messages, [
    { role: "system", content: [{ ...text("be careful"), extra: { cache_control: { type: "ephemeral" } } }] },
    { role: "user", content: [text("question")] },
    { role: "assistant", content: [text("checking"), { type: "tool_call", id: "u-1", name: "lookup", arguments: '{"n":2}' }, { type: "tool_call", id: "u-2", name: "other", arguments: "{}" }] },
    { role: "user", content: [
      { type: "tool_result", tool_call_id: "u-1", content: [text("missing")], is_error: true },
      text("continue"),
      { type: "tool_result", tool_call_id: "u-2", content: [{ ...text("found"), extra: { citations: [] } }] },
    ] },
  ])
  assert.deepEqual(result.tools, [{ type: "function", name: "lookup", description: "Find", parameters: { type: "object" }, extra: { cache_control: { type: "ephemeral" } } }])
  assert.deepEqual(result.tool_choice, { type: "function", name: "lookup", extra: { disable_parallel_tool_use: true } })
  assert.equal(result.reasoning_effort, "high")
  assert.deepEqual(result.extra, { max_tokens: 128, output_config: { format: { type: "json_schema" } } })
})

test("images support HTTP(S), data URLs, and Anthropic base64 with ordered text", () => {
  const png = "aGVsbG8="
  const expectedUrl = { type: "image", source: { type: "url", url: "https://example.test/image.png" }, detail: "high" }
  const expectedData = { type: "image", source: { type: "base64", media_type: "image/png", data: png } }
  const chatResult = parseRequest("chat", chat({ messages: [{ role: "user", content: [
    { type: "text", text: "before" },
    { type: "image_url", image_url: { url: "https://example.test/image.png", detail: "high" } },
    { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
    { type: "text", text: "after" },
  ] }] }))
  assert.deepEqual(chatResult.messages[0].content, [text("before"), expectedUrl, expectedData, text("after")])
  const responseResult = parseRequest("responses", responses({ input: [{ role: "user", content: [
    { type: "input_image", image_url: "https://example.test/image.png", detail: "high" },
    { type: "input_image", image_url: `data:image/png;base64,${png}` },
  ] }] }))
  assert.deepEqual(responseResult.messages[0].content, [expectedUrl, expectedData])
  const anthropicResult = parseRequest("anthropic", anthropic({ messages: [{ role: "user", content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
    { type: "image", source: { type: "url", url: "https://example.test/image.png" } },
  ] }] }))
  assert.deepEqual(anthropicResult.messages[0].content, [expectedData, { type: "image", source: { type: "url", url: "https://example.test/image.png" } }])
})

test("tool result images are preserved where the source format supports them", () => {
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "aA==" } }
  const a = parseRequest("anthropic", anthropic({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aA==" } }] }] }] }))
  assert.deepEqual(a.messages[0].content[0].content, [img])
  const r = parseRequest("responses", responses({ input: [{ type: "function_call_output", call_id: "x", output: [{ type: "input_image", image_url: "data:image/png;base64,aA==" }] }] }))
  assert.deepEqual(r.messages[0].content[0].content, [img])
})

for (const [protocol, make] of Object.entries({ chat, responses, anthropic })) {
  test(`${protocol} retains message and tool fields not interpreted by the parser`, () => {
    const message = protocol === "responses" ? { role: "user", content: "hello", vendor_field: { x: 1 } } : { role: "user", content: "hello", vendor_field: { x: 1 } }
    const input = protocol === "responses" ? { input: [message] } : { messages: [message] }
    const result = parseRequest(protocol, make({ ...input, top_level_option: [1, 2] }))
    assert.deepEqual(result.messages[0].extra, { vendor_field: { x: 1 } })
    assert.deepEqual(result.extra.top_level_option, [1, 2])
  })
}

test("tool choice modes map consistently", () => {
  for (const value of ["auto", "none", "required"]) {
    assert.deepEqual(parseRequest("chat", chat({ tool_choice: value })).tool_choice, { type: value })
    assert.deepEqual(parseRequest("responses", responses({ tool_choice: value })).tool_choice, { type: value })
  }
  for (const [input, output] of [["auto", "auto"], ["any", "required"], ["none", "none"]]) {
    assert.deepEqual(parseRequest("anthropic", anthropic({ tool_choice: { type: input } })).tool_choice, { type: output })
  }
})

test("tool-only Responses requests preserve call IDs without requiring history", () => {
  const result = parseRequest("responses", responses({ input: [{ type: "function_call_output", call_id: "original-call", output: "ok" }], previous_response_id: "response" }))
  assert.deepEqual(result.messages, [{ role: "tool", content: [{ type: "tool_result", tool_call_id: "original-call", content: [text("ok")] }] }])
  assert.equal(result.previous_response_id, "response")
})

test("rejects invalid basic input with paths", () => {
  const cyclic = chat(); cyclic.self = cyclic
  const cases = [
    ["other", chat(), /protocol/],
    ["chat", null, /request.*object/],
    ["chat", [], /request.*object/],
    ["chat", chat({ model: "dot/" }), /request\.model/],
    ["chat", chat({ model: 4 }), /request\.model/],
    ["chat", chat({ stream: "true" }), /request\.stream/],
    ["chat", chat({ messages: "hello" }), /request\.messages/],
    ["responses", responses({ input: null }), /request\.input/],
    ["anthropic", anthropic({ messages: [{ role: "system", content: "x" }] }), /role/],
    ["chat", chat({ messages: [{ role: "assistant", content: null }] }), /content/],
    ["chat", cyclic, /cyclic/],
    ["chat", chat({ vendor: undefined }), /JSON/],
    ["chat", chat({ vendor: NaN }), /JSON/],
    ["chat", chat({ vendor: new Date() }), /JSON/],
  ]
  for (const [protocol, body, expected] of cases) assert.throws(() => parseRequest(protocol, body), expected)
})

test("rejects malformed tools, choices, calls, and results", () => {
  const cases = [
    ["chat", chat({ tools: [{ type: "retrieval" }] }), /tools\[0\]\.type/],
    ["responses", responses({ tools: [{ type: "web_search" }] }), /unsupported tool/],
    ["anthropic", anthropic({ tools: [{ name: "x" }] }), /input_schema/],
    ["chat", chat({ tool_choice: { type: "function", function: { name: "" } } }), /tool_choice/],
    ["responses", responses({ tool_choice: { type: "allowed_tools", tools: [] } }), /tool_choice/],
    ["chat", chat({ messages: [{ role: "assistant", content: null, tool_calls: [{ id: "x", type: "custom" }] }] }), /tool_calls\[0\]\.type/],
    ["chat", chat({ messages: [{ role: "tool", content: "ok" }] }), /tool_call_id/],
    ["responses", responses({ input: [{ type: "function_call", id: "id", name: "fn", arguments: "{}" }] }), /call_id/],
    ["anthropic", anthropic({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "x", name: "fn", input: "{}" }] }] }), /input/],
    ["anthropic", anthropic({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "bad", is_error: "yes" }] }] }), /is_error/],
  ]
  for (const [protocol, body, expected] of cases) assert.throws(() => parseRequest(protocol, body), expected)
})

test("unsupported multimodal content and variants fail rather than disappear", () => {
  const cases = [
    ["chat", chat({ modalities: ["text", "audio"] }), /modalities.*unsupported/],
    ["chat", chat({ messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "aA==", format: "wav" } }] }] }), /content\[0\].*unsupported/],
    ["chat", chat({ messages: [{ role: "user", content: [{ type: "file", file: {} }] }] }), /unsupported/],
    ["responses", responses({ input: [{ role: "user", content: [{ type: "input_file", file_id: "f" }] }] }), /unsupported/],
    ["responses", responses({ input: [{ type: "computer_call", call_id: "c" }] }), /unsupported/],
    ["responses", responses({ input: [{ role: "user", content: [{ type: "input_image", file_id: "f" }] }] }), /file_id.*unsupported/],
    ["anthropic", anthropic({ messages: [{ role: "user", content: [{ type: "document", source: {} }] }] }), /unsupported/],
    ["anthropic", anthropic({ messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "...", signature: "sig" }] }] }), /unsupported/],
    ["chat", chat({ messages: [{ role: "assistant", content: "x", audio: { id: "audio" } }] }), /audio.*unsupported/],
    ["chat", chat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "file:///secret" } }] }] }), /HTTP\(S\)/],
    ["chat", chat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,aA==" } }] }] }), /unsupported image/],
    ["anthropic", anthropic({ messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "!" } }] }] }), /base64/],
    ["anthropic", anthropic({ messages: [{ role: "user", content: [{ type: "image", source: { type: "file", file_id: "id" } }] }] }), /unsupported image source/],
  ]
  for (const [protocol, body, expected] of cases) assert.throws(() => parseRequest(protocol, body), expected)
})
