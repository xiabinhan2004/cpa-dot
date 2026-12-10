/**
 * In-memory, single-isolate response and tool correlation.
 *
 * The caller must derive principal from the authenticated account, not a request
 * field or an access token. IDs are opaque, non-empty strings. State is lost on
 * restart and is not shared with other workers. TTL is absolute, not sliding.
 *
 * Entry-point lifecycle:
 *   const sessions = new SessionStore({ ttlMs: 300_000 })
 *   const lease = sessions.start({ threadId, principal, model }) // new thread only
 *   // Or sessions.resumeResponse({ responseId, principal, model }).
 *   // Or sessions.resumeTools({ callIds, principal, model, responseId? }).lease.
 *   try {
 *     // For each new pending tool, bind its callId, upstream requestId and turnId.
 *     sessions.bindTools(lease, [{ callId, requestId, turnId }])
 *     sessions.bindResponse(lease, { responseId, status: "requires_action" })
 *     // Use status: "completed" when there are no unfinished tools.
 *     // For a tool continuation, call finishTool after EACH upstream confirmation.
 *   } finally { sessions.release(lease) }
 *
 * Presence of a continuation field must select the corresponding resume method,
 * even when its value is empty or missing. Never fall back to start on an error.
 * A response and tool IDs supplied together must match the same requires_action
 * response. Transport must surface per-tool confirmations; if it cannot, accept
 * only one tool result per request and finish it only after confirmed success.
 * Cancel, disconnect and exceptions must all reach the same finally block.
 * deleteResponse/deleteTool require principal and model; sweep performs expiry.
 */

/** An operation failed; code is stable and httpStatus can be mapped by an entry point. */
export class SessionError extends Error {
  constructor(code, httpStatus, message) {
    super(message)
    this.name = "SessionError"
    this.code = code
    this.httpStatus = httpStatus
  }
}

function fail(code, status, message) {
  throw new SessionError(code, status, message)
}

function object(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_ARGUMENT", 400, `${name} must be an object`)
  }
}

function id(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    fail("INVALID_ARGUMENT", 400, `${name} must be a non-empty string`)
  }
  return value
}

function positive(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    fail("INVALID_ARGUMENT", 400, `${name} must be a positive safe integer`)
  }
  return value
}

/**
 * Stores bounded mappings and exclusive per-thread leases in one JS isolate.
 *
 * @param {object} [options] Configuration.
 * @param {number} [options.ttlMs=300000] Absolute lifetime of each mapping.
 * @param {number} [options.maxResponses=4096] Maximum live response mappings.
 * @param {number} [options.maxCalls=4096] Maximum live tool mappings.
 * @param {number} [options.maxThreads=4096] Maximum retained or leased threads.
 * @param {() => number} [options.now] Monotonic millisecond clock.
 */
export class SessionStore {
  #responses = new Map()
  #calls = new Map()
  #threads = new Map()
  #leases = new WeakMap()
  #ttlMs
  #maxResponses
  #maxCalls
  #maxThreads
  #now

  constructor(options = {}) {
    object(options, "options")
    this.#ttlMs = positive(options.ttlMs ?? 300_000, "ttlMs")
    this.#maxResponses = positive(options.maxResponses ?? 4096, "maxResponses")
    this.#maxCalls = positive(options.maxCalls ?? 4096, "maxCalls")
    this.#maxThreads = positive(options.maxThreads ?? 4096, "maxThreads")
    if (options.now !== undefined && typeof options.now !== "function") {
      fail("INVALID_ARGUMENT", 400, "now must be a function")
    }
    this.#now = options.now ?? (() => performance.now())
  }

  #time() {
    const time = this.#now()
    if (typeof time !== "number" || !Number.isFinite(time) || !Number.isFinite(time + this.#ttlMs)) {
      fail("INVALID_CLOCK", 500, "clock must return a finite millisecond value")
    }
    return time
  }

  #checkOwner(thread, principal, model) {
    if (thread.principal !== principal) fail("PRINCIPAL_MISMATCH", 403, "principal does not match")
    if (thread.model !== model) fail("MODEL_MISMATCH", 409, "model does not match")
  }

  #dropThread(thread) {
    if (!thread.lease && !thread.responses.size && !thread.calls.size) {
      this.#threads.delete(thread.threadId)
    }
  }

  #dropResponse(record) {
    this.#responses.delete(record.responseId)
    record.thread.responses.delete(record.responseId)
    this.#dropThread(record.thread)
  }

  #dropCall(record) {
    this.#calls.delete(record.callId)
    record.thread.calls.delete(record.callId)
    this.#dropThread(record.thread)
  }

  #sweep(time) {
    for (const record of this.#responses.values()) {
      if (record.expiresAt <= time) this.#dropResponse(record)
    }
    for (const record of this.#calls.values()) {
      if (record.expiresAt <= time && !record.pinnedBy) this.#dropCall(record)
    }
  }

  /** Remove expired mappings; tool records held by a lease are removed on release. */
  sweep() {
    this.#sweep(this.#time())
  }

  #ownerInput(input) {
    object(input, "input")
    return { principal: id(input.principal, "principal"), model: id(input.model, "model") }
  }

  #acquire(thread, status = null, claims = []) {
    if (thread.lease) fail("THREAD_BUSY", 409, "thread is already in use")
    const lease = Object.freeze({ threadId: thread.threadId, principal: thread.principal, model: thread.model, status })
    const state = { thread, claims: new Map(), active: true }
    thread.lease = lease
    this.#leases.set(lease, state)
    for (const record of claims) {
      record.pinnedBy = lease
      state.claims.set(record.callId, record)
    }
    return lease
  }

  #active(lease) {
    const state = lease && typeof lease === "object" ? this.#leases.get(lease) : undefined
    if (!state?.active || state.thread.lease !== lease) fail("INVALID_LEASE", 409, "lease is not active")
    return state
  }

  /** Start a newly created thread and acquire its exclusive lease. */
  start(input) {
    const { principal, model } = this.#ownerInput(input)
    const threadId = id(input.threadId, "threadId")
    this.#sweep(this.#time())
    if (this.#threads.has(threadId)) fail("THREAD_EXISTS", 409, "thread already exists")
    if (this.#threads.size >= this.#maxThreads) fail("CAPACITY", 503, "thread capacity reached")
    const thread = { threadId, principal, model, responses: new Set(), calls: new Set(), lease: null }
    this.#threads.set(threadId, thread)
    return this.#acquire(thread)
  }

  /** Resume an existing response; pending tools must be submitted via resumeTools. */
  resumeResponse(input) {
    const { principal, model } = this.#ownerInput(input)
    const responseId = id(input.responseId, "responseId")
    this.#sweep(this.#time())
    const record = this.#responses.get(responseId)
    if (!record) fail("RESPONSE_NOT_FOUND", 404, "response not found")
    this.#checkOwner(record.thread, principal, model)
    if (record.thread.lease) fail("THREAD_BUSY", 409, "thread is already in use")
    if (record.thread.calls.size) fail("TOOLS_PENDING", 409, "thread has unfinished tools")
    return this.#acquire(record.thread, record.status)
  }

  /**
   * Atomically claim one or more tools from the same thread and turn.
   * @returns {{lease: object, calls: object[]}} Lease and copies of claimed mappings.
   */
  resumeTools(input) {
    const { principal, model } = this.#ownerInput(input)
    if (!Array.isArray(input.callIds) || input.callIds.length === 0) {
      fail("INVALID_ARGUMENT", 400, "callIds must be a non-empty array")
    }
    const ids = input.callIds.map((value) => id(value, "callId"))
    if (new Set(ids).size !== ids.length) fail("ID_CONFLICT", 409, "duplicate callId")
    const hasResponse = Object.hasOwn(input, "responseId")
    const responseId = hasResponse ? id(input.responseId, "responseId") : null
    this.#sweep(this.#time())
    const records = ids.map((callId) => {
      const record = this.#calls.get(callId)
      if (!record) fail("CALL_NOT_FOUND", 404, "tool call not found")
      this.#checkOwner(record.thread, principal, model)
      return record
    })
    const thread = records[0].thread
    if (records.some((record) => record.thread !== thread || record.turnId !== records[0].turnId)) {
      fail("TOOL_MISMATCH", 409, "tool calls must belong to the same thread and turn")
    }
    let status = null
    if (hasResponse) {
      const response = this.#responses.get(responseId)
      if (!response) fail("RESPONSE_NOT_FOUND", 404, "response not found")
      this.#checkOwner(response.thread, principal, model)
      if (response.thread !== thread || response.status !== "requires_action" ||
          records.some((record) => !response.calls.has(record))) {
        fail("RESPONSE_TOOL_MISMATCH", 409, "response does not contain these tool calls")
      }
      status = response.status
    }
    const lease = this.#acquire(thread, status, records)
    return {
      lease,
      calls: records.map((record) => ({ callId: record.callId, requestId: record.requestId,
        threadId: thread.threadId, turnId: record.turnId, principal: thread.principal, model: thread.model })),
    }
  }

  /** Bind all newly pending tools atomically; existing IDs are never overwritten. */
  bindTools(lease, tools) {
    const state = this.#active(lease)
    if (!Array.isArray(tools) || tools.length === 0) fail("INVALID_ARGUMENT", 400, "tools must be a non-empty array")
    const entries = tools.map((tool) => {
      object(tool, "tool")
      return { callId: id(tool.callId, "callId"), requestId: id(tool.requestId, "requestId"), turnId: id(tool.turnId, "turnId") }
    })
    const time = this.#time()
    this.#sweep(time)
    if (state.claims.size) fail("TOOLS_PENDING", 409, "claimed tools must be completed first")
    if (new Set(entries.map((entry) => entry.callId)).size !== entries.length ||
        entries.some((entry) => this.#calls.has(entry.callId))) {
      fail("ID_CONFLICT", 409, "tool call ID already exists")
    }
    const turnId = entries[0].turnId
    if (entries.some((entry) => entry.turnId !== turnId) ||
        [...state.thread.calls].some((callId) => this.#calls.get(callId).turnId !== turnId)) {
      fail("TOOL_MISMATCH", 409, "pending tool calls must belong to the same turn")
    }
    if (this.#calls.size + entries.length > this.#maxCalls) fail("CAPACITY", 503, "tool call capacity reached")
    for (const entry of entries) {
      const record = { ...entry, thread: state.thread, expiresAt: time + this.#ttlMs, pinnedBy: lease }
      this.#calls.set(entry.callId, record)
      state.thread.calls.add(entry.callId)
    }
  }

  /** Bind one newly pending tool. */
  bindTool(lease, tool) {
    this.bindTools(lease, [tool])
  }

  /** Bind a response after its final status and pending tools are known. */
  bindResponse(lease, input) {
    const state = this.#active(lease)
    object(input, "response")
    const responseId = id(input.responseId, "responseId")
    if (input.status !== "completed" && input.status !== "requires_action") {
      fail("INVALID_ARGUMENT", 400, "status must be completed or requires_action")
    }
    const time = this.#time()
    this.#sweep(time)
    const calls = [...state.thread.calls].map((callId) => this.#calls.get(callId))
    if ((input.status === "requires_action") !== (calls.length > 0)) {
      fail("STATUS_MISMATCH", 409, "response status does not match pending tools")
    }
    if (this.#responses.has(responseId)) fail("ID_CONFLICT", 409, "response ID already exists")
    if (this.#responses.size >= this.#maxResponses) fail("CAPACITY", 503, "response capacity reached")
    const record = { responseId, status: input.status, thread: state.thread,
      calls: new Set(calls), expiresAt: time + this.#ttlMs }
    this.#responses.set(responseId, record)
    state.thread.responses.add(responseId)
  }

  /** Remove a claimed tool only after that specific upstream operation succeeds. */
  finishTool(lease, callId) {
    const state = this.#active(lease)
    id(callId, "callId")
    const record = state.claims.get(callId)
    if (!record || this.#calls.get(callId) !== record) fail("CALL_NOT_CLAIMED", 409, "tool call is not claimed by this lease")
    state.claims.delete(callId)
    this.#dropCall(record)
  }

  /** Release the thread; unfinished claims remain pending until their original TTL. */
  release(lease) {
    const state = this.#active(lease)
    state.active = false
    state.thread.lease = null
    for (const callId of state.thread.calls) {
      const record = this.#calls.get(callId)
      if (record.pinnedBy === lease) record.pinnedBy = null
    }
    this.#dropThread(state.thread)
    this.#sweep(this.#time())
  }

  /** Delete an idle response mapping after checking both owner and model. */
  deleteResponse(input) {
    const { principal, model } = this.#ownerInput(input)
    const responseId = id(input.responseId, "responseId")
    this.#sweep(this.#time())
    const record = this.#responses.get(responseId)
    if (!record) fail("RESPONSE_NOT_FOUND", 404, "response not found")
    this.#checkOwner(record.thread, principal, model)
    if (record.thread.lease) fail("THREAD_BUSY", 409, "thread is already in use")
    this.#dropResponse(record)
  }

  /** Delete an idle tool mapping after checking both owner and model. */
  deleteTool(input) {
    const { principal, model } = this.#ownerInput(input)
    const callId = id(input.callId, "callId")
    this.#sweep(this.#time())
    const record = this.#calls.get(callId)
    if (!record) fail("CALL_NOT_FOUND", 404, "tool call not found")
    this.#checkOwner(record.thread, principal, model)
    if (record.thread.lease) fail("THREAD_BUSY", 409, "thread is already in use")
    this.#dropCall(record)
  }
}
