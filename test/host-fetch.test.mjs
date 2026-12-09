import test from "node:test"
import assert from "node:assert/strict"
import { makeHostFetch } from "../worker/host-fetch.mjs"

const URL = "https://codex-cloud-backend.chatgpt.com/grpc"

function hostFixture(results = {}) {
  const calls = []
  const call = async (method, request) => {
    calls.push({ method, request })
    if (method === "host.http.operation_open") return { operation_id: "op" }
    if (method === "host.http.do_stream") return results.response ?? { status_code: 200, headers: { "Content-Type": ["text/plain"], "X-Test": ["one", "two"] }, stream_id: "stream" }
    if (method === "host.http.stream_read") return results.read?.shift() ?? { done: true }
    return {}
  }
  return { calls, fetch: makeHostFetch({ call, callbackId: "cb", signal: new AbortController().signal }) }
}

test("allowlisted requests preserve ABI and pull stream on demand", async () => {
  const host = hostFixture({ read: [{ payload: Buffer.from("hello").toString("base64") }, { payload: Buffer.from("!").toString("base64"), done: true }] })
  const response = await host.fetch(URL, { method: "POST", headers: { Authorization: "Bearer sample", "X-Custom": "value" }, body: "abc" })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("x-test"), "one, two")
  assert.deepEqual(host.calls.map((x) => x.method), ["host.http.operation_open", "host.http.do_stream"])
  const request = host.calls[1].request
  assert.equal(request.operation_id, "op")
  assert.equal(request.host_callback_id, "cb")
  assert.equal(request.headers.authorization[0], "Bearer sample")
  assert.equal(Buffer.from(request.body, "base64").toString(), "abc")
  assert.equal(await response.text(), "hello!")
  assert.deepEqual(host.calls.map((x) => x.method), ["host.http.operation_open", "host.http.do_stream", "host.http.stream_read", "host.http.stream_read", "host.http.stream_close"])
  assert.equal(host.calls.at(-1).request.stream_id, "stream")
})

test("disallowed URLs never reach the host", async () => {
  const host = hostFixture()
  for (const url of ["https://codex-cloud-backend.chatgpt.com.evil.test/grpc", "http://codex-cloud-backend.chatgpt.com/grpc", `${URL}?redirect=evil`, "https://auth.openai.com/oauth/token", "file:///etc/passwd"]) {
    await assert.rejects(host.fetch(url), /not allowed/)
  }
  assert.equal(host.calls.length, 0)
})

test("invalid headers, malformed payload, and stream errors release resources", async () => {
  const badHeader = hostFixture({ response: { status_code: 200, headers: { "Content-Type": "bad" }, stream_id: "stream" } })
  await assert.rejects(badHeader.fetch(URL), /headers/)
  assert.deepEqual(badHeader.calls.slice(-2).map((x) => x.method), ["host.http.stream_close", "host.http.cancel"])
  for (const read of [[{ payload: "not-base64!" }], [{ error: "secret" }]]) {
    const host = hostFixture({ read })
    const response = await host.fetch(URL)
    await assert.rejects(response.text(), /Host stream failed/)
    assert.deepEqual(host.calls.slice(-2).map((x) => x.method), ["host.http.stream_close", "host.http.cancel"])
  }
})

test("body cancellation closes stream and cancels operation exactly once", async () => {
  const host = hostFixture()
  const response = await host.fetch(URL)
  await response.body.cancel()
  assert.deepEqual(host.calls.slice(-2).map((x) => x.method), ["host.http.stream_close", "host.http.cancel"])
  assert.equal(host.calls.filter((x) => x.method === "host.http.stream_read").length, 0)
})

test("HTTP no-body status closes host stream", async () => {
  const host = hostFixture({ response: { status_code: 204, headers: {}, stream_id: "stream" } })
  const response = await host.fetch(URL)
  assert.equal(response.status, 204)
  assert.equal(response.body, null)
  assert.equal(host.calls.at(-1).method, "host.http.stream_close")
})
