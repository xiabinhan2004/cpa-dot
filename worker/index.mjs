import { createInterface } from "node:readline"
import { AeonChildSessionManager } from "../vendored/bridge/lib/aeon-client.mjs"
import { parseChatRequest, parseResponsesRequest, parseAnthropicRequest, executeProtocolRequest } from "../vendored/bridge/lib/translator.mjs"
import { makeHostFetch } from "./host-fetch.mjs"

const sessions = new AeonChildSessionManager({ maxStandby: 0 })
const requests = new Map()
const calls = new Map()
const lateCalls = new Map()
const LATE_CALL_LIMIT = 1024
const LATE_CALL_TTL_MS = 30_000
let nextCall = 0

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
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
  const n = Number(error?.httpStatus ?? error?.status)
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : 502
}

// CPA wraps every executor stream chunk for the OpenAI chat endpoint in its own `data:` frame
// (sdk/api/handlers/openai/openai_handlers.go WriteChunk), so chat SSE must reach it as bare JSON
// payloads. Responses and Anthropic endpoints forward raw SSE bytes and need the frames intact.
function chatStreamPayload(event) {
  const data = event
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trimStart())
    .join("\n")
    .trim()
  if (!data || data === "[DONE]") return ""
  JSON.parse(data)
  return data
}

function createChatSplitter() {
  let pending = ""
  return function split(bytes) {
    pending += Buffer.from(bytes).toString("utf8")
    const payloads = []
    let index = pending.search(/\r?\n\r?\n/)
    while (index >= 0) {
      const frame = pending.slice(0, index)
      pending = pending.slice(index).replace(/^\r?\n\r?\n/, "")
      const payload = chatStreamPayload(frame)
      if (payload) payloads.push(Buffer.from(payload, "utf8"))
      index = pending.search(/\r?\n\r?\n/)
    }
    return payloads
  }
}

function abortError() {
  return new DOMException("Request aborted", "AbortError")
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

function checkExecute(message) {
  if (typeof message.id !== "string" || !message.id) return "Invalid request id"
  if (!["chat", "responses", "anthropic"].includes(message.protocol)) return "Invalid protocol"
  if (typeof message.model !== "string" || !message.model.trim() || /^dot\//i.test(message.model)) return "Invalid model"
  if (!["chat", "responses", "anthropic"].includes(message.output)) return "Invalid output protocol"
  if (typeof message.stream !== "boolean") return "Invalid stream flag"
  if (!message.body || typeof message.body !== "object" || Array.isArray(message.body)) return "Invalid request body"
  if (typeof message.callbackId !== "string" || !message.callbackId) return "Missing host callback id"
  if (!message.credential || typeof message.credential.accessToken !== "string" || !message.credential.accessToken.trim()) return "Missing access token"
  return ""
}

async function execute(message, context) {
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
    }
    context.callbackId = message.callbackId
    context.secrets = Object.values(credential).filter((value) => value.length >= 4)
    const body = { ...message.body, model: message.model, stream: message.stream }
    const parse = { chat: parseChatRequest, responses: parseResponsesRequest, anthropic: parseAnthropicRequest }[message.protocol]
    const parsed = parse(body)
    const fetchImpl = makeHostFetch({
      callbackId: message.callbackId,
      signal: context.controller.signal,
      call: (method, request, options) => hostCall(context, method, request, options),
    })
    const response = await executeProtocolRequest(parsed, credential, {
      sessionManager: sessions,
      warmPool: false,
      fetchImpl,
      signal: context.controller.signal,
      preCommitTimeoutMs: 0,
    })
    if (context.controller.signal.aborted) throw abortError()
    const headers = {}
    for (const [name, value] of response.headers) {
      if (["authorization", "proxy-authorization", "cookie", "set-cookie"].includes(name.toLowerCase())) continue
      if (context.secrets.some((secret) => value.includes(secret))) continue
      if (name.toLowerCase() === "content-type" && message.output === "chat") {
        // CPA already owns the chat SSE framing; a text/event-stream header here would make it
        // advertise SSE while emitting re-wrapped `data:` frames around bare JSON payloads.
        headers[name] = ["application/json"]
        continue
      }
      headers[name] = [value]
    }
    send({ type: "headers", id: context.id, status: response.status, headers })
    const splitChat = message.stream && message.output === "chat" &&
      (response.headers.get("content-type") || "").includes("text/event-stream")
      ? createChatSplitter()
      : null
    if (response.body) {
      const reader = response.body.getReader()
      context.reader = reader
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (context.controller.signal.aborted) throw abortError()
          if (done) break
          const parts = splitChat ? splitChat(value) : [value]
          for (const part of parts) {
            const ack = waitAck(context)
            send({ type: "chunk", id: context.id, data: Buffer.from(part).toString("base64") })
            await ack
          }
        }
      } finally {
        context.reader = null
        reader.releaseLock()
      }
    }
    if (context.controller.signal.aborted) throw abortError()
    context.terminal = true
    send({ type: "end", id: context.id })
  } catch (error) {
    const aborted = context.controller.signal.aborted
    context.controller.abort()
    if (aborted || error?.name === "AbortError") failure(context, "Request cancelled", 499)
    else if (error?.message === "previous_response_id not found") failure(context, "previous_response_id not found", 404)
    else failure(context, "Upstream request failed", statusOf(error))
  } finally {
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
    const context = { id: message.id, callbackId: "", secrets: [], calls: new Set(), controller: new AbortController(), terminal: false, reader: null, ack: null }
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
