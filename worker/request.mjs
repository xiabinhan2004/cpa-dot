/**
 * Normalize OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages
 * inputs without depending on a transport. All outputs are detached JSON data.
 *
 * Messages have { role, content, name?, id?, extra? }. Content is an ordered
 * array of text, image, tool_call, and tool_result blocks. Tool calls use a
 * JSON-encoded arguments string; freeform (custom) tool calls carry
 * argumentsKind "text". Tool results contain ordered text/image blocks.
 * Unknown JSON fields are retained in extra and in the complete raw snapshot.
 * Consumers must explicitly handle or reject fields retained in extra.
 */

function invalid(path, message) {
  throw new TypeError(`${path}: ${message}`)
}

function object(value, path) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(path, "expected an object")
  return value
}

function string(value, path, nonempty = false) {
  if (typeof value !== "string" || (nonempty && !value.trim())) invalid(path, nonempty ? "expected a non-empty string" : "expected a string")
  return value
}

function boolean(value, path) {
  if (typeof value !== "boolean") invalid(path, "expected a boolean")
  return value
}

function array(value, path) {
  if (!Array.isArray(value)) invalid(path, "expected an array")
  return value
}

function jsonCopy(value, path, ancestors = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "object") invalid(path, "expected a JSON value")
  if (ancestors.has(value)) invalid(path, "cyclic values are not JSON")
  const proto = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) invalid(path, "expected a plain JSON object")
  ancestors.add(value)
  let result
  if (Array.isArray(value)) {
    result = Array.from({ length: value.length }, (_, index) => {
      if (!Object.hasOwn(value, index)) invalid(`${path}[${index}]`, "sparse arrays are not JSON")
      return jsonCopy(value[index], `${path}[${index}]`, ancestors)
    })
  } else {
    result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonCopy(item, `${path}.${key}`, ancestors)]))
  }
  ancestors.delete(value)
  return result
}

function extras(value, keys) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
}

function withExtra(target, extra) {
  if (Object.keys(extra).length) target.extra = extra
  return target
}

function optionalString(value, path, nonempty = false) {
  return value == null ? null : string(value, path, nonempty)
}

function rejectPresent(value, names, path) {
  for (const name of names) {
    if (value[name] != null) invalid(`${path}.${name}`, "unsupported variant")
  }
}

function imageSource(url, path) {
  string(url, path, true)
  if (url.startsWith("data:")) {
    const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(url)
    if (!match) invalid(path, "unsupported image data URL; expected base64 PNG, JPEG, GIF, or WebP")
    return base64Source(match[1].toLowerCase(), match[2], path)
  }
  let parsed
  try { parsed = new URL(url) } catch { invalid(path, "expected an HTTP(S) image URL or supported data URL") }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") invalid(path, "expected an HTTP(S) image URL")
  return { type: "url", url }
}

function base64Source(mediaType, data, path) {
  if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mediaType)) invalid(path, "unsupported image media type")
  if (typeof data !== "string" || !data || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    invalid(path, "expected non-empty padded base64 image data")
  }
  return { type: "base64", media_type: mediaType, data }
}

function imageBlock(part, protocol, path) {
  let source
  let detail
  let extra
  if (protocol === "chat") {
    const image = object(part.image_url, `${path}.image_url`)
    source = imageSource(image.url, `${path}.image_url.url`)
    detail = image.detail
    extra = extras(part, ["type", "image_url"])
    const nested = extras(image, ["url", "detail"])
    if (Object.keys(nested).length) extra.image_url = nested
  } else if (protocol === "responses") {
    rejectPresent(part, ["file_id"], path)
    source = imageSource(part.image_url, `${path}.image_url`)
    detail = part.detail
    extra = extras(part, ["type", "image_url", "detail"])
  } else {
    const input = object(part.source, `${path}.source`)
    if (input.type === "base64") {
      source = base64Source(string(input.media_type, `${path}.source.media_type`, true), input.data, `${path}.source.data`)
      extra = extras(part, ["type", "source"])
      const nested = extras(input, ["type", "media_type", "data"])
      if (Object.keys(nested).length) extra.source = nested
    } else if (input.type === "url") {
      source = imageSource(input.url, `${path}.source.url`)
      extra = extras(part, ["type", "source"])
      const nested = extras(input, ["type", "url"])
      if (Object.keys(nested).length) extra.source = nested
    } else invalid(`${path}.source.type`, "unsupported image source")
  }
  const result = { type: "image", source }
  if (detail != null) {
    if (!["auto", "low", "high"].includes(detail)) invalid(`${path}.detail`, "unsupported image detail")
    result.detail = detail
  }
  return withExtra(result, extra)
}

function textBlock(part) {
  return withExtra({ type: "text", text: part.text }, extras(part, ["type", "text"]))
}

function content(value, protocol, path, allowed) {
  if (typeof value === "string") return [{ type: "text", text: value }]
  return array(value, path).map((value, index) => {
    const itemPath = `${path}[${index}]`
    const part = object(value, itemPath)
    const textTypes = protocol === "responses" ? ["input_text", "output_text"] : ["text"]
    const imageType = protocol === "chat" ? "image_url" : protocol === "responses" ? "input_image" : "image"
    if (textTypes.includes(part.type)) {
      if (!allowed.includes("text")) invalid(`${itemPath}.type`, "text is not supported here")
      string(part.text, `${itemPath}.text`)
      return textBlock(part)
    }
    if (part.type === imageType) {
      if (!allowed.includes("image")) invalid(`${itemPath}.type`, "images are not supported here")
      return imageBlock(part, protocol, itemPath)
    }
    if (protocol === "anthropic" && part.type === "tool_use" && allowed.includes("tool_call")) {
      const id = string(part.id, `${itemPath}.id`, true)
      const name = string(part.name, `${itemPath}.name`, true)
      const input = object(part.input, `${itemPath}.input`)
      return withExtra({ type: "tool_call", id, name, arguments: JSON.stringify(input) }, extras(part, ["type", "id", "name", "input"]))
    }
    if (protocol === "anthropic" && part.type === "tool_result" && allowed.includes("tool_result")) {
      const id = string(part.tool_use_id, `${itemPath}.tool_use_id`, true)
      const result = {
        type: "tool_result",
        tool_call_id: id,
        content: part.content == null ? [] : content(part.content, protocol, `${itemPath}.content`, ["text", "image"]),
      }
      if (part.is_error != null) result.is_error = boolean(part.is_error, `${itemPath}.is_error`)
      return withExtra(result, extras(part, ["type", "tool_use_id", "content", "is_error"]))
    }
    invalid(`${itemPath}.type`, `unsupported ${protocol} content type or role`)
  })
}

function chatMessages(body) {
  return array(body.messages, "request.messages").map((value, index) => {
    const path = `request.messages[${index}]`
    const msg = object(value, path)
    const role = msg.role
    if (!["system", "developer", "user", "assistant", "tool"].includes(role)) invalid(`${path}.role`, "unsupported chat role")
    rejectPresent(msg, ["audio", "function_call"], path)
    if (role !== "assistant" && msg.tool_calls != null) invalid(`${path}.tool_calls`, "tool calls require the assistant role")
    let blocks
    if (role === "tool") {
      const id = string(msg.tool_call_id, `${path}.tool_call_id`, true)
      blocks = [{ type: "tool_result", tool_call_id: id, content: content(msg.content, "chat", `${path}.content`, ["text"]) }]
    } else {
      if (msg.tool_call_id != null) invalid(`${path}.tool_call_id`, "tool_call_id requires the tool role")
      const calls = msg.tool_calls == null ? [] : array(msg.tool_calls, `${path}.tool_calls`)
      if (msg.content == null) {
        if (role !== "assistant" || calls.length === 0) invalid(`${path}.content`, "content is required unless the assistant has tool calls")
        blocks = []
      } else blocks = content(msg.content, "chat", `${path}.content`, role === "user" ? ["text", "image"] : ["text"])
      for (const [callIndex, value] of calls.entries()) {
        const callPath = `${path}.tool_calls[${callIndex}]`
        const call = object(value, callPath)
        if (call.type !== "function") invalid(`${callPath}.type`, "unsupported tool call type")
        const fn = object(call.function, `${callPath}.function`)
        const block = { type: "tool_call", id: string(call.id, `${callPath}.id`, true), name: string(fn.name, `${callPath}.function.name`, true), arguments: string(fn.arguments, `${callPath}.function.arguments`) }
        const extra = extras(call, ["id", "type", "function"])
        const nested = extras(fn, ["name", "arguments"])
        if (Object.keys(nested).length) extra.function = nested
        blocks.push(withExtra(block, extra))
      }
    }
    const result = { role, content: blocks }
    if (msg.name != null) result.name = string(msg.name, `${path}.name`, true)
    return withExtra(result, extras(msg, ["role", "content", "name", "tool_call_id", "tool_calls", "audio", "function_call"]))
  })
}

function responsesMessages(body) {
  const messages = []
  if (body.instructions != null) messages.push({ role: "developer", content: [{ type: "text", text: string(body.instructions, "request.instructions") }] })
  if (typeof body.input === "string") {
    messages.push({ role: "user", content: [{ type: "text", text: body.input }] })
    return messages
  }
  for (const [index, value] of array(body.input, "request.input").entries()) {
    const path = `request.input[${index}]`
    const item = object(value, path)
    const type = item.type ?? "message"
    if (type === "message") {
      if (!["system", "developer", "user", "assistant"].includes(item.role)) invalid(`${path}.role`, "unsupported Responses message role")
      const blocks = content(item.content, "responses", `${path}.content`, item.role === "user" ? ["text", "image"] : ["text"])
      const result = { role: item.role, content: blocks }
      if (item.id != null) result.id = string(item.id, `${path}.id`, true)
      messages.push(withExtra(result, extras(item, ["type", "role", "content", "id"])))
    } else if (type === "function_call") {
      const block = {
        type: "tool_call",
        id: string(item.call_id, `${path}.call_id`, true),
        name: string(item.name, `${path}.name`, true),
        arguments: string(item.arguments, `${path}.arguments`),
      }
      if (item.id != null) block.item_id = string(item.id, `${path}.id`, true)
      messages.push({ role: "assistant", content: [withExtra(block, extras(item, ["type", "call_id", "name", "arguments", "id"]))] })
    } else if (type === "custom_tool_call") {
      const block = {
        type: "tool_call",
        id: string(item.call_id, `${path}.call_id`, true),
        name: string(item.name, `${path}.name`, true),
        arguments: string(item.input, `${path}.input`),
        argumentsKind: "text",
      }
      if (item.id != null) block.item_id = string(item.id, `${path}.id`, true)
      messages.push({ role: "assistant", content: [withExtra(block, extras(item, ["type", "call_id", "name", "input", "id"]))] })
    } else if (type === "function_call_output") {
      const result = {
        type: "tool_result",
        tool_call_id: string(item.call_id, `${path}.call_id`, true),
        content: content(item.output, "responses", `${path}.output`, ["text", "image"]),
      }
      if (item.id != null) result.item_id = string(item.id, `${path}.id`, true)
      messages.push({ role: "tool", content: [withExtra(result, extras(item, ["type", "call_id", "output", "id"]))] })
    } else if (type === "custom_tool_call_output") {
      const result = {
        type: "tool_result",
        tool_call_id: string(item.call_id, `${path}.call_id`, true),
        content: content(item.output, "responses", `${path}.output`, ["text", "image"]),
      }
      if (item.id != null) result.item_id = string(item.id, `${path}.id`, true)
      messages.push({ role: "tool", content: [withExtra(result, extras(item, ["type", "call_id", "output", "id"]))] })
    } else if (type === "additional_tools") {
      continue
    } else if (type === "image_generation_call") {
      continue
    } else invalid(`${path}.type`, "unsupported Responses input item")
  }
  return messages
}

function anthropicMessages(body) {
  const messages = []
  if (body.system != null) messages.push({ role: "system", content: content(body.system, "anthropic", "request.system", ["text"]) })
  for (const [index, value] of array(body.messages, "request.messages").entries()) {
    const path = `request.messages[${index}]`
    const msg = object(value, path)
    if (!["user", "assistant"].includes(msg.role)) invalid(`${path}.role`, "unsupported Anthropic message role")
    const allowed = msg.role === "user" ? ["text", "image", "tool_result"] : ["text", "tool_call"]
    messages.push(withExtra({ role: msg.role, content: content(msg.content, "anthropic", `${path}.content`, allowed) }, extras(msg, ["role", "content"])))
  }
  return messages
}

function toolParameters(tool, path, protocol) {
  const schema = protocol === "anthropic"
    ? (tool.input_schema ?? tool.parameters)
    : (tool.parameters ?? tool.input_schema)
  if (schema == null && protocol === "anthropic" && tool.type !== "custom") {
    invalid(`${path}.input_schema`, "Anthropic tools require an input_schema object")
  }
  return schema == null ? undefined : object(schema, `${path}.${protocol === "anthropic" ? "input_schema" : "parameters"}`)
}

function tools(body, protocol) {
  const collected = []
  if (Array.isArray(body.tools)) collected.push(...body.tools)
  if (protocol === "responses" && Array.isArray(body.input)) {
    for (const item of body.input) {
      if (item && item.type === "additional_tools" && Array.isArray(item.tools)) collected.push(...item.tools)
    }
  }
  if (body.tools != null && !Array.isArray(body.tools)) invalid("request.tools", "expected an array")
  return collected.map((value, index) => {
    const path = `request.tools[${index}]`
    const tool = object(value, path)
    if (protocol === "chat") {
      if (tool.type !== "function") invalid(`${path}.type`, "unsupported tool type")
      const fn = object(tool.function, `${path}.function`)
      const extra = extras(tool, ["type", "function"])
      const nested = extras(fn, ["name", "description", "parameters", "strict"])
      if (Object.keys(nested).length) extra.function = nested
      const result = { type: "function", name: string(fn.name, `${path}.function.name`, true) }
      if (fn.description != null) result.description = string(fn.description, `${path}.function.description`)
      if (fn.parameters != null) result.parameters = object(fn.parameters, `${path}.function.parameters`)
      if (fn.strict != null) result.strict = boolean(fn.strict, `${path}.function.strict`)
      return withExtra(result, extra)
    }
    if (tool.type === "image_generation") {
      const result = { type: "image_generation" }
      for (const key of ["size", "quality", "background", "output_format"]) {
        if (tool[key] != null) result[key] = string(tool[key], `${path}.${key}`)
      }
      return withExtra(result, extras(tool, ["type", "size", "quality", "background", "output_format"]))
    }
    if (tool.type === "namespace") {
      const children = array(tool.tools, `${path}.tools`).map((child, childIndex) => {
        const childPath = `${path}.tools[${childIndex}]`
        return normalizeNamedTool(child, childPath, protocol)
      })
      return withExtra({ type: "namespace", name: string(tool.name, `${path}.name`, true), tools: children },
        extras(tool, ["type", "name", "tools", "description"]))
    }
    if (tool.type === "custom") {
      const result = { type: "custom", name: string(tool.name, `${path}.name`, true) }
      if (tool.description != null) result.description = string(tool.description, `${path}.description`)
      const parameters = toolParameters(tool, path, protocol)
      if (parameters != null) result.parameters = parameters
      if (tool.format != null) result.format = jsonCopy(object(tool.format, `${path}.format`), `${path}.format`)
      return withExtra(result, extras(tool, ["type", "name", "description", "parameters", "input_schema", "format"]))
    }
    if (protocol === "responses" && tool.type !== "function") invalid(`${path}.type`, "unsupported tool type")
    if (protocol === "anthropic" && tool.type != null && tool.type !== "custom") invalid(`${path}.type`, "unsupported tool type")
    return normalizeNamedTool(tool, path, protocol)
  })
}

function normalizeNamedTool(tool, path, protocol) {
  object(tool, path)
  const result = { type: "function", name: string(tool.name, `${path}.name`, true) }
  if (tool.description != null) result.description = string(tool.description, `${path}.description`)
  const parameters = toolParameters(tool, path, protocol)
  if (parameters != null) result.parameters = parameters
  if (tool.strict != null) result.strict = boolean(tool.strict, `${path}.strict`)
  if (tool.defer_loading != null) result.defer_loading = boolean(tool.defer_loading, `${path}.defer_loading`)
  return withExtra(result, extras(tool, ["type", "name", "description", "parameters", "input_schema", "strict", "defer_loading"]))
}

function toolChoice(value, protocol) {
  if (value == null) return null
  const path = "request.tool_choice"
  if (protocol !== "anthropic" && typeof value === "string") {
    if (!["auto", "none", "required"].includes(value)) invalid(path, "unsupported tool choice")
    return { type: value }
  }
  const choice = object(value, path)
  if (protocol === "anthropic") {
    if (["auto", "any", "none"].includes(choice.type)) return withExtra({ type: choice.type === "any" ? "required" : choice.type }, extras(choice, ["type"]))
    if (choice.type === "tool") return withExtra({ type: "function", name: string(choice.name, `${path}.name`, true) }, extras(choice, ["type", "name"]))
    if (choice.type === "custom") return withExtra({ type: "custom", name: string(choice.name, `${path}.name`, true) }, extras(choice, ["type", "name"]))
  } else if (choice.type === "function") {
    if (protocol === "chat") {
      const fn = object(choice.function, `${path}.function`)
      const extra = extras(choice, ["type", "function"])
      const nested = extras(fn, ["name"])
      if (Object.keys(nested).length) extra.function = nested
      return withExtra({ type: "function", name: string(fn.name, `${path}.function.name`, true) }, extra)
    }
    return withExtra({ type: "function", name: string(choice.name, `${path}.name`, true) }, extras(choice, ["type", "name"]))
  } else if (choice.type === "custom") {
    return withExtra({ type: "custom", name: string(choice.name, `${path}.name`, true) }, extras(choice, ["type", "name"]))
  } else if (choice.type === "image_generation") {
    return withExtra({ type: "image_generation" }, extras(choice, ["type"]))
  } else if (choice.type === "allowed_tools") {
    invalid(path, "unsupported tool choice")
  }
  invalid(path, "unsupported tool choice")
}

function effort(body, protocol) {
  if (protocol === "chat") {
    const raw = body.reasoning_effort ?? (body.reasoning && typeof body.reasoning === "object" ? body.reasoning.effort : undefined)
    return optionalString(raw, "request.reasoning_effort", true)
  }
  const key = protocol === "responses" ? "reasoning" : "output_config"
  const config = body[key]
  if (config == null) return null
  const value = object(config, `request.${key}`)
  return optionalString(value.effort ?? (protocol === "responses" ? body.reasoning_effort : undefined), `request.${key}.effort`, true)
}

function serviceTier(body) {
  const raw = body.service_tier ?? body.serviceTier
  if (raw == null) return null
  if (raw === null) return null
  return string(raw, "request.service_tier")
}

function contextWindow(body) {
  const raw = body.model_context_window ?? body.context_window
  if (raw == null) return null
  if (raw === true) return "max"
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) invalid("request.model_context_window", "expected a positive integer")
    return raw
  }
  return string(raw, "request.model_context_window")
}

function outputFormat(body, protocol) {
  if (protocol === "responses") {
    const text = body.text
    if (text == null) return null
    const format = object(text, "request.text").format
    if (format == null) return null
    return jsonCopy(object(format, "request.text.format"), "request.text.format")
  }
  if (protocol === "chat") {
    const format = body.response_format
    if (format == null) return null
    return jsonCopy(object(format, "request.response_format"), "request.response_format")
  }
  const config = body.output_config
  if (config == null) return null
  const format = object(config, "request.output_config").format
  if (format == null) return null
  return jsonCopy(object(format, "request.output_config.format"), "request.output_config.format")
}

function reasoningSummary(body, protocol) {
  if (protocol === "responses") {
    const reasoning = body.reasoning
    if (reasoning == null || typeof reasoning !== "object") return null
    const summary = reasoning.summary
    if (summary == null) return null
    if (typeof summary === "boolean") return summary
    return string(summary, "request.reasoning.summary")
  }
  return null
}

/**
 * Parse one JSON request. Unsupported content types and malformed fields throw
 * TypeError with a field path. Unknown non-content fields are retained, not
 * interpreted; callers must process them before issuing a request.
 * @param {"chat" | "responses" | "anthropic"} protocol Source API format.
 * @param {object} body JSON request body; model may have a dot/ prefix.
 * @returns {object} Detached normalized request, including extra and raw.
 */
export function parseRequest(protocol, body) {
  if (!["chat", "responses", "anthropic"].includes(protocol)) invalid("protocol", "expected chat, responses, or anthropic")
  const raw = jsonCopy(object(body, "request"), "request")
  const model = string(raw.model, "request.model", true).trim().replace(/^dot\//i, "")
  if (!model.trim()) invalid("request.model", "expected a model after dot/")
  const stream = raw.stream == null ? false : boolean(raw.stream, "request.stream")
  rejectPresent(raw, ["audio", "function_call", "functions"], "request")
  if (raw.modalities != null) {
    const modalities = array(raw.modalities, "request.modalities")
    if (modalities.some((value) => value !== "text")) invalid("request.modalities", "unsupported output modality")
  }
  const messages = protocol === "chat" ? chatMessages(raw) : protocol === "responses" ? responsesMessages(raw) : anthropicMessages(raw)
  const previous = protocol === "responses" ? optionalString(raw.previous_response_id, "request.previous_response_id", true) : null
  const parsedEffort = effort(raw, protocol)
  const handled = ["model", "stream", "tools", "tool_choice", "service_tier", "serviceTier",
    "model_context_window", "context_window"]
  if (protocol === "chat") handled.push("messages", "reasoning_effort", "reasoning")
  if (protocol === "responses") handled.push("input", "instructions", "previous_response_id")
  if (protocol === "anthropic") handled.push("messages", "system")
  const extra = extras(raw, handled)
  // Structured-output controls stay observable in extra, matching the retained
  // reasoning controls; adaptation reads output_format for its own decision.
  const format = outputFormat(raw, protocol)
  if (protocol === "responses" && raw.reasoning != null) {
    const rest = extras(raw.reasoning, ["effort"])
    if (Object.keys(rest).length) extra.reasoning = rest
    else delete extra.reasoning
  }
  if (protocol === "anthropic" && raw.output_config != null) {
    const rest = extras(raw.output_config, ["effort"])
    if (Object.keys(rest).length) extra.output_config = rest
    else delete extra.output_config
  }
  return {
    protocol, model, stream, messages,
    tools: tools(raw, protocol),
    tool_choice: toolChoice(raw.tool_choice, protocol),
    reasoning_effort: parsedEffort,
    reasoning_summary: reasoningSummary(raw, protocol),
    service_tier: serviceTier(raw),
    context_window: contextWindow(raw),
    output_format: format,
    previous_response_id: previous,
    extra, raw,
  }
}
