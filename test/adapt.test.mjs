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

test("unmapped fields and unsupported reasoning summaries remain explicit", () => {
  assert.throws(() => adaptRequest(parseRequest("responses", { model: "m", input: "hi", text: { format: { type: "text" }, verbosity: "high" } })), /request\.extra\.text/)
  assert.throws(() => adaptRequest(parseRequest("responses", { model: "m", input: "hi", reasoning: { summary: "detailed" } })), /automatic summaries/)
  assert.throws(() => adaptRequest(parseRequest("chat", { model: "m", messages: [{ role: "user", content: "hi" }], temperature: 0.5 })), /temperature/)
})
