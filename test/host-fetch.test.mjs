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

// A host read blocks until upstream data arrives, and CPA serves host callbacks from a
// shared pool, so an unrequested read starves the transport call that follows Attach.
test("stream reads start only after the caller reads the body", async () => {
  const host = hostFixture({ read: [{ payload: Buffer.from("x").toString("base64"), done: true }] })
  const response = await host.fetch(URL)
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(host.calls.filter((x) => x.method === "host.http.stream_read").length, 0)
  assert.equal(await response.text(), "x")
  assert.equal(host.calls.filter((x) => x.method === "host.http.stream_read").length, 1)
})

test("aborting after response headers rejects a later body read", async () => {
  const controller = new AbortController()
  const host = hostFixture()
  const fetch = makeHostFetch({ call: async (method, request) => {
    host.calls.push({ method, request })
    if (method === "host.http.operation_open") return { operation_id: "op" }
    if (method === "host.http.do_stream") return { status_code: 200, headers: {}, stream_id: "stream" }
    return {}
  }, callbackId: "cb", signal: controller.signal })
  const response = await fetch(URL)
  controller.abort()
  await assert.rejects(response.text(), { name: "AbortError" })
  assert.equal(host.calls.filter((x) => x.method === "host.http.stream_read").length, 0)
  assert.equal(host.calls.filter((x) => x.method === "host.http.stream_close").length, 1)
  assert.equal(host.calls.filter((x) => x.method === "host.http.cancel").length, 1)
})

test("aborting an active read rejects even if the host completes later", async () => {
  for (const fail of [false, true]) {
    const controller = new AbortController()
    const methods = []
    let settleRead
    let started
    const readStarted = new Promise((resolve) => { started = resolve })
    const call = (method) => {
      methods.push(method)
      if (method === "host.http.operation_open") return Promise.resolve({ operation_id: "op" })
      if (method === "host.http.do_stream") return Promise.resolve({ status_code: 200, headers: {}, stream_id: "stream" })
      if (method === "host.http.stream_read") return new Promise((resolve, reject) => {
        settleRead = () => fail ? reject(new Error("late host error")) : resolve({ payload: "eA==", done: true })
        started()
      })
      return Promise.resolve({})
    }
    const fetch = makeHostFetch({ call, callbackId: "cb", signal: controller.signal })
    const response = await fetch(URL)
    const result = response.text()
    const rejected = assert.rejects(result, { name: "AbortError" })
    await readStarted
    controller.abort()
    await rejected
    settleRead()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(methods.filter((method) => method === "host.http.stream_close").length, 1)
    assert.equal(methods.filter((method) => method === "host.http.cancel").length, 1)
  }
})

test("HTTP no-body status closes host stream", async () => {
  const host = hostFixture({ response: { status_code: 204, headers: {}, stream_id: "stream" } })
  const response = await host.fetch(URL)
  assert.equal(response.status, 204)
  assert.equal(response.body, null)
  assert.equal(host.calls.at(-1).method, "host.http.stream_close")
})
