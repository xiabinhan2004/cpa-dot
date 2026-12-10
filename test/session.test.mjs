import test from "node:test"
import assert from "node:assert/strict"
import { SessionError, SessionStore } from "../worker/session.mjs"

function expectError(action, code, httpStatus) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof SessionError)
    assert.equal(error.code, code)
    assert.equal(error.httpStatus, httpStatus)
    return true
  })
}

function clock() {
  let value = 0
  return {
    now: () => value,
    advance: (milliseconds) => { value += milliseconds },
  }
}

function owner(overrides = {}) {
  return { principal: "acct-a", model: "model-a", ...overrides }
}

function tool(callId, overrides = {}) {
  return { callId, requestId: `request-${callId}`, turnId: "turn-1", ...overrides }
}

test("start binds a new thread and release makes it resumable", () => {
  const store = new SessionStore({ now: () => 0 })
  const lease = store.start({ threadId: "thread-1", ...owner() })
  assert.deepEqual(lease, { threadId: "thread-1", principal: "acct-a", model: "model-a", status: null })
  store.release(lease)

  const next = store.start({ threadId: "thread-2", ...owner() })
  assert.equal(next.threadId, "thread-2")
  store.release(next)
})

test("start rejects duplicate threads and never creates a missing continuation", () => {
  const store = new SessionStore({ now: () => 0 })
  const lease = store.start({ threadId: "thread-1", ...owner() })
  expectError(() => store.start({ threadId: "thread-1", ...owner() }), "THREAD_EXISTS", 409)
  store.release(lease)

  expectError(() => store.resumeResponse({ responseId: "unknown", ...owner() }), "RESPONSE_NOT_FOUND", 404)
  expectError(() => store.resumeTools({ callIds: ["unknown"], ...owner() }), "CALL_NOT_FOUND", 404)
  const fresh = store.start({ threadId: "thread-2", ...owner() })
  store.release(fresh)
})

test("responses preserve completed state and continue only with matching identity", () => {
  const store = new SessionStore({ now: () => 0 })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindResponse(first, { responseId: "response-1", status: "completed" })
  store.release(first)

  const resumed = store.resumeResponse({ responseId: "response-1", ...owner() })
  assert.deepEqual(resumed, { threadId: "thread-1", principal: "acct-a", model: "model-a", status: "completed" })
  store.release(resumed)

  expectError(() => store.resumeResponse({ responseId: "response-1", ...owner({ principal: "acct-b" }) }), "PRINCIPAL_MISMATCH", 403)
  expectError(() => store.resumeResponse({ responseId: "response-1", ...owner({ model: "model-b" }) }), "MODEL_MISMATCH", 409)
})

test("requires_action binds tools and resumeTools returns request correlation", () => {
  const store = new SessionStore({ now: () => 0 })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindTools(first, [tool("call-1"), tool("call-2", { requestId: "request-2" })])
  store.bindResponse(first, { responseId: "response-1", status: "requires_action" })
  expectError(() => store.bindResponse(first, { responseId: "response-2", status: "completed" }), "STATUS_MISMATCH", 409)
  store.release(first)

  expectError(() => store.resumeResponse({ responseId: "response-1", ...owner() }), "TOOLS_PENDING", 409)
  const resumed = store.resumeTools({ callIds: ["call-1", "call-2"], responseId: "response-1", ...owner() })
  assert.equal(resumed.lease.status, "requires_action")
  assert.deepEqual(resumed.calls, [
    { callId: "call-1", requestId: "request-call-1", threadId: "thread-1", turnId: "turn-1", principal: "acct-a", model: "model-a" },
    { callId: "call-2", requestId: "request-2", threadId: "thread-1", turnId: "turn-1", principal: "acct-a", model: "model-a" },
  ])
  store.finishTool(resumed.lease, "call-1")
  store.finishTool(resumed.lease, "call-2")
  store.release(resumed.lease)

  const afterTools = store.resumeResponse({ responseId: "response-1", ...owner() })
  assert.equal(afterTools.status, "requires_action")
  store.bindResponse(afterTools, { responseId: "response-2", status: "completed" })
  store.release(afterTools)
})

test("tool calls are single-thread/single-turn and optional responseId is strict", () => {
  const store = new SessionStore({ now: () => 0 })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(first, tool("call-1"))
  expectError(() => store.bindTool(first, tool("call-1")), "ID_CONFLICT", 409)
  store.bindTool(first, tool("call-2"))
  store.bindResponse(first, { responseId: "response-1", status: "requires_action" })
  store.release(first)

  expectError(() => store.resumeTools({ callIds: ["call-1", "call-1"], ...owner() }), "ID_CONFLICT", 409)
  expectError(() => store.resumeTools({ callIds: ["call-1"], responseId: "", ...owner() }), "INVALID_ARGUMENT", 400)
  expectError(() => store.resumeTools({ callIds: ["call-1"], responseId: "wrong", ...owner() }), "RESPONSE_NOT_FOUND", 404)
  expectError(() => store.resumeTools({ callIds: ["call-1"], responseId: "response-1", ...owner({ principal: "acct-b" }) }), "PRINCIPAL_MISMATCH", 403)
  expectError(() => store.resumeTools({ callIds: ["call-1"], responseId: "response-1", ...owner({ model: "model-b" }) }), "MODEL_MISMATCH", 409)

  const resumed = store.resumeTools({ callIds: ["call-1"], responseId: "response-1", ...owner() })
  expectError(() => store.resumeTools({ callIds: ["call-2"], responseId: "response-1", ...owner() }), "THREAD_BUSY", 409)
  store.finishTool(resumed.lease, "call-1")
  store.release(resumed.lease)

  const other = store.start({ threadId: "thread-2", ...owner() })
  store.bindTool(other, tool("call-3", { turnId: "turn-2" }))
  expectError(() => store.bindTool(other, tool("call-4", { turnId: "turn-3" })), "TOOL_MISMATCH", 409)
  store.release(other)
})

test("resumeTools atomically rejects mixed threads and response membership", () => {
  const store = new SessionStore({ now: () => 0 })
  const one = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(one, tool("call-1"))
  store.bindResponse(one, { responseId: "response-1", status: "requires_action" })
  store.release(one)
  const two = store.start({ threadId: "thread-2", ...owner() })
  store.bindTool(two, tool("call-2"))
  store.release(two)

  const first = store.resumeTools({ callIds: ["call-1"], ...owner() })
  expectError(() => store.resumeTools({ callIds: ["call-1", "call-2"], ...owner() }), "TOOL_MISMATCH", 409)
  store.finishTool(first.lease, "call-1")
  store.release(first.lease)

  const second = store.resumeTools({ callIds: ["call-2"], ...owner() })
  expectError(() => store.resumeTools({ callIds: ["call-2"], responseId: "response-1", ...owner() }), "RESPONSE_TOOL_MISMATCH", 409)
  store.finishTool(second.lease, "call-2")
  store.release(second.lease)
})

test("concurrent resume attempts have one winner per thread", async () => {
  const store = new SessionStore({ now: () => 0 })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(first, tool("call-1"))
  store.release(first)
  const outcomes = await Promise.allSettled([
    Promise.resolve().then(() => store.resumeTools({ callIds: ["call-1"], ...owner() })),
    Promise.resolve().then(() => store.resumeTools({ callIds: ["call-1"], ...owner() })),
  ])
  assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1)
  const rejected = outcomes.find((outcome) => outcome.status === "rejected")
  assert.equal(rejected.reason.code, "THREAD_BUSY")
  const winner = outcomes.find((outcome) => outcome.status === "fulfilled").value
  store.finishTool(winner.lease, "call-1")
  store.release(winner.lease)
})

test("finishTool requires the active lease and an upstream-confirmed call", () => {
  const store = new SessionStore({ now: () => 0 })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(first, tool("call-1"))
  store.release(first)
  const resumed = store.resumeTools({ callIds: ["call-1"], ...owner() })
  expectError(() => store.finishTool(resumed.lease, "missing"), "CALL_NOT_CLAIMED", 409)
  store.finishTool(resumed.lease, "call-1")
  expectError(() => store.finishTool(resumed.lease, "call-1"), "CALL_NOT_CLAIMED", 409)
  store.release(resumed.lease)
  expectError(() => store.release(resumed.lease), "INVALID_LEASE", 409)
})

test("release in a finally path unpins unfinished calls for retry", () => {
  const store = new SessionStore({ now: () => 0 })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(first, tool("call-1"))
  try {
    throw new Error("cancelled")
  } catch (error) {
    assert.equal(error.message, "cancelled")
  } finally {
    store.release(first)
  }
  const retry = store.resumeTools({ callIds: ["call-1"], ...owner() })
  store.finishTool(retry.lease, "call-1")
  store.release(retry.lease)
})

test("TTL expiry removes responses and released tools without silently recreating state", () => {
  const time = clock()
  const store = new SessionStore({ ttlMs: 10, now: time.now })
  const lease = store.start({ threadId: "thread-1", ...owner() })
  store.bindResponse(lease, { responseId: "response-1", status: "completed" })
  store.bindTool(lease, tool("call-1"))
  store.release(lease)
  time.advance(10)
  store.sweep()
  expectError(() => store.resumeResponse({ responseId: "response-1", ...owner() }), "RESPONSE_NOT_FOUND", 404)
  expectError(() => store.resumeTools({ callIds: ["call-1"], ...owner() }), "CALL_NOT_FOUND", 404)
  const fresh = store.start({ threadId: "thread-2", ...owner() })
  store.release(fresh)
})

test("a claimed tool survives TTL until release, then expires on the next sweep", () => {
  const time = clock()
  const store = new SessionStore({ ttlMs: 10, now: time.now })
  const first = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(first, tool("call-1"))
  store.release(first)
  const claimed = store.resumeTools({ callIds: ["call-1"], ...owner() })
  time.advance(100)
  store.sweep()
  store.finishTool(claimed.lease, "call-1")
  store.release(claimed.lease)

  const second = store.start({ threadId: "thread-2", ...owner() })
  store.bindTool(second, tool("call-2"))
  store.release(second)
  const retry = store.resumeTools({ callIds: ["call-2"], ...owner() })
  store.release(retry.lease)
  time.advance(10)
  expectError(() => store.resumeTools({ callIds: ["call-2"], ...owner() }), "CALL_NOT_FOUND", 404)
})

test("response, call, and thread capacity are bounded", () => {
  const responseStore = new SessionStore({ maxResponses: 1, now: () => 0 })
  const first = responseStore.start({ threadId: "thread-1", ...owner() })
  responseStore.bindResponse(first, { responseId: "response-1", status: "completed" })
  expectError(() => responseStore.bindResponse(first, { responseId: "response-2", status: "completed" }), "CAPACITY", 503)
  responseStore.release(first)

  const callStore = new SessionStore({ maxCalls: 1, now: () => 0 })
  const calls = callStore.start({ threadId: "thread-1", ...owner() })
  callStore.bindTool(calls, tool("call-1"))
  expectError(() => callStore.bindTool(calls, tool("call-2")), "CAPACITY", 503)
  callStore.release(calls)

  const threadStore = new SessionStore({ maxThreads: 1, now: () => 0 })
  const thread = threadStore.start({ threadId: "thread-1", ...owner() })
  expectError(() => threadStore.start({ threadId: "thread-2", ...owner() }), "CAPACITY", 503)
  threadStore.release(thread)
  const replacement = threadStore.start({ threadId: "thread-2", ...owner() })
  threadStore.release(replacement)
})

test("capacity checks are atomic and explicit deletion frees mappings", () => {
  const store = new SessionStore({ maxCalls: 2, maxResponses: 1, now: () => 0 })
  const lease = store.start({ threadId: "thread-1", ...owner() })
  store.bindTool(lease, tool("call-1"))
  expectError(() => store.bindTools(lease, [tool("call-2"), tool("call-3")]), "CAPACITY", 503)
  store.bindResponse(lease, { responseId: "response-1", status: "requires_action" })
  expectError(() => store.bindResponse(lease, { responseId: "response-2", status: "requires_action" }), "CAPACITY", 503)
  store.release(lease)

  expectError(() => store.deleteResponse({ responseId: "response-1", ...owner({ principal: "acct-b" }) }), "PRINCIPAL_MISMATCH", 403)
  expectError(() => store.deleteResponse({ responseId: "response-1", ...owner({ model: "model-b" }) }), "MODEL_MISMATCH", 409)
  store.deleteResponse({ responseId: "response-1", ...owner() })
  store.deleteTool({ callId: "call-1", ...owner() })
  expectError(() => store.deleteResponse({ responseId: "response-1", ...owner() }), "RESPONSE_NOT_FOUND", 404)
  expectError(() => store.deleteTool({ callId: "call-1", ...owner() }), "CALL_NOT_FOUND", 404)
})

test("delete operations cannot race an active lease", () => {
  const store = new SessionStore({ now: () => 0 })
  const lease = store.start({ threadId: "thread-1", ...owner() })
  store.bindResponse(lease, { responseId: "response-1", status: "completed" })
  store.bindTool(lease, tool("call-1"))
  expectError(() => store.deleteResponse({ responseId: "response-1", ...owner() }), "THREAD_BUSY", 409)
  expectError(() => store.deleteTool({ callId: "call-1", ...owner() }), "THREAD_BUSY", 409)
  store.release(lease)
  store.deleteResponse({ responseId: "response-1", ...owner() })
  store.deleteTool({ callId: "call-1", ...owner() })
})

test("invalid input is rejected before any mapping is created", () => {
  const store = new SessionStore({ now: () => 0 })
  expectError(() => store.start({ threadId: "", ...owner() }), "INVALID_ARGUMENT", 400)
  expectError(() => store.start({ threadId: "thread-1", principal: "", model: "model-a" }), "INVALID_ARGUMENT", 400)
  expectError(() => store.start({ threadId: "thread-1", principal: "acct-a", model: "" }), "INVALID_ARGUMENT", 400)
  expectError(() => store.resumeTools({ callIds: [], ...owner() }), "INVALID_ARGUMENT", 400)
  expectError(() => store.bindResponse({}, { responseId: "response-1", status: "completed" }), "INVALID_LEASE", 409)
  const lease = store.start({ threadId: "thread-1", ...owner() })
  expectError(() => store.bindResponse(lease, { responseId: "response-1", status: "unknown" }), "INVALID_ARGUMENT", 400)
  expectError(() => store.bindTools(lease, []), "INVALID_ARGUMENT", 400)
  store.release(lease)
})
