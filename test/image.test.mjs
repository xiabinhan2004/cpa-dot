import test from "node:test"
import assert from "node:assert/strict"
import { generateImage, parseImageRequest } from "../worker/image.mjs"

const credential = { accessToken: "fixture-token", accountId: "fixture-account" }
const chat = (content, extra = {}) => ({ model: "gpt-image-2", messages: [{ role: "user", content }], ...extra })

test("image requests preserve prompt and image inputs across protocols", () => {
  const data = "data:image/png;base64,aA=="
  const requests = [
    ["chat", chat([{ type: "text", text: "edit" }, { type: "image_url", image_url: { url: data } }])],
    ["responses", { input: [{ role: "user", content: [{ type: "input_text", text: "edit" }, { type: "input_image", image_url: data }] }] }],
    ["anthropic", { max_tokens: 100, messages: [{ role: "user", content: [{ type: "text", text: "edit" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aA==" } }] }] }],
  ]
  for (const [protocol, body] of requests) {
    assert.deepEqual(parseImageRequest(protocol, body), { prompt: "edit", inputImages: [data], n: 1, isEdit: true })
  }
})

test("image requests accept rc.3 stream options without accepting persistence", () => {
  const body = chat("draw", { stream: true, store: false, stream_options: { include_usage: true } })
  assert.equal(parseImageRequest("chat", body).prompt, "draw")
  for (const extra of [
    { store: true }, { store: "false" }, { stream: false },
    { stream_options: { include_usage: "yes" } }, { stream_options: { extra: true } },
  ]) assert.throws(() => parseImageRequest("chat", { ...body, ...extra }), { httpStatus: 400 })
})

test("image requests reject unsupported options and malformed data", () => {
  for (const body of [chat("x", { n: true }), chat("x", { style: "vivid" }), chat("x", { output_format: "gif" }), chat([{ type: "text", text: "x" }, { type: "image_url", image_url: { url: "data:image/png;base64,a" } }])]) {
    assert.throws(() => parseImageRequest("chat", body), { httpStatus: 400 })
  }
})

test("image edit uses account claim and preserves non-PNG output format", async () => {
  const accessToken = `fixture.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "jwt-account" } })).toString("base64url")}.signature`
  const request = parseImageRequest("chat", chat([{ type: "text", text: "edit" }, { type: "image_url", image_url: { url: "https://example.test/a.png" } }], { output_format: "webp" }))
  const calls = []
  const result = await generateImage({ credential: { accessToken, accountId: "fallback" }, request, fetchImpl: async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) })
    return Response.json({ output_format: "webp", data: [{ generation_id: "img", b64_json: "aA==" }], usage: { input_tokens: 2, output_tokens: 3 } })
  } })
  assert.match(calls[0].url, /images\/edits$/)
  assert.equal(calls[0].options.headers["ChatGPT-Account-Id"], "jwt-account")
  assert.deepEqual(calls[0].body.images, [{ image_url: "https://example.test/a.png" }])
  assert.equal(result.images[0].result, "data:image/webp;base64,aA==")
  assert.equal(result.usage.inputTokens, 2)
})

test("image upstream failures and malformed responses do not expose credentials", async () => {
  const request = parseImageRequest("chat", chat("draw"))
  for (const response of [Response.json({ error: { message: "fixture-token" } }, { status: 401 }), Response.json({ data: [] }), Response.json({ data: [{ b64_json: "!" }] })]) {
    await assert.rejects(generateImage({ credential, request, fetchImpl: async () => response }), (error) => {
      assert.ok(!error.message.includes(credential.accessToken))
      return true
    })
  }
})
