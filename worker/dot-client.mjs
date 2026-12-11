import { randomUUID } from "node:crypto"

const ENDPOINT = "https://codex-cloud-backend.chatgpt.com/grpc"
const SERVICE = "/oaiproto.codex_app_server_backend.ThreadService/"
const BUILTIN_TOOLS = new Set([
  "exec_command", "write_stdin", "apply_patch", "view_image", "list_mcp_resources",
  "list_mcp_resource_templates", "read_mcp_resource", "wait_for_environment", "clock__curr_time",
  "image_gen__imagegen", "message_user__request_user_input", "exec", "wait", "request_user_input_async",
  "send_message_to_user_async", "spawn_agent", "send_message", "wait_agent", "list_agents",
  "interrupt_agent", "followup_task", "shell", "shell_command", "local_shell", "update_plan",
  "request_user_input", "send_input", "close_agent", "resume_agent",
])
const RUN_KEYS = new Set([
  "model", "inputItems", "dynamicTools", "effort", "developerInstructions", "baseInstructions",
  "outputSchema", "serviceTier", "reasoningSummary", "modelContextWindow", "threadId",
])
const GRPC_HTTP = { 3: 400, 5: 404, 7: 403, 8: 429, 14: 503, 16: 401,
  INVALID_ARGUMENT: 400, NOT_FOUND: 404, PERMISSION_DENIED: 403, RESOURCE_EXHAUSTED: 429,
  UNAVAILABLE: 503, UNAUTHENTICATED: 401 }

export class DotError extends Error {
  constructor(message, { code, httpStatus } = {}) {
    super(message)
    this.name = "DotError"
    if (code !== undefined) this.code = code
    if (httpStatus !== undefined) this.httpStatus = httpStatus
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const abortError = () => new DOMException("Request aborted", "AbortError")

function needString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new DotError(`${name} must be a non-empty string`)
  return value
}

function checkKeys(value, keys, name) {
  if (!isObject(value)) throw new DotError(`${name} must be an object`)
  for (const key of Object.keys(value)) {
    if (!keys.has(key)) throw new DotError(`Unsupported ${name} field: ${key}`)
  }
}

function checkJson(value, name) {
  const active = new Set()
  function visit(item) {
    if (item === null || typeof item === "string" || typeof item === "boolean") return
    if (typeof item === "number" && Number.isFinite(item)) return
    if (typeof item !== "object" || active.has(item)) throw new DotError(`${name} must contain JSON values`)
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) {
      throw new DotError(`${name} must contain plain JSON objects`)
    }
    active.add(item)
    for (const entry of Array.isArray(item) ? item : Object.values(item)) visit(entry)
    active.delete(item)
  }
  visit(value)
}

function toolsToWire(tools) {
  if (tools === undefined) return undefined
  if (!Array.isArray(tools)) throw new DotError("dynamicTools must be an array")
  const names = new Set()
  return tools.map((tool) => {
    if (isObject(tool) && isObject(tool.namespace)) {
      checkKeys(tool, new Set(["namespace"]), "tool")
      const namespace = tool.namespace
      checkKeys(namespace, new Set(["name", "description", "tools"]), "tool.namespace")
      const namespaceName = needString(namespace.name, "tool namespace name")
      const values = namespace.tools?.values
      if (!Array.isArray(values) || !values.length) throw new DotError("tool namespace must contain tools")
      return {
        namespace: {
          name: namespaceName,
          description: typeof namespace.description === "string" ? namespace.description : "",
          tools: { values: values.map((child) => toolsToWire([child])[0]) },
        },
      }
    }
    checkKeys(tool, new Set(["name", "description", "parameters", "function"]), "tool")
    let spec = tool
    if ("function" in tool) {
      if (Object.keys(tool).length !== 1) throw new DotError("Unsupported fields beside tool.function")
      spec = tool.function
      checkKeys(spec, new Set(["name", "description", "inputSchema", "deferLoading"]), "tool.function")
    }
    const name = needString(spec.name, "tool name")
    if (BUILTIN_TOOLS.has(name)) throw new DotError(`Tool name conflicts with a cloud built-in: ${name}`)
    if (names.has(name)) throw new DotError(`Duplicate tool name: ${name}`)
    names.add(name)
    if (spec.description !== undefined && typeof spec.description !== "string") throw new DotError("tool description must be a string")
    const schema = spec.inputSchema ?? spec.parameters ?? { type: "object", properties: {} }
    if (!isObject(schema)) throw new DotError("tool parameters must be a JSON object")
    checkJson(schema, "tool parameters")
    if (spec.deferLoading !== undefined && typeof spec.deferLoading !== "boolean") throw new DotError("deferLoading must be a boolean")
    return { function: { name, description: spec.description ?? "", inputSchema: schema, ...(spec.deferLoading ? { deferLoading: true } : {}) } }
  })
}

function prepareRequest(request, continuing) {
  checkKeys(request, RUN_KEYS, "request")
  const model = needString(request.model, "model")
  if (!Array.isArray(request.inputItems) || request.inputItems.length === 0) throw new DotError("inputItems must be a non-empty array")
  if (!request.inputItems.every(isObject)) throw new DotError("inputItems must contain JSON objects")
  checkJson(request.inputItems, "inputItems")
  for (const key of ["effort", "developerInstructions", "baseInstructions", "serviceTier"]) {
    if (request[key] !== undefined && typeof request[key] !== "string") throw new DotError(`${key} must be a string`)
  }
  if (request.reasoningSummary !== undefined && typeof request.reasoningSummary !== "boolean") throw new DotError("reasoningSummary must be a boolean")
  if (request.modelContextWindow !== undefined && request.modelContextWindow !== null &&
      (!Number.isSafeInteger(request.modelContextWindow) || request.modelContextWindow < 32000)) {
    throw new DotError("modelContextWindow must be a safe integer of at least 32000")
  }
  if (request.outputSchema !== undefined) {
    if (!isObject(request.outputSchema)) throw new DotError("outputSchema must be an object")
    checkJson(request.outputSchema, "outputSchema")
  }
  if (!continuing && request.threadId !== undefined) throw new DotError("threadId is supported only by continue")
  if (continuing) {
    needString(request.threadId, "threadId")
    if (request.dynamicTools !== undefined || request.baseInstructions !== undefined) {
      throw new DotError("continue cannot change dynamicTools or baseInstructions on an existing thread")
    }
  }
  const dynamicTools = continuing ? undefined : toolsToWire(request.dynamicTools)
  const config = request.modelContextWindow
    ? { features: { flags: { apps: false } }, model_context_window: request.modelContextWindow }
    : { features: { flags: { apps: false } } }
  const prewarm = {
    ephemeral: true, threadSource: "aeon_child", model, deferredEnvironment: true,
    enableTokenUsageProjection: true, sandbox: "SANDBOX_MODE_DANGER_FULL_ACCESS",
    approvalPolicy: { string: "ASK_FOR_APPROVAL_STRING_NEVER" }, config,
    ...(request.developerInstructions !== undefined ? { developerInstructions: request.developerInstructions } : {}),
    ...(request.baseInstructions !== undefined ? { baseInstructions: request.baseInstructions } : {}),
    ...(request.serviceTier ? { serviceTier: { string: request.serviceTier } } : {}),
    ...(dynamicTools?.length ? { dynamicTools: { values: dynamicTools } } : {}),
  }
  const add = {
    clientUserMessageId: randomUUID(), model, effort: request.effort || "medium",
    input: { values: request.inputItems },
    ...(request.serviceTier ? { serviceTier: { string: request.serviceTier } } : {}),
    ...(request.reasoningSummary !== false ? { summary: { string: "REASONING_SUMMARY_STRING_AUTO" } } : {}),
    ...(request.outputSchema !== undefined ? { outputSchema: request.outputSchema } : {}),
    ...(continuing && request.developerInstructions !== undefined ? { developerInstructions: request.developerInstructions } : {}),
  }
  return { prewarm, add }
}

function outputItems(content) {
  if (typeof content === "string") return [{ inputText: { text: content } }]
  if (!Array.isArray(content)) throw new DotError("Tool content must be a string or an array of text/image parts")
  return content.map((part) => {
    if (!isObject(part)) throw new DotError("Invalid tool content part")
    if (part.type === "text" && typeof part.text === "string" && Object.keys(part).every((k) => k === "type" || k === "text")) {
      return { inputText: { text: part.text } }
    }
    if (part.type === "image" && isObject(part.source) && Object.keys(part).every((k) => k === "type" || k === "source")) {
      const source = part.source
      if (source.type === "url" && typeof source.url === "string" && Object.keys(source).every((k) => k === "type" || k === "url")) {
        return { inputImage: { imageUrl: source.url } }
      }
      if (source.type === "base64" && typeof source.media_type === "string" && typeof source.data === "string" &&
          Object.keys(source).every((k) => ["type", "media_type", "data"].includes(k))) {
        return { inputImage: { imageUrl: `data:${source.media_type};base64,${source.data}` } }
      }
    }
    throw new DotError("Unsupported tool content part")
  })
}

function resultRequest(threadId, result) {
  checkKeys(result, new Set(["requestId", "content", "success"]), "tool result")
  const requestId = needString(result.requestId, "requestId")
  if (result.success !== undefined && typeof result.success !== "boolean") throw new DotError("tool success must be a boolean")
  return {
    threadId, requestId,
    result: { dynamicToolCallResponse: { contentItems: { values: outputItems(result.content) }, success: result.success ?? true } },
  }
}

function jwtPayload(token) {
  if (typeof token !== "string") return {}
  const parts = token.split(".")
  if (parts.length < 2 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return {}
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    return isObject(payload) ? payload : {}
  } catch { return {} }
}

function validAccountId(value) {
  return typeof value === "string" && value.trim() && !/[\s@]/.test(value.trim()) &&
    !["codex-local", "codex-imported"].includes(value.trim()) ? value.trim() : ""
}

function requestId(value) {
  if (typeof value === "string" && value) return value
  if (isObject(value) && typeof value.string === "string" && value.string) return value.string
  if (isObject(value) && (typeof value.integer === "string" || Number.isSafeInteger(value.integer))) return String(value.integer)
  throw new DotError("Tool call has an invalid request id")
}

function raceAbort(promise, signal, onLate) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    let settled = false
    const abort = () => { settled = true; reject(abortError()) }
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve(promise).then((value) => {
      if (settled) { onLate?.(value); return }
      settled = true
      signal.removeEventListener("abort", abort)
      resolve(value)
    }, (error) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", abort)
      reject(error)
    })
  })
}

function closeBody(body) {
  if (body && !body.locked) Promise.resolve(body.cancel()).catch(() => {})
}

function delay(ms, signal) {
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve() }, ms)
    const abort = () => { clearTimeout(timer); reject(abortError()) }
    signal.addEventListener("abort", abort, { once: true })
  })
}

/**
 * Creates a Dot transport using an injected Fetch-compatible function.
 * run/continue/resume return async iterables; closing one releases Attach but leaves the cloud turn intact.
 */
export function createDotClient({ fetchImpl, credential } = {}) {
  if (typeof fetchImpl !== "function") throw new DotError("fetchImpl is required")
  if (!isObject(credential)) throw new DotError("credential is required")
  const accessToken = needString(credential.accessToken, "credential.accessToken")
  if (credential.accountId !== undefined && typeof credential.accountId !== "string") throw new DotError("credential.accountId must be a string")
  if (credential.idToken !== undefined && typeof credential.idToken !== "string") throw new DotError("credential.idToken must be a string")
  if (credential.isFedramp !== undefined && typeof credential.isFedramp !== "boolean") throw new DotError("credential.isFedramp must be a boolean")
  const accessPayload = jwtPayload(accessToken)
  const idPayload = jwtPayload(credential.idToken)
  const accessAuth = accessPayload["https://api.openai.com/auth"]
  const idAuth = idPayload["https://api.openai.com/auth"]
  const auth = isObject(accessAuth) ? accessAuth : isObject(idAuth) ? idAuth : {}
  const accountId = validAccountId(auth.chatgpt_account_id || accessPayload.account_id || idPayload.account_id) || validAccountId(credential.accountId)
  const fedramp = credential.isFedramp === true || auth.chatgpt_account_is_fedramp === true
  const secrets = [accessToken, credential.accountId, credential.idToken, accountId,
    ...[accessToken, credential.idToken].flatMap((token) => typeof token === "string" ? token.split(".").slice(1, 2) : []),
    JSON.stringify(accessPayload), JSON.stringify(idPayload),
  ].filter((x) => typeof x === "string" && x.length >= 4)
  secrets.sort((a, b) => b.length - a.length)
  const redact = (value) => secrets.reduce((text, secret) => text.split(secret).join("[redacted]"), String(value))
  const jwtPresent = Object.keys(accessPayload).length > 0 || Object.keys(idPayload).length > 0
  function upstreamError(error, fallback, status) {
    const message = typeof error === "string" ? error : error?.message || error?.detail || error?.error?.message || fallback
    const rawCode = isObject(error) ? error.code ?? error.error?.code : undefined
    const knownCode = Object.hasOwn(GRPC_HTTP, rawCode) ? rawCode : undefined
    const code = jwtPresent ? knownCode : typeof rawCode === "string" ? redact(rawCode) : rawCode
    return new DotError(jwtPresent && error ? "Dot upstream error" : redact(message), { code, httpStatus: status ?? GRPC_HTTP[knownCode] ?? 502 })
  }
  function headers(accept) {
    return {
      "Content-Type": "application/json", Accept: accept, Authorization: `Bearer ${accessToken}`,
      "X-OpenAI-Product-Sku": "codex", originator: "Codex Desktop",
      "User-Agent": "Codex Desktop/26.1201.41126 (Windows; x86_64)",
      ...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
      ...(fedramp ? { "X-OpenAI-Fedramp": "true" } : {}),
    }
  }
  async function fetchRpc(method, request, signal, accept) {
    if (signal.aborted) throw abortError()
    let res
    try {
      res = await raceAbort(fetchImpl(ENDPOINT, {
        method: "POST", headers: headers(accept), body: JSON.stringify({ method: SERVICE + method, request }), signal, redirect: "error",
      }), signal, (late) => closeBody(late?.body))
    } catch (error) {
      if (signal.aborted || error?.name === "AbortError") throw abortError()
      throw new DotError(jwtPresent ? `Dot ${method} transport failed` : `Dot ${method} transport failed: ${redact(error?.message || error)}`, { httpStatus: 502 })
    }
    if (!res || typeof res.ok !== "boolean" || !res.headers || typeof res.text !== "function") {
      closeBody(res?.body)
      throw new DotError(`Dot ${method} returned an invalid HTTP response`, { httpStatus: 502 })
    }
    if (!res.ok) {
      let text
      try { text = await raceAbort(res.text(), signal) } catch (error) {
        if (signal.aborted || error?.name === "AbortError") throw abortError()
        throw new DotError(`Dot ${method} failed (HTTP ${res.status}); response body unreadable`, { httpStatus: res.status })
      }
      let parsed
      try { parsed = JSON.parse(text) } catch { parsed = text }
      throw upstreamError(parsed, `Dot ${method} failed (HTTP ${res.status})`, res.status)
    }
    return res
  }
  async function unary(method, request, signal) {
    const res = await fetchRpc(method, request, signal, "application/json")
    let text
    try { text = await raceAbort(res.text(), signal) } catch (error) {
      if (signal.aborted || error?.name === "AbortError") throw abortError()
      throw new DotError(jwtPresent ? `Dot ${method} response body failed` : `Dot ${method} response body failed: ${redact(error?.message || error)}`, { httpStatus: 502 })
    }
    let data
    try { data = JSON.parse(text) } catch { throw new DotError(`Dot ${method} returned invalid JSON`, { httpStatus: 502 }) }
    if (!isObject(data)) throw new DotError(`Dot ${method} returned a non-object response`, { httpStatus: 502 })
    if (data.error) throw upstreamError(data.error, `Dot ${method} failed`)
    if (data.code !== undefined && data.code !== null && data.code !== 0 && data.code !== "OK") throw upstreamError(data, `Dot ${method} failed`)
    return data
  }
  async function attach(threadId, signal) {
    const res = await fetchRpc("Attach", { threadId }, signal, "application/x-ndjson")
    const type = (res.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase()
    if (type !== "application/x-ndjson" || !res.body || typeof res.body.getReader !== "function") {
      closeBody(res.body)
      throw new DotError("Dot Attach expected an NDJSON response body", { httpStatus: 502 })
    }
    return res.body
  }
  async function* envelopes(body, signal) {
    const reader = body.getReader()
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let buffer = ""
    const abort = () => { Promise.resolve(reader.cancel()).catch(() => {}) }
    signal.addEventListener("abort", abort, { once: true })
    try {
      while (true) {
        const { value, done } = await raceAbort(reader.read(), signal)
        if (signal.aborted) throw abortError()
        try { buffer += done ? decoder.decode() : decoder.decode(value, { stream: true }) }
        catch { throw new DotError("Invalid UTF-8 in Dot Attach stream", { httpStatus: 502 }) }
        let newline
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line) {
            let value
            try { value = JSON.parse(line) } catch { throw new DotError("Invalid NDJSON in Dot Attach stream", { httpStatus: 502 }) }
            yield value
          }
        }
        if (buffer.length > 32 * 1024 * 1024) throw new DotError("Dot Attach line is too long", { httpStatus: 502 })
        if (done) {
          if (buffer.trim()) {
            let value
            try { value = JSON.parse(buffer.trim()) } catch { throw new DotError("Invalid NDJSON in Dot Attach stream", { httpStatus: 502 }) }
            yield value
          }
          return
        }
      }
    } finally {
      signal.removeEventListener("abort", abort)
      Promise.resolve(reader.cancel()).catch(() => {})
      reader.releaseLock()
    }
  }
  /** Reattach only before visible output; replayed deltas have no stable sequence IDs. */
  const MAX_REATTACH = 5
  async function* processStream(body, threadId, turnId, answered, signal) {
    let usage = null
    let contextWindow = null
    const messageText = new Map()
    const seenCalls = new Map()
    const images = new Map()
    const completedItems = new Set()
    let index = 0
    let reattaches = 0
    let emptyEofRetried = false
    let emittedOutput = false
    yield { type: "thread", threadId, turnId }
    let current = body
    let finished = false
    while (!finished) {
      let retry = false
      try {
        for await (const frame of envelopes(current, signal)) {
      if (!isObject(frame)) throw new DotError("Invalid Dot stream envelope", { httpStatus: 502 })
      if (frame.error) throw upstreamError(frame.error, "Dot stream error")
      if (frame.result?.error) throw upstreamError(frame.result.error, "Dot stream error")
      const server = frame.result?.serverRequest
      if (server) {
        if (!isObject(server) || Object.keys(server).length !== 1 || !server.itemToolCall) throw new DotError("Unsupported Dot server request", { httpStatus: 502 })
        const item = server.itemToolCall
        const p = item.params
        if (!isObject(p)) throw new DotError("Invalid Dot tool call", { httpStatus: 502 })
        if ((p.threadId && p.threadId !== threadId) || (p.turnId && p.turnId !== turnId)) continue
        if (p.turnId !== turnId) throw new DotError("Dot tool call is missing turnId", { httpStatus: 502 })
        const id = requestId(item.id)
        if (answered.has(id)) continue
        const name = needString(p.tool, "tool call name")
        const callId = needString(p.callId ?? id, "tool call id")
        const args = typeof p.arguments === "string" ? p.arguments : JSON.stringify(p.arguments ?? {})
        try { JSON.parse(args) } catch { throw new DotError("Dot tool call arguments are invalid JSON", { httpStatus: 502 }) }
        const signature = JSON.stringify([callId, name, p.namespace ?? "", args])
        if (seenCalls.has(id)) {
          if (seenCalls.get(id) !== signature) throw new DotError("Dot reused a tool request id with different content", { httpStatus: 502 })
          continue
        }
        seenCalls.set(id, signature)
        emittedOutput = true
        yield { type: "tool_call", id: callId, callId, name, arguments: args, requestId: id,
          threadId, turnId, namespace: p.namespace ?? "", index: index++, ...(usage === null ? {} : { usage }) }
        continue
      }
      const notification = frame.result?.notification
      if (!isObject(notification) || Object.keys(notification).length !== 1) throw new DotError("Unsupported Dot stream envelope", { httpStatus: 502 })
      const [name, payload] = Object.entries(notification)[0]
      if (!isObject(payload) || !isObject(payload.params)) throw new DotError(`Invalid Dot notification: ${name}`, { httpStatus: 502 })
      const p = payload.params
      const eventTurn = p.turnId ?? p.turn?.id
      if ((p.threadId && p.threadId !== threadId) || (eventTurn && eventTurn !== turnId)) continue
      if (["turnStarted", "turnCompleted", "itemStarted", "itemCompleted", "itemAgentMessageDelta", "itemReasoningTextDelta", "itemReasoningSummaryTextDelta"].includes(name) && eventTurn !== turnId) {
        throw new DotError(`Dot ${name} is missing turnId`, { httpStatus: 502 })
      }
      if (name === "threadTokenUsageUpdated" && !eventTurn && p.threadId !== threadId) {
        throw new DotError("Dot token usage is missing its threadId and turnId", { httpStatus: 502 })
      }
      if (name === "error") {
        if (p.willRetry === true) {
          if (emittedOutput) throw new DotError("Dot requested reconnect after output; replay is ambiguous", { httpStatus: 502 })
          retry = true
          break
        }
        throw upstreamError(p.error ?? p, "Dot turn error")
      }
      if (name === "itemAgentMessageDelta") {
        if (typeof p.delta !== "string" || typeof p.itemId !== "string" || !p.itemId) throw new DotError("Invalid Dot text delta", { httpStatus: 502 })
        if (completedItems.has(p.itemId)) continue
        messageText.set(p.itemId, (messageText.get(p.itemId) ?? "") + p.delta)
        if (p.delta) emittedOutput = true
        yield { type: "text_delta", delta: p.delta, itemId: p.itemId }
      } else if (name === "itemReasoningTextDelta" || name === "itemReasoningSummaryTextDelta") {
        if (typeof p.delta !== "string") throw new DotError("Invalid Dot reasoning delta", { httpStatus: 502 })
        if (p.delta) emittedOutput = true
        yield { type: "reasoning_delta", delta: p.delta, itemId: p.itemId ?? "", kind: name === "itemReasoningTextDelta" ? "text" : "summary" }
      } else if (name === "itemStarted" && p.item?.imageGeneration) {
        const image = p.item.imageGeneration
        const itemId = typeof image.id === "string" ? image.id : ""
        if (itemId) images.set(itemId, { id: itemId, result: "", revisedPrompt: "" })
        yield { type: "image_started", itemId, status: image.status ?? "in_progress" }
      } else if (name === "itemCompleted" && p.item?.imageGeneration) {
        const image = p.item.imageGeneration
        const itemId = typeof image.id === "string" ? image.id : ""
        const result = typeof image.result === "string" ? image.result : ""
        const revisedPrompt = String(image.revisedPrompt ?? image.revised_prompt ?? "")
        images.set(itemId, { id: itemId, result, revisedPrompt })
        emittedOutput = true
        yield { type: "image_completed", itemId, status: image.status ?? (result ? "completed" : "failed"), result, revisedPrompt }
      } else if (name === "itemCompleted" && p.item?.agentMessage) {
        const message = p.item.agentMessage
        if (typeof message.id !== "string" || !message.id || typeof message.text !== "string") throw new DotError("Invalid Dot completed message", { httpStatus: 502 })
        if (completedItems.has(message.id)) continue
        completedItems.add(message.id)
        if (messageText.has(message.id)) {
          if (messageText.get(message.id) !== message.text) throw new DotError("Dot completed message conflicts with text deltas", { httpStatus: 502 })
        } else {
          messageText.set(message.id, message.text)
          if (message.text) emittedOutput = true
          yield { type: "text_delta", delta: message.text, itemId: message.id }
        }
      } else if (name === "threadTokenUsageUpdated") {
        if (!isObject(p.tokenUsage?.last)) throw new DotError("Invalid Dot token usage", { httpStatus: 502 })
        const window = Number(p.tokenUsage?.modelContextWindow ?? 0)
        if (Number.isSafeInteger(window) && window > 0) contextWindow = window
        usage = p.tokenUsage.last
      } else if (name === "turnCompleted") {
        if (!isObject(p.turn) || p.turn.status !== "TURN_STATUS_COMPLETED" || p.turn.error) {
          throw upstreamError(p.turn?.error, `Dot turn ended with status ${p.turn?.status ?? "missing"}`)
        }
        yield { type: "completed", threadId, turnId, usage, contextWindow, images: [...images.values()] }
        finished = true
        break
      } else {
        yield { type: "notification", name, params: p }
      }
        }
      } catch (error) {
        if (signal.aborted) throw abortError()
        // A retryable turn error tears down the stream, so the reconnect itself surfaces
        // as a transport failure. Treat that as retryable only when a retry was requested.
        if (!retry) throw error
      }
      if (finished) break
      if (!retry) {
        if (signal.aborted) throw abortError()
        if (emittedOutput || emptyEofRetried) throw new DotError("Dot Attach ended before turn completion", { httpStatus: 502 })
        emptyEofRetried = true
      }
      if (reattaches >= MAX_REATTACH) throw new DotError("Dot Attach reconnect limit reached", { httpStatus: 502 })
      reattaches += 1
      closeBody(current)
      await delay(Math.min(250 * 2 ** (reattaches - 1), 4000), signal)
      current = await attach(threadId, signal)
    }
  }
  async function* run(request, { signal } = {}, continuing = false) {
    const { prewarm, add } = prepareRequest(request, continuing)
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener("abort", abort, { once: true })
    let body
    try {
      let threadId
      if (continuing) {
        threadId = request.threadId
        await unary("Resume", { threadId, wait: true, sharedAccess: false }, controller.signal)
      } else {
        const warmed = await unary("Prewarm", prewarm, controller.signal)
        threadId = needString(warmed.thread?.id, "Prewarm thread.id")
      }
      body = await attach(threadId, controller.signal)
      const added = await unary("AddUserMessage", { threadId, ...add }, controller.signal)
      const turnId = needString(added.turn?.id, "AddUserMessage turn.id")
      const admission = added.admissionOutcome
      if (admission !== undefined && admission !== "ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED") {
        throw new DotError(`Unsupported AddUserMessage admission outcome: ${admission}`, { httpStatus: 502 })
      }
      yield* processStream(body, threadId, turnId, new Set(), controller.signal)
    } finally {
      signal?.removeEventListener("abort", abort)
      controller.abort()
      closeBody(body)
    }
  }
  async function respondTool(request, { signal } = {}) {
    checkKeys(request, new Set(["threadId", "requestId", "content", "success"]), "tool response")
    const threadId = needString(request.threadId, "threadId")
    const { requestId: id, content, success } = request
    const result = resultRequest(threadId, { requestId: id, content, ...(success === undefined ? {} : { success }) })
    return unary("RespondServerRequest", result, signal ?? new AbortController().signal)
  }
  async function* resume(request, { signal } = {}) {
    checkKeys(request, new Set(["threadId", "turnId", "toolResults"]), "resume request")
    const threadId = needString(request.threadId, "threadId")
    const turnId = needString(request.turnId, "turnId")
    if (!Array.isArray(request.toolResults) || !request.toolResults.length) throw new DotError("toolResults must be a non-empty array")
    const results = request.toolResults.map((result) => resultRequest(threadId, result))
    const answered = new Set(results.map((result) => result.requestId))
    if (answered.size !== results.length) throw new DotError("Duplicate tool result requestId")
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    else signal?.addEventListener("abort", abort, { once: true })
    let body
    try {
      body = await attach(threadId, controller.signal)
      for (const result of results) await unary("RespondServerRequest", result, controller.signal)
      yield* processStream(body, threadId, turnId, answered, controller.signal)
    } finally {
      signal?.removeEventListener("abort", abort)
      controller.abort()
      closeBody(body)
    }
  }
  return { run: (request, options) => run(request, options), continue: (request, options) => run(request, options, true), resume, respondTool }
}
