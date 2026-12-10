const PROTOCOLS = new Set(["chat", "responses", "anthropic"])

function checkProtocol(protocol) {
  if (!PROTOCOLS.has(protocol)) throw new TypeError(`Unsupported output protocol: ${protocol}`)
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value) throw new TypeError(`${name} must be a non-empty string`)
  return value
}

function textValue(value, name) {
  if (value === undefined || value === null) return ""
  if (typeof value !== "string") throw new TypeError(`${name} must be a string`)
  return value
}

function tokens(usage) {
  if (usage === undefined || usage === null) return undefined
  if (typeof usage !== "object" || Array.isArray(usage)) throw new TypeError("usage must be an object")
  const take = (names) => {
    const value = names.map((name) => usage[name]).find((entry) => entry !== undefined && entry !== null)
    if (value === undefined) return undefined
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid usage ${names[0]}`)
    return value
  }
  const input = take(["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"])
  const output = take(["output_tokens", "outputTokens", "completion_tokens", "completionTokens"])
  const cached = take(["cached_input_tokens", "cachedInputTokens", "cache_read_input_tokens"])
  const cacheWrite = take(["cache_write_input_tokens", "cacheWriteInputTokens", "cache_creation_input_tokens"])
  const reasoning = take(["reasoning_output_tokens", "reasoningOutputTokens"])
  let total = take(["total_tokens", "totalTokens"])
  if (total === undefined && input !== undefined && output !== undefined) {
    total = input + output
    if (!Number.isSafeInteger(total)) throw new TypeError("Invalid usage total_tokens")
  }
  return { input, output, total, cached, cacheWrite, reasoning }
}

function usageFor(protocol, usage) {
  const values = tokens(usage)
  if (!values) return undefined
  const result = {}
  if (values.input !== undefined) result[protocol === "chat" ? "prompt_tokens" : "input_tokens"] = values.input
  if (values.output !== undefined) result[protocol === "chat" ? "completion_tokens" : "output_tokens"] = values.output
  if (protocol !== "anthropic" && values.total !== undefined) result.total_tokens = values.total
  if (protocol === "anthropic") {
    if (values.cached !== undefined) result.cache_read_input_tokens = values.cached
    if (values.cacheWrite !== undefined) result.cache_creation_input_tokens = values.cacheWrite
  } else {
    if (values.cached !== undefined) result[protocol === "chat" ? "prompt_tokens_details" : "input_tokens_details"] = { cached_tokens: values.cached }
    if (values.reasoning !== undefined) result[protocol === "chat" ? "completion_tokens_details" : "output_tokens_details"] = { reasoning_tokens: values.reasoning }
  }
  return Object.keys(result).length ? result : undefined
}

function normalizeTool(call) {
  if (!call || typeof call !== "object" || Array.isArray(call)) throw new TypeError("Invalid tool call")
  const id = requiredString(call.id ?? call.callId, "tool call id")
  const name = requiredString(call.name, "tool call name")
  if (typeof call.arguments !== "string") throw new TypeError("tool call arguments must be a JSON string")
  return { id, name, arguments: call.arguments }
}

function toolInput(call) {
  let input
  try {
    input = JSON.parse(call.arguments)
  } catch {
    throw new TypeError("Anthropic tool call arguments must be valid JSON")
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Anthropic tool call arguments must be a JSON object")
  }
  return input
}

function toolList(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError("toolCalls must be an array")
  const calls = value.map(normalizeTool)
  if (new Set(calls.map((call) => call.id)).size !== calls.length) throw new TypeError("Duplicate tool call id")
  return calls
}

function errorDetails(value) {
  const error = value?.error ?? value
  const message = typeof error === "string" ? error : error?.message
  const code = typeof error?.code === "string" && error.code ? error.code : "server_error"
  const type = typeof error?.type === "string" && error.type ? error.type : "api_error"
  return { message: requiredString(message, "error message"), type, code }
}

// Upstream messages can echo request headers, account data, or provider internals,
// so a protocol error frame carries a fixed sentence plus the upstream status code.
function safeMessage(error) {
  const status = Number(error?.httpStatus ?? error?.status)
  if (error?.name === "AdaptError" || error?.name === "TypeError" || error?.name === "SessionError") {
    return typeof error?.message === "string" && error.message ? error.message : "Invalid request"
  }
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    return `Upstream request failed (HTTP ${status})`
  }
  return "Upstream request failed"
}

function jsonError(protocol, error) {
  const details = errorDetails(error)
  if (protocol === "anthropic") return { type: "error", error: { type: details.type, message: details.message } }
  return { error: { message: details.message, type: details.type, code: details.code, param: null } }
}

function responseMessage(id, text) {
  return {
    id: `${id}_message`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  }
}

function responseReasoning(id, reasoning) {
  return {
    id: `${id}_reasoning`, type: "reasoning", status: "completed",
    summary: [{ type: "summary_text", text: reasoning }],
  }
}

function responseTool(id, call, index) {
  return {
    id: `${id}_tool_${index}`, type: "function_call", status: "completed",
    call_id: call.id, name: call.name, arguments: call.arguments,
  }
}

function responseEnvelope(id, model, created, status, output, usage, error = null) {
  const response = { id, object: "response", created_at: created, status, model, output, error }
  const converted = usageFor("responses", usage)
  if (converted) response.usage = converted
  return response
}

function imageList(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError("images must be an array")
  return value.map((image) => {
    if (!image || typeof image !== "object" || Array.isArray(image)) throw new TypeError("Invalid image result")
    return { id: requiredString(image.id, "image id"), result: textValue(image.result, "image result"), revisedPrompt: textValue(image.revisedPrompt, "image revisedPrompt") }
  }).filter((image) => image.result)
}

function responseImage(id, image) {
  return { id: image.id || `${id}_image`, type: "image_generation_call", status: "completed", result: image.result }
}

function chatImageUrl(image) {
  return image.result.startsWith("data:") ? image.result : `data:image/png;base64,${image.result}`
}

/**
 * Encode a completed unified result or {error} as a JSON string.
 * Token fields are emitted only when known; input plus output can determine total.
 * @param {"chat"|"responses"|"anthropic"} protocol Output protocol.
 * @param {object} result Unified result with id, model, text, reasoning, toolCalls and usage.
 * @returns {string} One complete JSON document.
 */
export function encodeResponse(protocol, result) {
  checkProtocol(protocol)
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("Invalid result")
  if (result.error !== undefined) return JSON.stringify(jsonError(protocol, result.error))
  const id = requiredString(result.id, "response id")
  const model = requiredString(result.model, "model")
  const text = textValue(result.text, "text")
  const reasoning = textValue(result.reasoning, "reasoning")
  const calls = toolList(result.toolCalls)
  const images = imageList(result.images)
  const usage = usageFor(protocol, result.usage)
  const created = Math.floor(Date.now() / 1000)
  let body
  if (protocol === "chat") {
    const message = { role: "assistant", content: text || null }
    if (reasoning) message.reasoning_content = reasoning
    if (calls.length) message.tool_calls = calls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }))
    if (images.length) message.images = images.map((image) => ({ type: "image_url", image_url: { url: chatImageUrl(image) } }))
    body = { id, object: "chat.completion", created, model, choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : "stop" }] }
  } else if (protocol === "responses") {
    const output = []
    if (reasoning) output.push(responseReasoning(id, reasoning))
    if (text) output.push(responseMessage(id, text))
    calls.forEach((call, index) => output.push(responseTool(id, call, index)))
    images.forEach((image) => output.push(responseImage(id, image)))
    body = responseEnvelope(id, model, created, "completed", output, result.usage)
  } else {
    const content = []
    if (reasoning) content.push({ type: "thinking", thinking: reasoning })
    if (text) content.push({ type: "text", text })
    for (const call of calls) content.push({ type: "tool_use", id: call.id, name: call.name, input: toolInput(call) })
    for (const image of images) {
      const match = /^data:([^;,]+);base64,(.+)$/.exec(image.result)
      content.push({
        type: "image",
        source: match ? { type: "base64", media_type: match[1], data: match[2] } : { type: "base64", media_type: "image/png", data: image.result },
      })
    }
    body = { id, type: "message", role: "assistant", model, content, stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null }
  }
  if (usage && protocol !== "responses") body.usage = usage
  return JSON.stringify(body)
}

/**
 * Create a stateful stream encoder for the transport's unified events.
 * Each returned string is a complete CPA chat chunk or a complete SSE frame.
 * start() is called once, every transport event goes to event(), and end() is
 * valid only after completed or requires_action. A requires_action event needs
 * at least one tool call. error() ends a failed stream instead.
 * @param {"chat"|"responses"|"anthropic"} protocol Output protocol.
 * @param {{id: string, model: string}} options Stable response id and model.
 * @returns {{start: Function, event: Function, end: Function, error: Function}} Stream encoder.
 */
export function createStreamEncoder(protocol, options) {
  checkProtocol(protocol)
  const id = requiredString(options?.id, "response id")
  const model = requiredString(options?.model, "model")
  const created = Math.floor(Date.now() / 1000)
  const state = {
    started: false, terminal: null, closed: false, usage: undefined, text: "", reasoning: "",
    calls: [], images: [], responseItems: [], responseText: null, responseReasoning: null,
    sequence: 0, anthropicIndex: 0, anthropicBlock: null,
  }
  const checkOpen = () => {
    if (!state.started) throw new Error("Stream has not started")
    if (state.closed) throw new Error("Stream has already ended")
  }
  const chat = (delta, finish = null) => JSON.stringify({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  const responses = (type, data) => sse(type, { type, sequence_number: state.sequence++, ...data })
  const anthropic = (type, data) => sse(type, { type, ...data })
  const partialResponse = (status = "in_progress", error = null) => responseEnvelope(
    id, model, created, status, state.responseItems.map((entry) => entry.item), state.usage, error,
  )
  function closeAnthropicBlock(out) {
    if (!state.anthropicBlock) return
    out.push(anthropic("content_block_stop", { index: state.anthropicBlock.index }))
    state.anthropicBlock = null
  }
  function anthropicDelta(kind, delta, out) {
    if (state.anthropicBlock?.kind !== kind) {
      closeAnthropicBlock(out)
      const index = state.anthropicIndex++
      state.anthropicBlock = { kind, index }
      const content_block = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" }
      out.push(anthropic("content_block_start", { index, content_block }))
    }
    const index = state.anthropicBlock.index
    const content = kind === "text" ? { type: "text_delta", text: delta } : { type: "thinking_delta", thinking: delta }
    out.push(anthropic("content_block_delta", { index, delta: content }))
  }
  function responsesDelta(kind, delta, out) {
    const key = kind === "text" ? "responseText" : "responseReasoning"
    let entry = state[key]
    if (!entry) {
      const item = kind === "text"
        ? { id: `${id}_message`, type: "message", role: "assistant", status: "in_progress", content: [] }
        : { id: `${id}_reasoning`, type: "reasoning", status: "in_progress", summary: [] }
      entry = { kind, index: state.responseItems.length, item, value: "", done: false }
      state.responseItems.push(entry)
      state[key] = entry
      out.push(responses("response.output_item.added", { output_index: entry.index, item: structuredClone(item) }))
      if (kind === "text") {
        out.push(responses("response.content_part.added", { item_id: item.id, output_index: entry.index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }))
      } else {
        out.push(responses("response.reasoning_summary_part.added", { item_id: item.id, output_index: entry.index, summary_index: 0, part: { type: "summary_text", text: "" } }))
      }
    }
    entry.value += delta
    if (kind === "text") {
      out.push(responses("response.output_text.delta", { item_id: entry.item.id, output_index: entry.index, content_index: 0, delta, logprobs: [] }))
    } else {
      out.push(responses("response.reasoning_summary_text.delta", { item_id: entry.item.id, output_index: entry.index, summary_index: 0, delta }))
    }
  }
  function pushTool(value, out) {
    const call = normalizeTool(value)
    if (state.calls.some((previous) => previous.id === call.id)) throw new TypeError("Duplicate tool call id")
    if (protocol === "anthropic") toolInput(call)
    const index = state.calls.length
    state.calls.push(call)
    if (protocol === "chat") {
      out.push(chat({ tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }] }))
    } else if (protocol === "responses") {
      const item = responseTool(id, call, index)
      const output_index = state.responseItems.length
      const added = { ...item, status: "in_progress", arguments: "" }
      state.responseItems.push({ kind: "tool", index: output_index, item, done: true })
      out.push(responses("response.output_item.added", { output_index, item: added }))
      out.push(responses("response.function_call_arguments.delta", { item_id: item.id, output_index, delta: call.arguments }))
      out.push(responses("response.function_call_arguments.done", { item_id: item.id, output_index, arguments: call.arguments }))
      out.push(responses("response.output_item.done", { output_index, item }))
    } else {
      closeAnthropicBlock(out)
      const blockIndex = state.anthropicIndex++
      out.push(anthropic("content_block_start", { index: blockIndex, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } }))
      out.push(anthropic("content_block_delta", { index: blockIndex, delta: { type: "input_json_delta", partial_json: call.arguments } }))
      out.push(anthropic("content_block_stop", { index: blockIndex }))
    }
  }
  function pushImage(value, out) {
    const image = { id: requiredString(value.itemId ?? value.id, "image id"), result: textValue(value.result, "image result"), revisedPrompt: textValue(value.revisedPrompt, "image revisedPrompt") }
    if (!image.result) throw new TypeError("Completed image must carry a result")
    if (state.images.some((previous) => previous.id === image.id)) throw new TypeError("Duplicate image id")
    state.images.push(image)
    if (protocol === "chat") {
      out.push(chat({ images: [{ type: "image_url", image_url: { url: chatImageUrl(image) } }] }))
    } else if (protocol === "responses") {
      const item = responseImage(id, image)
      const output_index = state.responseItems.length
      state.responseItems.push({ kind: "image", index: output_index, item, done: true })
      out.push(responses("response.output_item.added", { output_index, item: { ...item, status: "in_progress", result: null } }))
      out.push(responses("response.output_item.done", { output_index, item }))
    } else {
      closeAnthropicBlock(out)
      const blockIndex = state.anthropicIndex++
      const match = /^data:([^;,]+);base64,(.+)$/.exec(image.result)
      const source = match ? { type: "base64", media_type: match[1], data: match[2] } : { type: "base64", media_type: "image/png", data: image.result }
      out.push(anthropic("content_block_start", { index: blockIndex, content_block: { type: "image", source: { type: "base64", media_type: "image/png", data: "" } } }))
      out.push(anthropic("content_block_delta", { index: blockIndex, delta: { type: "image_delta", source } }))
      out.push(anthropic("content_block_stop", { index: blockIndex }))
    }
  }
  function finishResponseItems(out) {
    for (const entry of state.responseItems) {
      if (entry.done) continue
      const { item, index, value } = entry
      item.status = "completed"
      if (entry.kind === "text") {
        const part = { type: "output_text", text: value, annotations: [] }
        item.content = [part]
        out.push(responses("response.output_text.done", { item_id: item.id, output_index: index, content_index: 0, text: value, logprobs: [] }))
        out.push(responses("response.content_part.done", { item_id: item.id, output_index: index, content_index: 0, part }))
      } else {
        const part = { type: "summary_text", text: value }
        item.summary = [part]
        out.push(responses("response.reasoning_summary_text.done", { item_id: item.id, output_index: index, summary_index: 0, text: value }))
        out.push(responses("response.reasoning_summary_part.done", { item_id: item.id, output_index: index, summary_index: 0, part }))
      }
      entry.done = true
      out.push(responses("response.output_item.done", { output_index: index, item }))
    }
  }
  function fail(error) {
    if (state.closed) throw new Error("Stream has already ended")
    const details = errorDetails(error)
    const message = safeMessage(error)
    state.closed = true
    if (protocol === "chat") return [JSON.stringify(jsonError(protocol, { ...details, message }))]
    if (protocol === "anthropic") return [anthropic("error", { error: { type: details.type, message } })]
    const failure = { code: details.code, message }
    return [
      responses("error", { code: details.code, message, param: null }),
      responses("response.failed", { response: partialResponse("failed", failure) }),
    ]
  }
  return {
    start() {
      if (state.started) throw new Error("Stream has already started")
      if (state.closed) throw new Error("Stream has already ended")
      state.started = true
      if (protocol === "chat") return [chat({ role: "assistant", content: "" })]
      if (protocol === "responses") return [
        responses("response.created", { response: partialResponse() }),
        responses("response.in_progress", { response: partialResponse() }),
      ]
      return [anthropic("message_start", { message: {
        id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: {},
      } })]
    },
    event(event) {
      checkOpen()
      if (!event || typeof event !== "object" || Array.isArray(event)) throw new TypeError("Invalid transport event")
      if (event.type === "error") return fail(event.error ?? event)
      if (state.terminal) throw new Error("Event after completion")
      const out = []
      switch (event.type) {
        case "thread":
          break
        case "text_delta":
        case "reasoning_delta": {
          const delta = textValue(event.delta, "delta")
          const kind = event.type === "text_delta" ? "text" : "reasoning"
          state[kind] += delta
          if (!delta) break
          if (protocol === "chat") out.push(chat(kind === "text" ? { content: delta } : { reasoning_content: delta }))
          else if (protocol === "responses") responsesDelta(kind, delta, out)
          else anthropicDelta(kind, delta, out)
          break
        }
        case "tool_call":
          pushTool(event, out)
          break
        case "image_completed":
          pushImage(event, out)
          break
        case "image_started":
        case "notification":
          break
        case "completed":
        case "requires_action":
          if (event.type === "requires_action" && !state.calls.length) throw new Error("requires_action needs a tool call")
          tokens(event.usage)
          state.usage = event.usage
          state.terminal = event.type
          break
        default:
          throw new TypeError(`Unknown transport event: ${event.type}`)
      }
      return out
    },
    end(result = {}) {
      checkOpen()
      if (!state.terminal) throw new Error("Stream has not completed")
      if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("Invalid final result")
      if (result.id !== undefined && result.id !== id) throw new Error("Final response id differs from stream")
      if (result.model !== undefined && result.model !== model) throw new Error("Final model differs from stream")
      for (const key of ["text", "reasoning"]) {
        if (result[key] !== undefined && textValue(result[key], key) !== state[key]) throw new Error(`Final ${key} differs from streamed deltas`)
      }
      if (result.toolCalls !== undefined && JSON.stringify(toolList(result.toolCalls)) !== JSON.stringify(state.calls)) {
        throw new Error("Final toolCalls differ from streamed calls")
      }
      if (result.images !== undefined && JSON.stringify(imageList(result.images)) !== JSON.stringify(state.images)) {
        throw new Error("Final images differ from streamed images")
      }
      if (result.usage !== undefined) {
        tokens(result.usage)
        state.usage = result.usage
      }
      const out = []
      if (protocol === "chat") {
        out.push(chat({}, state.calls.length ? "tool_calls" : "stop"))
        const usage = usageFor(protocol, state.usage)
        if (usage) out.push(JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage }))
      } else if (protocol === "responses") {
        finishResponseItems(out)
        out.push(responses("response.completed", { response: partialResponse("completed") }))
      } else {
        closeAnthropicBlock(out)
        const usage = usageFor(protocol, state.usage)
        const data = { delta: { stop_reason: state.calls.length ? "tool_use" : "end_turn", stop_sequence: null } }
        if (usage) data.usage = usage
        out.push(anthropic("message_delta", data))
        out.push(anthropic("message_stop", {}))
      }
      state.closed = true
      return out
    },
    error: fail,
  }
}
