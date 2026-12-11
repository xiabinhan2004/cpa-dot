import test from "node:test"
import assert from "node:assert/strict"
import { adaptRequest } from "../worker/adapt.mjs"
import { parseRequest } from "../worker/request.mjs"

const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false }

test("common API output limits are accepted as advisory but validated", () => {
  const cases = [
    ["chat", { model: "m", messages: [{ role: "user", content: "hi" }], max_completion_tokens: 128 }],
    ["responses", { model: "m", input: "hi", max_output_tokens: 128 }],
    ["anthropic", { model: "m", messages: [{ role: "user", content: "hi" }], max_tokens: 128 }],
  ]
  for (const [protocol, body] of cases) {
    assert.deepEqual(adaptRequest(parseRequest(protocol, body)).run.inputItems, [{ text: { text: "hi" } }])
    const key = Object.keys(body).find((name) => name.startsWith("max_"))
    assert.throws(() => adaptRequest(parseRequest(protocol, { ...body, [key]: -1 })), /positive integer/)
  }
})

test("chat accepts rc.3 default stream options and refuses unsupported persistence", () => {
  const body = { model: "dot/gpt-6.2-astra", stream: true, messages: [{ role: "user", content: "hi" }],
    stream_options: { include_usage: true }, store: false, max_completion_tokens: 8192, reasoning_effort: "high" }
  assert.deepEqual(adaptRequest(parseRequest("chat", body)).run.inputItems, [{ text: { text: "hi" } }])
  assert.equal(adaptRequest(parseRequest("chat", body)).includeUsage, true)
  assert.equal(adaptRequest(parseRequest("chat", { ...body, stream_options: { include_usage: false } })).includeUsage, false)
  assert.equal(adaptRequest(parseRequest("chat", { ...body, stream_options: {} })).includeUsage, false)
  for (const [extra, error] of [
    [{ store: true }, /request\.store/],
    [{ store: "false" }, /request\.store/],
    [{ stream_options: { include_usage: "yes" } }, /include_usage/],
    [{ stream_options: { include_usage: true, include_obfuscation: true } }, /include_obfuscation/],
    [{ stream: false }, /request\.stream_options/],
  ]) assert.throws(() => adaptRequest(parseRequest("chat", { ...body, ...extra })), error)
})

test("three API formats map structured output and automatic reasoning", () => {
  const cases = [
    ["chat", { model: "m", messages: [{ role: "user", content: "hi" }], response_format: { type: "json_schema", json_schema: { name: "answer", strict: true, schema } } }],
    ["responses", { model: "m", input: "hi", reasoning: { effort: "high", summary: "auto" }, text: { format: { type: "json_schema", name: "answer", strict: true, schema } } }],
    ["anthropic", { model: "m", max_tokens: 20, messages: [{ role: "user", content: "hi" }], output_config: { effort: "high", format: { type: "json_schema", schema } } }],
  ]
  for (const [protocol, body] of cases) assert.deepEqual(adaptRequest(parseRequest(protocol, body)).run.outputSchema, schema)
  assert.equal(adaptRequest(parseRequest("responses", { model: "m", input: "hi", text: { format: { type: "text" } } })).run.outputSchema, undefined)
  assert.match(adaptRequest(parseRequest("chat", { model: "m", messages: [{ role: "user", content: "hi" }], response_format: { type: "json_object" } })).run.developerInstructions, /JSON object/)
})

const toolCall = (id) => ({ role: "assistant", content: null, reasoning_content: "private reasoning",
  tool_calls: [{ id, type: "function", function: { name: "lookup", arguments: "{}" } }] })
const toolResult = (id, value) => ({ role: "tool", tool_call_id: id, content: value })

test("chat replays completed tool rounds and resumes only the trailing call", () => {
  const messages = [
    { role: "user", content: "first" }, toolCall("call-1"), toolResult("call-1", "one"),
    { role: "assistant", content: "done", reasoning_content: "private reasoning" },
    { role: "user", content: "again" }, toolCall("call-2"), toolResult("call-2", "two"),
  ]
  const resumed = adaptRequest(parseRequest("chat", { model: "m", messages }))
  assert.deepEqual(resumed.toolResults.map((item) => item.tool_call_id), ["call-2"])
  assert.deepEqual(resumed.run.inputItems, [])
  const fresh = adaptRequest(parseRequest("chat", { model: "m", messages: [...messages, { role: "assistant", content: "complete" }, { role: "user", content: "next" }] }))
  assert.deepEqual(fresh.toolResults, [])
  const transcript = fresh.run.inputItems[0].text.text
  for (const text of ["first", "call-1", "one", "again", "call-2", "two", "complete", "next"]) assert.ok(transcript.includes(text))
  assert.ok(!transcript.includes("private reasoning"))
})

test("chat resumes a trailing rc.3 image tool result without losing the image", () => {
  const attached = { role: "user", content: [
    { type: "text", text: "Attached image(s) from tool result:" },
    { type: "image_url", image_url: { url: "data:image/png;base64,aA==" } },
  ] }
  const messages = [{ role: "user", content: "take a screenshot" }, toolCall("call-1"), toolResult("call-1", "(see attached image)"), attached]
  const adapted = adaptRequest(parseRequest("chat", { model: "m", messages }))
  assert.deepEqual(adapted.toolResults, [{ tool_call_id: "call-1", is_error: false, content: [
    { type: "text", text: "(see attached image)" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "aA==" } },
  ] }])
  assert.deepEqual(adapted.run.inputItems, [])

  const multiple = { ...attached, content: [...attached.content, { type: "image_url", image_url: { url: "data:image/png;base64,Yg==" } }] }
  const withMultiple = adaptRequest(parseRequest("chat", { model: "m", messages: [...messages.slice(0, -1), multiple] }))
  assert.deepEqual(withMultiple.toolResults[0].content.slice(1).map((part) => part.source.data), ["aA==", "Yg=="])
  const followed = adaptRequest(parseRequest("chat", { model: "m", messages: [...messages, { role: "assistant", content: "seen" }, { role: "user", content: "next" }] }))
  assert.equal(followed.toolResults.length, 0)
  assert.ok(followed.run.inputItems.some((item) => item.image?.image?.url === "data:image/png;base64,aA=="))
  const textAndImage = adaptRequest(parseRequest("chat", { model: "m", messages: [messages[0], messages[1], toolResult("call-1", "captured screen"), attached] }))
  assert.equal(textAndImage.toolResults[0].content[0].text, "captured screen")
  assert.equal(textAndImage.toolResults[0].content[1].source.data, "aA==")
  const ordinary = adaptRequest(parseRequest("chat", { model: "m", messages: [messages[0], messages[1], toolResult("call-1", "normal tool output"), { ...attached, content: [{ type: "text", text: "describe this image" }, attached.content[1]] }] }))
  assert.equal(ordinary.toolResults.length, 0)
  assert.ok(ordinary.run.inputItems.some((item) => item.image?.image?.url === "data:image/png;base64,aA=="))
})

test("folded image history retains image and surrounding turn order", () => {
  const image = (data) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } })
  const messages = [
    { role: "user", content: [{ type: "text", text: "first picture" }, image("YQ==")] },
    { role: "assistant", content: "first answer" },
    { role: "user", content: [{ type: "text", text: "second picture" }, image("Yg==")] },
    { role: "assistant", content: "second answer" },
    { role: "user", content: "which was first?" },
  ]
  const items = adaptRequest(parseRequest("chat", { model: "m", messages })).run.inputItems
  assert.match(items[0].text.text, /first picture/)
  assert.equal(items[1].image.image.url, "data:image/png;base64,YQ==")
  assert.match(items[2].text.text, /first answer.*second picture/s)
  assert.equal(items[3].image.image.url, "data:image/png;base64,Yg==")
  assert.match(items[4].text.text, /second answer.*which was first/s)
})

test("history budget accounts for earlier images and preserves the latest image", () => {
  const messages = []
  for (let i = 0; i < 30; i++) {
    messages.push({ role: "user", content: [
      { type: "text", text: `image ${i}` },
      { type: "image_url", image_url: { url: `https://example.test/image-${i}.png` } },
    ] })
    messages.push({ role: "assistant", content: `answer ${i}` })
  }
  messages.push({ role: "user", content: "summarize" })
  const items = adaptRequest(parseRequest("chat", { model: "m", model_context_window: 32000, messages })).run.inputItems
  const urls = items.filter((item) => item.image).map((item) => item.image.image.url)
  assert.ok(urls.length > 0 && urls.length < 30)
  assert.equal(urls.at(-1), "https://example.test/image-29.png")
  assert.ok(items.some((item) => item.text?.text.includes("Earlier conversation history omitted")))
})

test("user content preserves the order of alternating text and images", () => {
  const messages = [{ role: "user", content: [
    { type: "text", text: "before A" },
    { type: "image_url", image_url: { url: "data:image/png;base64,YQ==" } },
    { type: "text", text: "between" },
    { type: "image_url", image_url: { url: "data:image/png;base64,Yg==" } },
    { type: "text", text: "after B" },
  ] }]
  const items = adaptRequest(parseRequest("chat", { model: "m", messages })).run.inputItems
  assert.deepEqual(items, [
    { text: { text: "before A" } }, { image: { image: { url: "data:image/png;base64,YQ==" } } },
    { text: { text: "between" } }, { image: { image: { url: "data:image/png;base64,Yg==" } } },
    { text: { text: "after B" } },
  ])
})

test("historical tool results preserve alternating text and images", () => {
  const image = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })
  const messages = [
    { role: "user", content: "inspect" },
    { role: "assistant", content: [{ type: "tool_use", id: "call-1", name: "lookup", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: [
      { type: "text", text: "before A" }, image("YQ=="), { type: "text", text: "between" }, image("Yg=="), { type: "text", text: "after B" },
    ] }] },
    { role: "assistant", content: "done" }, { role: "user", content: "continue" },
  ]
  const items = adaptRequest(parseRequest("anthropic", { model: "m", messages })).run.inputItems
  assert.match(items[0].text.text, /before A/)
  assert.equal(items[1].image.image.url, "data:image/png;base64,YQ==")
  assert.match(items[2].text.text, /between/)
  assert.equal(items[3].image.image.url, "data:image/png;base64,Yg==")
  assert.match(items[4].text.text, /after B/)
})

test("responses archives adjacent function calls after matching every result", () => {
  const call = (id) => ({ type: "function_call", call_id: id, name: "lookup", arguments: JSON.stringify({ query: id }) })
  const result = (id) => ({ type: "function_call_output", call_id: id, output: `result-${id}` })
  const input = [{ role: "user", content: "start" }, call("a"), call("b"), result("b"), result("a"), { role: "user", content: "next" }]
  const adapted = adaptRequest(parseRequest("responses", { model: "m", input }))
  assert.equal(adapted.toolResults.length, 0)
  const transcript = adapted.run.inputItems[0].text.text
  for (const value of [
    '[Tool Call lookup a]: {"query":"a"}', '[Tool Call lookup b]: {"query":"b"}',
    '[Tool Result b]:', 'result-b', '[Tool Result a]:', 'result-a', 'next',
  ]) assert.ok(transcript.includes(value))
  assert.ok(transcript.indexOf('[Tool Result b]:') < transcript.indexOf('[Tool Result a]:'))
  for (const invalid of [
    [input[0], call("a"), call("b"), result("a"), input.at(-1)],
    [input[0], call("a"), call("b"), result("a"), result("a")],
    [input[0], call("a"), result("missing"), input.at(-1)],
  ]) assert.throws(() => adaptRequest(parseRequest("responses", { model: "m", input: invalid })))
})

test("chat rejects invalid or unmatched tool history without echoing reasoning", () => {
  const call = toolCall("call-1")
  const user = { role: "user", content: "hi" }
  const badBodies = [
    [user, call, toolResult("wrong", "x")],
    [user, call, { role: "user", content: "missing result" }],
    [user, call, toolResult("call-1", "x"), toolResult("call-1", "duplicate")],
    [user, { ...call, reasoning_content: { token: "secret" } }, toolResult("call-1", "x")],
  ]
  for (const messages of badBodies) assert.throws(() => adaptRequest(parseRequest("chat", { model: "m", messages })))
})

test("chat ignores validated replay reasoning fields without leaking them into a new run", () => {
  for (const [key, value] of [
    ["reasoning_content", "private content"], ["reasoning", "private reasoning"], ["reasoning_text", "private text"],
    ["reasoning_details", [{ type: "reasoning.summary", summary: "private summary" }]],
    ["reasoning_details", [{ type: "reasoning.text", text: "private text", signature: "signature" }]],
    ["reasoning_details", [{ type: "reasoning.encrypted", data: "encrypted", id: "enc-id", format: "fixture", index: 0 }]],
  ]) {
    const messages = [{ role: "user", content: "first" }, { role: "assistant", content: "answer", [key]: value }, { role: "user", content: "next" }]
    const result = adaptRequest(parseRequest("chat", { model: "m", messages }))
    assert.doesNotMatch(JSON.stringify(result.run), /private|encrypted|signature/)
  }
  for (const [key, value] of [["reasoning", {}], ["reasoning_text", 7], ["reasoning_details", [{ type: "unknown" }]]]) {
    assert.throws(() => adaptRequest(parseRequest("chat", { model: "m", messages: [{ role: "assistant", content: "x", [key]: value }] })))
  }
})

test("unmapped fields and unsupported reasoning summaries remain explicit", () => {
  assert.throws(() => adaptRequest(parseRequest("responses", { model: "m", input: "hi", text: { format: { type: "text" }, verbosity: "high" } })), /request\.extra\.text/)
  assert.throws(() => adaptRequest(parseRequest("responses", { model: "m", input: "hi", reasoning: { summary: "detailed" } })), /automatic summaries/)
  assert.throws(() => adaptRequest(parseRequest("chat", { model: "m", messages: [{ role: "user", content: "hi" }], temperature: 0.5 })), /temperature/)
})
