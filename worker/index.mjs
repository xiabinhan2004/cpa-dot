import { createHash, randomUUID } from "node:crypto"
import { createInterface } from "node:readline"
import { makeHostFetch } from "./host-fetch.mjs"
import { adaptRequest, AdaptError, resolveToolIdentity } from "./adapt.mjs"
import { createDotClient, DotError } from "./dot-client.mjs"
import { encodeResponse, createStreamEncoder } from "./response.mjs"
import { SessionError, SessionStore } from "./session.mjs"
import {
  parseChatRequest,
  parseResponsesRequest,
  parseAnthropicRequest,
  executeImageGenerationRequest,
} from "../vendored/bridge/lib/translator.mjs"
import { isImageGenerationModel, stripProviderPrefix } from "../vendored/bridge/lib/constants.mjs"

const PARSERS = { chat: parseChatRequest, responses: parseResponsesRequest, anthropic: parseAnthropicRequest }

/**
 * Parse through the vendored bridge so every documented request field is honoured,
 * then normalize to the local adaptation input.
 * @param {"chat"|"responses"|"anthropic"} protocol Source API format.
 * @param {object} body Request body whose model already lost its dot/ prefix.
 * @returns {object} Normalized request plus image routing metadata.
 */
function parseBridgeRequest(protocol, body) {
  const parsed = PARSERS[protocol](body)
  if (!parsed || typeof parsed !== "object") throw new TypeError("request: bridge parser returned no result")
  if (parsed.outputSchemaError) {
    const error = new AdaptError(parsed.outputSchemaError.param ?? "request", parsed.outputSchemaError.message,
      parsed.outputSchemaError.code ?? "invalid_request")
    throw error
  }
  const model = stripProviderPrefix(parsed.model)
  if (isImageGenerationModel(model)) {
    return { protocol, model, imageModel: true, parsed }
  }
  return {
    protocol,
    model,
    stream: parsed.stream === true,
    previousResponseId: parsed.previousResponseId ? parsed.previousResponseId : null,
    run: {
      model,
      inputItems: parsed.inputItems,
      dynamicTools: parsed.dynamicTools ?? [],
      ...(parsed.effort ? { effort: parsed.effort } : {}),
      ...(parsed.serviceTier ? { serviceTier: parsed.serviceTier } : {}),
      ...(parsed.modelContextWindow ? { modelContextWindow: parsed.modelContextWindow } : {}),
      ...(parsed.baseInstructions ? { baseInstructions: parsed.baseInstructions } : {}),
      ...(parsed.developerInstructions ? { developerInstructions: parsed.developerInstructions } : {}),
      ...(parsed.outputSchema ? { outputSchema: parsed.outputSchema } : {}),
      ...(parsed.reasoningSummary === false ? { reasoningSummary: false } : {}),
    },
    toolResults: (parsed.toolResults ?? []).map((result) => ({
      tool_call_id: result.callId,
      content: typeof result.content === "string" ? [{ type: "text", text: result.content }] : result.content ?? [],
      is_error: result.success === false,
    })),
    toolMeta: parsed.toolMetaMap ?? new Map(),
    imageModel: false,
  }
}

const sessions = new SessionStore({ ttlMs: 300_000, maxResponses: 4096, maxCalls: 4096, maxThreads: 4096 })
const requests = new Map()
const calls = new Map()
const lateCalls = new Map()
const LATE_CALL_LIMIT = 1024
const LATE_CALL_TTL_MS = 30_000
const ALLOWED_PROTOCOLS = new Set(["chat", "responses", "anthropic"])
const LIFECYCLE_NOTIFICATIONS = new Set(["turnStarted"])
let nextCall = 0

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function abortError() {
  return new DOMException("Request aborted", "AbortError")
}

function forgetLate(call) {
  const pending = lateCalls.get(call)
  if (!pending) return
  clearTimeout(pending.timer)
  lateCalls.delete(call)
}

function rememberLate(call, context, method) {
  if (method !== "host.http.operation_open" && method !== "host.http.do_stream") return
  while (lateCalls.size >= LATE_CALL_LIMIT) forgetLate(lateCalls.keys().next().value)
  const timer = setTimeout(() => forgetLate(call), LATE_CALL_TTL_MS)
  timer.unref()
  lateCalls.set(call, { id: context.id, callbackId: context.callbackId, method, timer })
}

function hostCall(context, method, request, { signal, detached = false } = {}) {
  const call = String(++nextCall)
  if (detached) {
    if (!context.terminal && !context.closed) send({ type: "host", id: context.id, call, method, request })
    return Promise.resolve()
  }
  if (context.terminal || context.closed || signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const pending = { id: context.id, context, method, signal, resolve, reject, onAbort: null }
    pending.onAbort = () => {
      if (!calls.delete(call)) return
      context.calls.delete(call)
      signal?.removeEventListener("abort", pending.onAbort)
      rememberLate(call, context, method)
      reject(abortError())
    }
    calls.set(call, pending)
    context.calls.add(call)
    signal?.addEventListener("abort", pending.onAbort, { once: true })
    send({ type: "host", id: context.id, call, method, request })
  })
}

function finishCalls(context) {
  for (const call of context.calls) {
    const pending = calls.get(call)
    if (pending) pending.onAbort()
  }
}

function statusOf(error) {
  const status = Number(error?.httpStatus ?? error?.status)
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502
}

function messageOf(error) {
  if (error?.name === "AbortError") return "Request cancelled"
  if (error instanceof AdaptError) return error.message
  if (error instanceof SessionError) {
    if (error.code === "RESPONSE_NOT_FOUND") return "previous_response_id not found"
    if (error.code === "CALL_NOT_FOUND") return "tool continuation not found"
    return error.message
  }
  if (error instanceof DotError && statusOf(error) < 500) return error.message
  return "Upstream request failed"
}

function failure(context, message, status) {
  if (context.terminal) return
  context.terminal = true
  send({ type: "failure", id: context.id, message, status })
}

function cancel(context) {
  if (!context || context.terminal) return
  context.controller.abort()
  context.ack?.reject(abortError())
  context.ack = null
  context.reader?.cancel().catch(() => {})
}

function waitAck(context) {
  return new Promise((resolve, reject) => {
    if (context.controller.signal.aborted) return reject(abortError())
    context.ack = { resolve, reject }
  })
}

async function emitChunk(context, bytes) {
  if (context.controller.signal.aborted) throw abortError()
  const ack = waitAck(context)
  send({ type: "chunk", id: context.id, data: Buffer.from(bytes).toString("base64") })
  await ack
}

function checkExecute(message) {
  if (typeof message.id !== "string" || !message.id) return "Invalid request id"
  if (!ALLOWED_PROTOCOLS.has(message.protocol)) return "Invalid protocol"
  if (typeof message.model !== "string" || !message.model.trim() || /^dot\//i.test(message.model)) return "Invalid model"
  if (!ALLOWED_PROTOCOLS.has(message.output)) return "Invalid output protocol"
  if (typeof message.stream !== "boolean") return "Invalid stream flag"
  if (!message.body || typeof message.body !== "object" || Array.isArray(message.body)) return "Invalid request body"
  if (typeof message.callbackId !== "string" || !message.callbackId) return "Missing host callback id"
  if (!message.credential || typeof message.credential.accessToken !== "string" || !message.credential.accessToken.trim()) return "Missing access token"
  return ""
}

function tokenPayload(token) {
  if (typeof token !== "string") return {}
  const part = token.split(".")[1]
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) return {}
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function principalFor(credential) {
  const access = tokenPayload(credential.accessToken)
  const id = tokenPayload(credential.idToken)
  const accessAuth = access["https://api.openai.com/auth"]
  const idAuth = id["https://api.openai.com/auth"]
  const accountId = [accessAuth?.chatgpt_account_id, idAuth?.chatgpt_account_id, access.account_id, id.account_id, credential.accountId]
    .find((value) => typeof value === "string" && value.trim())
  if (accountId) return `account:${accountId.trim()}`
  return `token:${createHash("sha256").update(credential.accessToken).digest("hex")}`
}

function responseId() {
  return `resp_${randomUUID().replaceAll("-", "")}`
}

function requireThreadEvent(event) {
  if (!event || event.type !== "thread" || typeof event.threadId !== "string" || !event.threadId ||
      typeof event.turnId !== "string" || !event.turnId) {
    throw new DotError("Dot transport did not start a valid turn", { httpStatus: 502 })
  }
  return event
}

function checkThread(event, threadId, turnId) {
  if (event.threadId !== threadId || event.turnId !== turnId) {
    throw new DotError("Dot transport changed thread or turn", { httpStatus: 502 })
  }
}

function applyEvent(event, state, threadId, turnId, toolMeta) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    throw new DotError("Invalid Dot transport event", { httpStatus: 502 })
  }
  if (event.type === "thread") {
    checkThread(event, threadId, turnId)
    return "continue"
  }
  if (event.type === "notification" || event.type === "image_started") {
    if (event.type === "notification" && !LIFECYCLE_NOTIFICATIONS.has(event.name)) {
      throw new DotError(`Unsupported Dot notification: ${String(event.name)}`, { httpStatus: 502 })
    }
    return "continue"
  }
  if (event.type === "text_delta") {
    if (typeof event.delta !== "string") throw new DotError("Invalid Dot text delta", { httpStatus: 502 })
    state.text += event.delta
    return "continue"
  }
  if (event.type === "reasoning_delta") {
    if (typeof event.delta !== "string") throw new DotError("Invalid Dot reasoning delta", { httpStatus: 502 })
    state.reasoning += event.delta
    return "continue"
  }
  if (event.type === "image_completed") {
    if (typeof event.result !== "string" || !event.result) throw new DotError("Invalid Dot image result", { httpStatus: 502 })
    state.images.push({ id: String(event.itemId ?? ""), result: event.result, revisedPrompt: String(event.revisedPrompt ?? "") })
    return "continue"
  }
  if (event.type === "tool_call") {
    if (state.toolCalls.length) throw new DotError("Parallel Dot tool calls are not supported", { httpStatus: 400 })
    if (typeof event.callId !== "string" || !event.callId || typeof event.requestId !== "string" || !event.requestId) {
      throw new DotError("Invalid Dot tool call correlation", { httpStatus: 502 })
    }
    const identity = resolveToolIdentity(toolMeta, event)
    state.toolCalls.push({
      id: event.callId,
      name: identity.name,
      arguments: event.arguments,
      wireName: event.name,
      namespace: identity.namespace,
      kind: identity.kind,
      requestId: event.requestId,
      threadId,
      turnId,
    })
    return "requires_action"
  }
  if (event.type === "completed") {
    state.usage = event.usage ?? null
    state.contextWindow = event.contextWindow ?? null
    return "completed"
  }
  throw new DotError(`Unknown Dot transport event: ${String(event.type)}`, { httpStatus: 502 })
}

async function nextEvent(iterator) {
  const result = await iterator.next()
  if (result.done) throw new DotError("Dot stream ended before turn completion", { httpStatus: 502 })
  return result.value
}

async function streamExecution(iterator, first, context, protocol, model, id, threadId, turnId, toolMeta, finalize) {
  const encoder = createStreamEncoder(protocol, { id, model })
  const state = { text: "", reasoning: "", toolCalls: [], images: [], usage: null, contextWindow: null }
  const emitFrames = async (frames) => {
    for (const frame of frames) await emitChunk(context, frame)
  }
  await emitFrames(encoder.start())
  let event = first
  try {
    while (true) {
      const terminal = applyEvent(event, state, threadId, turnId, toolMeta)
      if (["text_delta", "reasoning_delta", "image_completed"].includes(event.type)) {
        await emitFrames(encoder.event(event))
      } else if (event.type === "tool_call") {
        await emitFrames(encoder.event(event))
        encoder.event({ type: "requires_action", usage: state.usage })
        await finalize("requires_action", state)
        await emitFrames(encoder.end())
        return state
      } else if (event.type === "completed") {
        encoder.event(event)
        await finalize("completed", state)
        await emitFrames(encoder.end())
        return state
      } else if (terminal !== "continue") {
        throw new DotError("Invalid Dot terminal event", { httpStatus: 502 })
      }
      event = await nextEvent(iterator)
    }
  } catch (error) {
    // The 200 status and headers already left the worker, so a failure frame would
    // contradict them; the client must learn about the error from the protocol stream.
    if (error?.name === "AbortError") throw error
    await emitFrames(encoder.error(error))
    return state
  }
}

async function collectExecution(iterator, first, threadId, turnId, toolMeta) {
  const state = { text: "", reasoning: "", toolCalls: [], images: [], usage: null, contextWindow: null }
  let event = first
  while (true) {
    const terminal = applyEvent(event, state, threadId, turnId, toolMeta)
    if (terminal === "requires_action") return { state, status: terminal }
    if (terminal === "completed") return { state, status: terminal }
    event = await nextEvent(iterator)
  }
}

function responseResult(id, model, state) {
  return { id, model, text: state.text, reasoning: state.reasoning, toolCalls: state.toolCalls, images: state.images, usage: state.usage }
}

async function deleteResponses(ids, principal, model) {
  for (const id of new Set(ids)) {
    try { sessions.deleteResponse({ responseId: id, principal, model }) } catch { /* Expired mappings are already safe to discard. */ }
  }
}

async function execute(message, context) {
  let lease = null
  let iterator = null
  let committed = false
  let toolsConfirmed = false
  let oldResponseIds = []
  let principal = ""
  let model = ""
  try {
    const invalid = checkExecute(message)
    if (invalid) {
      failure(context, invalid, invalid === "Missing access token" ? 401 : 400)
      return
    }
    const credential = {
      accessToken: message.credential.accessToken,
      accountId: typeof message.credential.accountId === "string" ? message.credential.accountId : "",
      idToken: typeof message.credential.idToken === "string" ? message.credential.idToken : "",
      isFedramp: message.credential.isFedramp === true,
    }
    context.callbackId = message.callbackId
    context.secrets = Object.values(credential).filter((value) => typeof value === "string" && value.length >= 4)
    const body = { ...message.body, model: message.model, stream: message.stream }
    const fetchImpl = makeHostFetch({
      callbackId: message.callbackId,
      signal: context.controller.signal,
      call: (method, request, options) => hostCall(context, method, request, options),
    })
    const parsed = parseBridgeRequest(message.protocol, body)
    model = parsed.model
    principal = principalFor(credential)
    if (parsed.imageModel) {
      const response = await executeImageGenerationRequest(parsed.parsed, credential, {
        fetchImpl,
        signal: context.controller.signal,
      })
      const bytes = Buffer.from(await response.arrayBuffer())
      const headers = {}
      for (const [name, value] of response.headers) {
        if (["set-cookie", "authorization", "proxy-authorization"].includes(name.toLowerCase())) continue
        headers[name] = [value]
      }
      send({ type: "headers", id: context.id, status: response.status, headers })
      if (bytes.length) await emitChunk(context, bytes)
      if (context.controller.signal.aborted) throw abortError()
      context.terminal = true
      send({ type: "end", id: context.id })
      return
    }
    const adapted = parsed
    const client = createDotClient({
      credential,
      fetchImpl,
    })

    if (adapted.toolResults.length) {
      const callIds = adapted.toolResults.map((result) => result.tool_call_id)
      const resumed = sessions.resumeTools({
        callIds,
        ...(adapted.previousResponseId !== null ? { responseId: adapted.previousResponseId } : {}),
        principal,
        model,
      })
      lease = resumed.lease
      oldResponseIds = resumed.responseIds ?? (adapted.previousResponseId ? [adapted.previousResponseId] : [])
      const byId = new Map(resumed.calls.map((call) => [call.callId, call]))
      const toolResults = adapted.toolResults.map((result) => {
        const call = byId.get(result.tool_call_id)
        if (!call) throw new SessionError("TOOL_MISMATCH", 409, "tool result does not match a pending call")
        return { requestId: call.requestId, content: result.content, success: result.is_error !== true }
      })
      iterator = client.resume({ threadId: lease.threadId, turnId: resumed.calls[0].turnId, toolResults }, { signal: context.controller.signal })
    } else if (adapted.previousResponseId !== null) {
      const resumed = sessions.resumeResponse({ responseId: adapted.previousResponseId, principal, model })
      lease = resumed
      oldResponseIds = [adapted.previousResponseId]
      const run = { ...adapted.run, threadId: lease.threadId }
      delete run.dynamicTools
      delete run.baseInstructions
      iterator = client.continue(run, { signal: context.controller.signal })
    } else {
      iterator = client.run(adapted.run, { signal: context.controller.signal })
    }

    const first = requireThreadEvent(await nextEvent(iterator))
    const threadId = first.threadId
    const turnId = first.turnId
    if (lease) {
      if (lease.threadId !== threadId) throw new DotError("Dot transport returned a different thread", { httpStatus: 502 })
    } else {
      lease = sessions.start({ threadId, principal, model })
    }
    if (adapted.toolResults.length) {
      for (const result of adapted.toolResults) sessions.finishTool(lease, result.tool_call_id)
      toolsConfirmed = true
    }

    const id = responseId()
    const finalize = async (status, state) => {
      if (status === "requires_action") {
        for (const call of state.toolCalls) {
          sessions.bindTool(lease, { callId: call.id, requestId: call.requestId, turnId: call.turnId })
        }
        sessions.bindResponse(lease, { responseId: id, status })
      } else {
        sessions.bindResponse(lease, { responseId: id, status: "completed" })
      }
      committed = true
    }

    if (message.stream) {
      const contentType = message.output === "chat" ? "application/json" : "text/event-stream; charset=utf-8"
      send({ type: "headers", id: context.id, status: 200, headers: { "content-type": [contentType] } })
      await streamExecution(iterator, first, context, message.output, model, id, threadId, turnId, adapted.toolMeta, finalize)
    } else {
      const result = await collectExecution(iterator, first, threadId, turnId, adapted.toolMeta)
      await finalize(result.status, result.state)
      const payload = encodeResponse(message.output, responseResult(id, model, result.state))
      send({ type: "headers", id: context.id, status: 200, headers: { "content-type": ["application/json"] } })
      await emitChunk(context, Buffer.from(payload, "utf8"))
    }
    if (context.controller.signal.aborted) throw abortError()
    context.terminal = true
    send({ type: "end", id: context.id })
  } catch (error) {
    const aborted = context.controller.signal.aborted
    context.controller.abort()
    if (process.env.DOT_WORKER_DEBUG === "1") {
      process.stderr.write(`${JSON.stringify({ phase: "execute", name: error?.name, message: error?.message, stack: String(error?.stack ?? "").split("\n").slice(0, 6) })}\n`)
    }
    if (aborted || error?.name === "AbortError") failure(context, "Request cancelled", 499)
    else failure(context, messageOf(error), statusOf(error))
  } finally {
    if (iterator?.return) {
      try { await iterator.return() } catch { /* The cancellation path already closed the upstream stream. */ }
    }
    if (lease) {
      try { sessions.release(lease) } catch { /* The request may have been cancelled during teardown. */ }
      lease = null
    }
    if (committed || toolsConfirmed) await deleteResponses(oldResponseIds, principal, model)
    context.closed = true
    finishCalls(context)
    if (requests.get(context.id) === context) requests.delete(context.id)
  }
}

function onMessage(message) {
  if (!message || typeof message !== "object" || Array.isArray(message)) return
  if (message.type === "host_result") {
    const pending = calls.get(message.call)
    if (!pending) {
      const late = lateCalls.get(message.call)
      if (!late || late.id !== message.id) return
      forgetLate(message.call)
      if (message.ok === true) {
        const operation = late.method === "host.http.operation_open"
        const resource = operation ? message.result?.operation_id : message.result?.stream_id
        if (typeof resource === "string" && resource) {
          const method = operation ? "host.http.cancel" : "host.http.stream_close"
          const request = { host_callback_id: late.callbackId, [operation ? "operation_id" : "stream_id"]: resource }
          hostCall({ id: late.id }, method, request, { detached: true })
        }
      }
      return
    }
    if (pending.id !== message.id) return
    calls.delete(message.call)
    pending.context.calls.delete(message.call)
    pending.signal?.removeEventListener("abort", pending.onAbort)
    if (message.ok === true) pending.resolve(message.result)
    else pending.reject(new Error("Host callback failed"))
    return
  }
  if (message.type === "execute") {
    if (typeof message.id !== "string" || !message.id) return
    if (requests.has(message.id)) return
    const context = { id: message.id, callbackId: "", secrets: [], calls: new Set(), controller: new AbortController(), terminal: false, reader: null, ack: null, closed: false }
    requests.set(message.id, context)
    execute(message, context)
    return
  }
  const context = requests.get(message.id)
  if (message.type === "cancel") cancel(context)
  else if (message.type === "ack" && context?.ack) {
    const ack = context.ack
    context.ack = null
    ack.resolve()
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on("line", (line) => {
  try { onMessage(JSON.parse(line)) } catch { /* Invalid IPC is ignored. */ }
})
input.on("close", () => {
  for (const context of requests.values()) cancel(context)
})
send({ type: "ready", version: 1 })
