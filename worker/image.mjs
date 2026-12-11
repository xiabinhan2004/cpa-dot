const GENERATIONS_URL = "https://chatgpt.com/backend-api/codex/images/generations"
const EDITS_URL = "https://chatgpt.com/backend-api/codex/images/edits"
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

export class ImageError extends Error {
  constructor(message, httpStatus = 502) {
    super(message)
    this.name = "ImageError"
    this.httpStatus = httpStatus
  }
}

function object(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ImageError(`${name} must be an object`, 400)
  }
  return value
}

function text(value, name) {
  if (typeof value !== "string") throw new ImageError(`${name} must be a string`, 400)
  return value
}

function imageUrl(value, name) {
  const url = text(value, name).trim()
  if (!url) throw new ImageError(`${name} must be non-empty`, 400)
  if (url.startsWith("data:")) {
    const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/i.exec(url)
    if (!match || !match[2] || !IMAGE_TYPES.has(match[1].toLowerCase())) throw new ImageError(`${name} has an unsupported image data URL`, 400)
    return url
  }
  let parsed
  try { parsed = new URL(url) } catch { throw new ImageError(`${name} must be an HTTP(S) URL`, 400) }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ImageError(`${name} must be an HTTP(S) URL`, 400)
  return url
}

function sourceImage(source, name) {
  const value = object(source, name)
  if (value.type === "url") return imageUrl(value.url, `${name}.url`)
  if (value.type === "base64") {
    const media = text(value.media_type, `${name}.media_type`).toLowerCase()
    const data = text(value.data, `${name}.data`)
    if (!IMAGE_TYPES.has(media) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data) || !data) {
      throw new ImageError(`${name} contains invalid base64 image data`, 400)
    }
    return `data:${media};base64,${data}`
  }
  throw new ImageError(`${name}.type is unsupported`, 400)
}

function chatContent(value, name) {
  if (typeof value === "string") return { text: [value], images: [] }
  if (!Array.isArray(value)) throw new ImageError(`${name} must be a string or array`, 400)
  const result = { text: [], images: [] }
  value.forEach((part, index) => {
    const path = `${name}[${index}]`
    const item = object(part, path)
    if (item.type === "text") result.text.push(text(item.text, `${path}.text`))
    else if (item.type === "image_url") result.images.push(imageUrl(object(item.image_url, `${path}.image_url`).url, `${path}.image_url.url`))
    else throw new ImageError(`${path}.type is unsupported for image generation`, 400)
  })
  return result
}

function responsesContent(value, name) {
  if (typeof value === "string") return { text: [value], images: [] }
  if (!Array.isArray(value)) throw new ImageError(`${name} must be a string or array`, 400)
  const result = { text: [], images: [] }
  value.forEach((part, index) => {
    const path = `${name}[${index}]`
    const item = object(part, path)
    if (item.type === "input_text") result.text.push(text(item.text, `${path}.text`))
    else if (item.type === "input_image") result.images.push(imageUrl(item.image_url, `${path}.image_url`))
    else throw new ImageError(`${path}.type is unsupported for image generation`, 400)
  })
  return result
}

function anthropicContent(value, name) {
  if (typeof value === "string") return { text: [value], images: [] }
  if (!Array.isArray(value)) throw new ImageError(`${name} must be a string or array`, 400)
  const result = { text: [], images: [] }
  value.forEach((part, index) => {
    const path = `${name}[${index}]`
    const item = object(part, path)
    if (item.type === "text") result.text.push(text(item.text, `${path}.text`))
    else if (item.type === "image") result.images.push(sourceImage(item.source, `${path}.source`))
    else throw new ImageError(`${path}.type is unsupported for image generation`, 400)
  })
  return result
}

function append(result, content) {
  result.text.push(...content.text)
  result.images.push(...content.images)
}

function promptFromMessages(protocol, body) {
  const result = { text: [], images: [] }
  if (protocol === "chat") {
    if (!Array.isArray(body.messages)) throw new ImageError("request.messages must be an array", 400)
    let lastAssistant = -1
    body.messages.forEach((message, index) => { if (message?.role === "assistant") lastAssistant = index })
    const messages = body.messages.slice(lastAssistant + 1).filter((message) => message?.role === "user")
    for (const [index, message] of messages.entries()) append(result, chatContent(message.content, `request.messages[${index}].content`))
  } else if (protocol === "responses") {
    if (body.instructions != null) result.text.push(text(body.instructions, "request.instructions"))
    if (typeof body.input === "string") result.text.push(body.input)
    else {
      if (!Array.isArray(body.input)) throw new ImageError("request.input must be a string or array", 400)
      body.input.forEach((item, index) => {
        const value = object(item, `request.input[${index}]`)
        if ((value.type ?? "message") !== "message" || !["user", "assistant", "system", "developer"].includes(value.role)) {
          throw new ImageError(`request.input[${index}] is unsupported for image generation`, 400)
        }
        if (value.role === "user" || value.role === "system" || value.role === "developer") append(result, responsesContent(value.content, `request.input[${index}].content`))
      })
    }
  } else {
    if (!Array.isArray(body.messages)) throw new ImageError("request.messages must be an array", 400)
    let lastAssistant = -1
    body.messages.forEach((message, index) => { if (message?.role === "assistant") lastAssistant = index })
    const messages = body.messages.slice(lastAssistant + 1).filter((message) => message?.role === "user")
    for (const [index, message] of messages.entries()) append(result, anthropicContent(message.content, `request.messages[${index}].content`))
  }
  const prompt = result.text.map((value) => value.trim()).filter(Boolean).join("\n\n").trim()
  if (!prompt) throw new ImageError("Missing required image prompt", 400)
  return { prompt, inputImages: result.images }
}

export function parseImageRequest(protocol, body) {
  if (!["chat", "responses", "anthropic"].includes(protocol)) throw new ImageError("Unsupported image protocol", 400)
  const value = object(body, "request")
  const { prompt, inputImages } = promptFromMessages(protocol, value)
  const n = value.n ?? 1
  if (!Number.isSafeInteger(n) || n < 1 || n > 4) throw new ImageError("request.n must be an integer from 1 to 4", 400)
  const allowed = new Set(["model", "stream", "messages", "input", "instructions", "n", "size", "quality", "background", "output_format", "max_tokens", "max_completion_tokens", "max_output_tokens"])
  if (protocol === "chat") {
    allowed.add("store")
    allowed.add("stream_options")
    if (value.store != null && value.store !== false) throw new ImageError("request.store must be false", 400)
    if (value.stream_options != null) {
      const options = object(value.stream_options, "request.stream_options")
      if (!value.stream) throw new ImageError("request.stream_options requires a streaming request", 400)
      for (const key of Object.keys(options)) {
        if (key !== "include_usage") throw new ImageError(`request.stream_options.${key} is unsupported`, 400)
      }
      if (options.include_usage != null && typeof options.include_usage !== "boolean") {
        throw new ImageError("request.stream_options.include_usage must be a boolean", 400)
      }
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    if (entry != null && !allowed.has(key)) throw new ImageError(`request.${key} is unsupported for image generation`, 400)
  }
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (value[key] != null && (!Number.isSafeInteger(value[key]) || value[key] <= 0)) {
      throw new ImageError(`request.${key} must be a positive integer`, 400)
    }
  }
  const result = {
    prompt,
    inputImages,
    n,
    isEdit: inputImages.length > 0,
  }
  for (const key of ["size", "quality", "background", "output_format"]) {
    if (value[key] !== undefined && value[key] !== null) result[key] = text(value[key], `request.${key}`).trim().toLowerCase()
  }
  if (result.quality && !["auto", "low", "medium", "high"].includes(result.quality)) throw new ImageError("request.quality is unsupported", 400)
  if (result.background && !["auto", "opaque", "transparent"].includes(result.background)) throw new ImageError("request.background is unsupported", 400)
  if (result.output_format && !["png", "jpeg", "webp"].includes(result.output_format)) throw new ImageError("request.output_format is unsupported", 400)
  return result
}

function jwtPayload(token) {
  if (typeof token !== "string") return {}
  const part = token.split(".")[1]
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) return {}
  try {
    const value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    return value && typeof value === "object" && !Array.isArray(value) ? value : {}
  } catch { return {} }
}

function accountId(credential) {
  const access = jwtPayload(credential.accessToken)
  const identity = jwtPayload(credential.idToken)
  const candidates = [access["https://api.openai.com/auth"]?.chatgpt_account_id,
    identity["https://api.openai.com/auth"]?.chatgpt_account_id, access.account_id, identity.account_id, credential.accountId]
  return candidates.find((value) => typeof value === "string" && value.trim() && !/[\s@]/.test(value.trim()) && !["codex-local", "codex-imported"].includes(value.trim()))?.trim() ?? ""
}

function headers(credential) {
  const result = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${credential.accessToken}`,
    "X-OpenAI-Product-Sku": "codex",
    originator: "Codex Desktop",
    "User-Agent": "Codex Desktop/26.1201.41126 (Windows; x86_64)",
  }
  const id = accountId(credential)
  if (id) result["ChatGPT-Account-Id"] = id
  if (credential.isFedramp === true) result["X-OpenAI-Fedramp"] = "true"
  return result
}

function finiteCount(value) {
  if (value === undefined || value === null) return undefined
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(number) || number < 0) throw new ImageError("Dot image usage was invalid", 502)
  return number
}

function usage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const input = finiteCount(value.input_tokens)
  const output = finiteCount(value.output_tokens)
  const total = finiteCount(value.total_tokens)
  if (input === undefined && output === undefined && total === undefined) return undefined
  return { inputTokens: input, outputTokens: output, totalTokens: total }
}

export async function generateImage({ fetchImpl, credential, request, signal }) {
  const payload = {
    prompt: request.prompt,
    model: "gpt-image-2",
    n: request.n,
  }
  for (const [source, target] of [["size", "size"], ["quality", "quality"], ["background", "background"], ["output_format", "output_format"]]) {
    if (request[source]) payload[target] = request[source]
  }
  if (request.isEdit) payload.images = request.inputImages.map((image_url) => ({ image_url }))
  const url = request.isEdit ? EDITS_URL : GENERATIONS_URL
  let response
  try {
    response = await fetchImpl(url, { method: "POST", headers: headers(credential), body: JSON.stringify(payload), signal, redirect: "error" })
  } catch (error) {
    if (signal?.aborted || error?.name === "AbortError") throw error
    throw new ImageError("Dot image request failed", 502)
  }
  let data
  try { data = JSON.parse(await response.text()) } catch { data = null }
  if (!response.ok) throw new ImageError(`Dot image request failed (HTTP ${response.status})`, response.status)
  if (!data || !Array.isArray(data.data) || !data.data.length) throw new ImageError("Dot image response was invalid", 502)
  const format = String(data.output_format ?? request.output_format ?? "png").toLowerCase()
  if (!["png", "jpeg", "webp"].includes(format)) throw new ImageError("Dot image response format was invalid", 502)
  const images = data.data.map((item, index) => {
    if (!item || typeof item.b64_json !== "string" || !item.b64_json || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.b64_json)) {
      throw new ImageError("Dot image response did not contain valid base64 image data", 502)
    }
    const id = typeof item.generation_id === "string" && item.generation_id ? item.generation_id : `image-${index + 1}`
    return { id, result: `data:image/${format};base64,${item.b64_json}`, revisedPrompt: String(item.revised_prompt ?? "") }
  })
  if (new Set(images.map((image) => image.id)).size !== images.length) throw new ImageError("Dot image response contained duplicate IDs", 502)
  return { images, usage: usage(data.usage) }
}
