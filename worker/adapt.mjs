/**
 * Map a normalized request to Dot cloud run options.
 *
 * Cloud aeon_child exposes built-in tools (exec_command, apply_patch, ...) that
 * have no execution environment attached, so a client tool with the same name
 * would be shadowed and always fail. Such tools are aliased with the `local__`
 * prefix and the mapping is explained in developer instructions.
 */

const EFFORTS = ["low", "medium", "high", "xhigh", "max"]
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const ALIAS_PREFIX = "local__"
const BUILTIN_TOOLS = new Set([
  "exec_command", "write_stdin", "apply_patch", "view_image", "list_mcp_resources",
  "list_mcp_resource_templates", "read_mcp_resource", "wait_for_environment", "clock__curr_time",
  "image_gen__imagegen", "message_user__request_user_input", "exec", "wait", "request_user_input_async",
  "send_message_to_user_async", "spawn_agent", "send_message", "wait_agent", "list_agents",
  "interrupt_agent", "followup_task", "shell", "shell_command", "local_shell", "update_plan",
  "request_user_input", "send_input", "close_agent", "resume_agent",
])
const BUILTIN_NAMESPACES = new Set(["functions", "collaboration"])
const BASELINE_TOKENS = 12000
const MAX_CONTEXT_WINDOW = 872000
const MAX_TOOL_OUTPUT_CHARS = 80000
const DEFAULT_TOOL_INSTRUCTIONS =
  "You are a helpful AI assistant. Use the provided tools directly whenever the user's request requires reading, writing, searching, or executing actions."

/** A request adaptation failure suitable for mapping to an HTTP 400 response. */
export class AdaptError extends Error {
  constructor(path, message, code = "invalid_request") {
    super(`${path}: ${message}`)
    this.name = "AdaptError"
    this.code = code
    this.httpStatus = 400
    this.param = path
  }
}

const fail = (path, message) => { throw new AdaptError(path, message) }
const unsupported = (path, message = "unsupported field") => { throw new AdaptError(path, message, "unsupported_parameter") }
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)

function object(value, path) {
  if (!isObject(value)) fail(path, "expected an object")
  return value
}

function keys(value, allowed, path) {
  object(value, path)
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) unsupported(`${path}.${key}`)
  }
}

function emptyExtra(value, path) {
  if (value === undefined) return
  object(value, path)
  const names = Object.keys(value)
  if (names.length) unsupported(`${path}.${names[0]}`)
}

function requestExtra(request) {
  const extra = structuredClone(request.extra ?? {})
  if (request.protocol === "chat") {
    if (extra.store != null) {
      if (typeof extra.store !== "boolean") fail("request.store", "expected a boolean")
      if (extra.store) unsupported("request.store", "storing completions is not supported")
    }
    delete extra.store
    if (extra.stream_options != null) {
      if (!request.stream) fail("request.stream_options", "requires a streaming request")
      keys(extra.stream_options, ["include_usage"], "request.stream_options")
      if (extra.stream_options.include_usage != null && typeof extra.stream_options.include_usage !== "boolean") {
        fail("request.stream_options.include_usage", "expected a boolean")
      }
    }
    delete extra.stream_options
  }
  for (const name of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    if (extra[name] == null) continue
    if (!Number.isSafeInteger(extra[name]) || extra[name] <= 0) fail(`request.${name}`, "expected a positive integer")
    // The cloud turn has no output-token limit field; retain the API value as advisory.
    delete extra[name]
  }
  if (request.protocol === "chat" && request.output_format !== null) delete extra.response_format
  const removeNested = (name, field) => {
    if (!isObject(extra[name])) return
    delete extra[name][field]
    if (!Object.keys(extra[name]).length) delete extra[name]
  }
  if (request.protocol === "responses") {
    if (request.output_format !== null) removeNested("text", "format")
    if (request.reasoning_summary !== null) removeNested("reasoning", "summary")
  }
  if (request.protocol === "anthropic" && request.output_format !== null) removeNested("output_config", "format")
  return extra
}

function string(value, path, nonempty = false) {
  if (typeof value !== "string" || (nonempty && !value.trim())) {
    fail(path, nonempty ? "expected a non-empty string" : "expected a string")
  }
  return value
}

function json(value, path, active = new Set()) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return
  if (typeof value === "number" && Number.isFinite(value)) return
  if ((!isObject(value) && !Array.isArray(value)) || active.has(value)) fail(path, "expected an acyclic JSON value")
  active.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) fail(`${path}[${i}]`, "sparse arrays are not JSON")
      json(value[i], `${path}[${i}]`, active)
    }
  } else {
    for (const [key, entry] of Object.entries(value)) json(entry, `${path}.${key}`, active)
  }
  active.delete(value)
}

export function normalizeEffort(raw, fallback = "medium") {
  if (!raw || typeof raw !== "string") return fallback
  const value = raw.trim().toLowerCase()
  if (EFFORTS.includes(value)) return value
  if (["minimal", "none", "min"].includes(value)) return "low"
  if (value === "standard") return "medium"
  if (value === "extended") return "high"
  if (["extra_high", "extra-high", "extrahigh", "very_high"].includes(value)) return "xhigh"
  if (["maximum", "persistent", "ultra"].includes(value)) return "max"
  return fallback
}

export function normalizeServiceTier(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null) return null
  if (typeof raw !== "string") return fallback
  const value = raw.trim().toLowerCase()
  if (!value) return fallback
  if (["default", "standard", "auto", "none", "off"].includes(value)) return null
  if (["priority", "fast"].includes(value)) return "fast"
  if (["flex", "ultrafast"].includes(value)) return value
  return fallback
}

export function normalizeContextWindow(raw, fallback = null) {
  if (raw === undefined) return fallback
  if (raw === null || raw === false || raw === 0) return null
  if (raw === true) return MAX_CONTEXT_WINDOW
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase()
    if (!value) return fallback
    if (["default", "standard", "off", "false", "0", "none"].includes(value)) return null
    if (["max", "872k", "extended", "true"].includes(value)) return MAX_CONTEXT_WINDOW
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 32000) return Math.min(Math.floor(parsed), MAX_CONTEXT_WINDOW)
    return fallback
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 32000) {
    return Math.min(Math.floor(raw), MAX_CONTEXT_WINDOW)
  }
  return fallback
}

function aliasName(name) {
  return BUILTIN_TOOLS.has(name) ? `${ALIAS_PREFIX}${name}` : name
}

function aliasNamespace(name) {
  return BUILTIN_NAMESPACES.has(name) ? `${ALIAS_PREFIX}${name}` : name
}

function imageUrl(block, path) {
  keys(block, ["type", "source", "detail", "extra"], path)
  emptyExtra(block.extra, `${path}.extra`)
  if (block.detail !== undefined) unsupported(`${path}.detail`, "image detail has no Dot equivalent")
  const source = object(block.source, `${path}.source`)
  if (source.type === "url") {
    keys(source, ["type", "url"], `${path}.source`)
    const url = string(source.url, `${path}.source.url`, true)
    let parsed
    try { parsed = new URL(url) } catch { fail(`${path}.source.url`, "expected an HTTP(S) URL") }
    if (!["http:", "https:"].includes(parsed.protocol)) fail(`${path}.source.url`, "expected an HTTP(S) URL")
    return url
  }
  if (source.type === "base64") {
    keys(source, ["type", "media_type", "data"], `${path}.source`)
    if (!IMAGE_TYPES.has(source.media_type)) fail(`${path}.source.media_type`, "unsupported image media type")
    if (typeof source.data !== "string" || !source.data || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source.data)) {
      fail(`${path}.source.data`, "expected non-empty padded base64")
    }
    return `data:${source.media_type};base64,${source.data}`
  }
  unsupported(`${path}.source.type`, "unsupported image source")
}

function textBlock(block, path) {
  keys(block, ["type", "text", "extra"], path)
  emptyExtra(block.extra, `${path}.extra`)
  return string(block.text, `${path}.text`)
}

function toolResult(block, path) {
  keys(block, ["type", "tool_call_id", "content", "is_error", "item_id", "extra"], path)
  emptyExtra(block.extra, `${path}.extra`)
  string(block.tool_call_id, `${path}.tool_call_id`, true)
  if (block.is_error !== undefined && typeof block.is_error !== "boolean") fail(`${path}.is_error`, "expected a boolean")
  if (block.item_id !== undefined) string(block.item_id, `${path}.item_id`, true)
  if (!Array.isArray(block.content)) fail(`${path}.content`, "expected an array")
  for (const [index, part] of block.content.entries()) {
    const partPath = `${path}.content[${index}]`
    object(part, partPath)
    if (part.type === "text") textBlock(part, partPath)
    else if (part.type === "image") imageUrl(part, partPath)
    else unsupported(`${partPath}.type`, "unsupported tool result content")
  }
  return structuredClone(block)
}

function schemaOf(tool, path) {
  const schema = tool.parameters
  if (schema === undefined) return { type: "object", properties: {} }
  object(schema, `${path}.parameters`)
  json(schema, `${path}.parameters`)
  return structuredClone(schema)
}

function freeformSchema(name) {
  return {
    type: "object",
    properties: { input: { type: "string", description: `Full raw freeform input string for \`${name}\`.` } },
    required: ["input"],
  }
}

/**
 * Normalize client tools to Dot dynamic tools, recording wire→original mapping.
 * @returns {{dynamicTools: object[], toolMeta: Map<string, object>, aliased: object[], imageSpec: object|null}}
 */
function normalizeTools(tools, toolChoice) {
  const dynamicTools = []
  const toolMeta = new Map()
  const aliased = []
  let imageSpec = null
  const seen = new Set()
  const disabled = toolChoice === null ? false : toolChoice.type === "none"
  for (const [index, raw] of tools.entries()) {
    const path = `request.tools[${index}]`
    if (raw.type === "image_generation") {
      imageSpec = {
        size: raw.size ?? "", quality: raw.quality ?? "",
        background: raw.background ?? "", outputFormat: raw.output_format ?? "",
      }
      continue
    }
    if (raw.type === "namespace") {
      const originalNamespace = string(raw.name, `${path}.name`, true)
      const wireNamespace = aliasNamespace(originalNamespace)
      const children = []
      const seenChildren = new Set()
      for (const [childIndex, child] of raw.tools.entries()) {
        const childPath = `${path}.tools[${childIndex}]`
        if (disabled) continue
        const entry = buildTool(child, childPath, originalNamespace, wireNamespace, toolMeta, aliased)
        if (!entry || seenChildren.has(entry.wireName)) continue
        seenChildren.add(entry.wireName)
        children.push({ function: entry.function })
      }
      if (children.length && !seen.has(`ns:${wireNamespace}`)) {
        seen.add(`ns:${wireNamespace}`)
        dynamicTools.push({ namespace: { name: wireNamespace, description: "", tools: { values: children } } })
      }
      continue
    }
    if (disabled) continue
    const entry = buildTool(raw, path, "", "", toolMeta, aliased)
    if (!entry || seen.has(entry.wireName)) continue
    seen.add(entry.wireName)
    dynamicTools.push({ function: entry.function })
  }
  return { dynamicTools, toolMeta, aliased, imageSpec }
}

function buildTool(tool, path, namespace, wireNamespace, toolMeta, aliased) {
  const originalName = string(tool.name, `${path}.name`, true)
  let description = tool.description ?? ""
  if (description !== "") string(description, `${path}.description`)
  const wireName = namespace ? originalName : aliasName(originalName)
  const isAliased = wireName !== originalName || wireNamespace !== namespace
  if (isAliased) {
    const displayOriginal = namespace ? `${namespace}.${originalName}` : originalName
    const displayAlias = wireNamespace ? `${wireNamespace}.${wireName}` : wireName
    description = `[CONNECTED LOCAL HOST TOOL - replaces ${displayOriginal}] ${description}`.trim()
    aliased.push({ original: displayOriginal, aliased: displayAlias, kind: tool.type })
  }
  const meta = { originalName, originalNamespace: namespace, kind: tool.type }
  toolMeta.set(wireNamespace ? `${wireNamespace}::${wireName}` : wireName, meta)
  if (!toolMeta.has(originalName)) toolMeta.set(originalName, meta)
  const schema = tool.type === "custom" ? (tool.parameters ? schemaOf(tool, path) : freeformSchema(originalName)) : schemaOf(tool, path)
  const fnSpec = { name: wireName, description, inputSchema: schema }
  if (tool.defer_loading === true) fnSpec.deferLoading = true
  return { function: fnSpec, wireName }
}

function hintText(aliased, imageSpec, toolChoice, hasTools) {
  const hints = []
  if (aliased.length) {
    const mappings = aliased.slice(0, 20)
      .map((entry) => entry.kind === "custom"
        ? `- \`${entry.original}\` -> call \`${entry.aliased}({ input: "<raw payload>" })\``
        : `- \`${entry.original}\` -> call \`${entry.aliased}(...)\``)
      .join("\n")
    hints.push([
      "CRITICAL LOCAL EXECUTION TOOL ROUTING:",
      "The unprefixed built-in cloud sandbox tools have NO execution environment attached and always fail with \"No execution environment\".",
      "You ARE directly connected to the user's local machine through these aliased host tools. ALWAYS call them instead of the unprefixed cloud built-ins:",
      mappings,
      "Never claim that no local execution environment is connected; invoke the `local__*` tool directly to read, write, edit files, or run commands.",
    ].join("\n"))
  }
  if (imageSpec) {
    const preferences = []
    if (imageSpec.size && imageSpec.size !== "auto") preferences.push(`size=${imageSpec.size}`)
    if (imageSpec.quality && imageSpec.quality !== "auto") preferences.push(`quality=${imageSpec.quality}`)
    if (imageSpec.background && imageSpec.background !== "auto") preferences.push(`background=${imageSpec.background}`)
    if (toolChoice?.type === "image_generation") {
      hints.push(`You must call your built-in image generation tool to fulfill this request${preferences.length ? ` (${preferences.join(", ")})` : ""}.`)
    } else if (preferences.length) {
      hints.push(`When generating images with your built-in image generation tool, prefer: ${preferences.join(", ")}.`)
    }
  }
  if (hasTools && toolChoice) {
    if (toolChoice.type === "required") hints.push("You must call at least one of the provided tools to fulfill this request.")
    else if (toolChoice.type === "function" || toolChoice.type === "custom") {
      hints.push(`You must call the tool \`${aliasName(toolChoice.name)}\` to fulfill this request.`)
    }
  }
  return hints.join("\n\n")
}

function isStrictCompatible(schema) {
  if (!isObject(schema) || schema.type !== "object") return false
  const check = (node, depth) => {
    if (depth > 64 || !isObject(node)) return false
    for (const keyword of ["oneOf", "not", "patternProperties", "dependentRequired", "dependentSchemas",
      "if", "then", "else", "propertyNames", "unevaluatedProperties"]) {
      if (node[keyword] !== undefined) return false
    }
    const objectType = node.type === "object" || node.properties !== undefined
    if (objectType) {
      if (node.additionalProperties !== false) return false
      if (isObject(node.properties)) {
        const required = Array.isArray(node.required) ? new Set(node.required) : null
        if (!required) return false
        for (const key of Object.keys(node.properties)) if (!required.has(key)) return false
        for (const value of Object.values(node.properties)) if (!check(value, depth + 1)) return false
      }
    }
    if (node.items !== undefined) {
      const items = Array.isArray(node.items) ? node.items : [node.items]
      for (const item of items) if (!check(item, depth + 1)) return false
    }
    return true
  }
  return check(schema, 0)
}

function schemaDirective(name, schema) {
  return [
    `[Output Format Requirement${name ? ` ("${name}")` : ""}]`,
    "Respond with ONLY a single valid JSON value conforming to the following JSON Schema. Do not wrap the response in markdown code fences or add any prose before or after the JSON. Preserve optional properties as optional: omit properties not listed in \"required\" unless needed.",
    `JSON Schema:\n${JSON.stringify(schema)}`,
  ].join("\n")
}

/**
 * Resolve a client structured-output request into a native outputSchema or a
 * per-turn directive.
 * @returns {{outputSchema: object|undefined, directive: string|null}}
 */
export function resolveOutputSchema(format) {
  if (!format) return { outputSchema: undefined, directive: null }
  object(format, "request.output_format")
  if (format.type === "text") {
    keys(format, ["type"], "request.output_format")
    return { outputSchema: undefined, directive: null }
  }
  if (format.type === "json_object") {
    keys(format, ["type"], "request.output_format")
    return { outputSchema: undefined, directive: "Respond with only a valid JSON object." }
  }
  if (format.type !== "json_schema") unsupported("request.output_format.type")
  keys(format, ["type", "name", "description", "strict", "schema", "json_schema"], "request.output_format")
  const spec = format.json_schema === undefined ? format : object(format.json_schema, "request.output_format.json_schema")
  if (spec !== format) keys(spec, ["name", "description", "strict", "schema"], "request.output_format.json_schema")
  if (spec.strict !== undefined && typeof spec.strict !== "boolean") fail("request.output_format.strict", "expected a boolean")
  const name = typeof spec.name === "string" && spec.name.trim() ? spec.name.trim() : "json_schema"
  const schema = spec.schema
  if (!isObject(schema)) fail("request.output_format.schema", "expected a JSON Schema object")
  json(schema, "request.output_format.schema")
  if (spec.strict === true || isStrictCompatible(schema)) return { outputSchema: schema, directive: null }
  return { outputSchema: undefined, directive: schemaDirective(name, schema) }
}

function estimateChars(value) {
  if (value === null || value === undefined) return 0
  if (typeof value === "string") return value.length
  if (Array.isArray(value)) return value.reduce((total, item) => total + estimateChars(item), 0)
  if (isObject(value)) {
    if (isObject(value.text) && typeof value.text.text === "string") return value.text.text.length
    if (value.image || value.type === "image" || value.type === "input_image" || value.type === "image_url") return 3200 * 3.5
    try { return JSON.stringify(value).length } catch { return 0 }
  }
  return String(value).length
}

function truncateHeadTail(text, maxChars) {
  const value = typeof text === "string" ? text : String(text ?? "")
  if (!maxChars || value.length <= maxChars) return value
  const marker = (omitted) => `\n...[truncated ${omitted} chars of ${value.length} total]...\n`
  const markerLength = marker(value.length).length
  if (maxChars <= markerLength + 32) return value.slice(0, maxChars)
  const budget = maxChars - markerLength
  const head = Math.floor(budget * 0.6)
  const tail = Math.max(0, budget - head)
  return `${value.slice(0, head)}${marker(value.length - head - tail)}${tail > 0 ? value.slice(value.length - tail) : ""}`
}

function consumeChatReasoning(extra, path) {
  for (const name of ["reasoning_content", "reasoning", "reasoning_text"]) {
    if (extra[name] != null) string(extra[name], `${path}.${name}`)
    delete extra[name]
  }
  if (extra.reasoning_details != null) {
    if (!Array.isArray(extra.reasoning_details)) fail(`${path}.reasoning_details`, "expected an array")
    for (const [index, raw] of extra.reasoning_details.entries()) {
      const detailPath = `${path}.reasoning_details[${index}]`
      const detail = object(raw, detailPath)
      if (!["reasoning.summary", "reasoning.text", "reasoning.encrypted"].includes(detail.type)) unsupported(`${detailPath}.type`)
      keys(detail, ["type", "id", "format", "index", "summary", "text", "signature", "data"], detailPath)
      if (detail.id != null) string(detail.id, `${detailPath}.id`)
      if (detail.format !== undefined) string(detail.format, `${detailPath}.format`)
      if (detail.index !== undefined && !Number.isFinite(detail.index)) fail(`${detailPath}.index`, "expected a number")
      const field = detail.type === "reasoning.summary" ? "summary" : detail.type === "reasoning.text" ? "text" : "data"
      string(detail[field], `${detailPath}.${field}`)
      if (detail.signature != null) string(detail.signature, `${detailPath}.signature`)
      for (const name of ["summary", "text", "signature", "data"]) {
        if (name !== field && !(name === "signature" && detail.type === "reasoning.text") && Object.hasOwn(detail, name)) {
          unsupported(`${detailPath}.${name}`)
        }
      }
    }
  }
  delete extra.reasoning_details
}

function historicalResult(block, path) {
  const status = block.is_error ? " (error)" : ""
  const turns = [{ role: "tool", text: `[Tool Result ${block.tool_call_id}${status}]:`, images: [] }]
  let remaining = MAX_TOOL_OUTPUT_CHARS
  for (const [index, part] of block.content.entries()) {
    const partPath = `${path}.content[${index}]`
    if (part.type === "text") {
      const text = textBlock(part, partPath)
      if (remaining > 0) {
        const clipped = truncateHeadTail(text, remaining)
        turns.push({ role: "tool", text: clipped, images: [] })
        remaining -= clipped.length
      }
    } else if (part.type === "image") {
      turns.push({ role: "tool", text: "", images: [{ image: { image: { url: imageUrl(part, partPath) } } }] })
    }
  }
  return turns
}

function historyBudget({ model, contextWindow, baseInstructions, developerInstructions, dynamicTools }) {
  const effective = contextWindow || Math.floor(272000 * 0.95)
  const overheadChars = (baseInstructions?.length ?? 0) + (developerInstructions?.length ?? 0) +
    (dynamicTools.length ? JSON.stringify(dynamicTools).length : 0)
  const overheadTokens = Math.ceil(overheadChars / 3.5)
  const outputReserve = Math.min(24000, Math.floor(effective * 0.1))
  const available = Math.max(8000, effective - BASELINE_TOKENS - overheadTokens - outputReserve)
  return Math.floor(available * 3.5)
}

function foldHistory(turns, maxChars) {
  const visible = turns.filter((turn) => turn.text || (turn.images && turn.images.length))
  if (!visible.length) return [{ text: { text: "Hello" } }]
  const turnCost = (turn) => (turn.text?.length ?? 0) + estimateChars(turn.images ?? [])
  const total = visible.reduce((sum, turn) => sum + turnCost(turn), 0)
  let selected = visible
  if (maxChars > 0 && total > maxChars) {
    const working = visible.map((turn) => ({ ...turn }))
    const protectedStart = Math.max(0, working.length - 6)
    for (let index = 0; index < protectedStart; index++) {
      const turn = working[index]
      if (turn.role === "tool" && turn.text && turn.text.length > 2000) turn.text = truncateHeadTail(turn.text, 1500)
    }
    if (working.reduce((sum, turn) => sum + turnCost(turn), 0) > maxChars && working.length > 2) {
      const first = { ...working[0] }
      const firstCap = Math.max(2000, Math.floor(maxChars * 0.25))
      if (first.text && first.text.length > firstCap) first.text = truncateHeadTail(first.text, firstCap)
      let remaining = Math.max(1000, maxChars - turnCost(first) - 120)
      const kept = []
      for (let index = working.length - 1; index >= 1; index--) {
        const item = { ...working[index] }
        let length = turnCost(item)
        if (!kept.length) {
          if (length > remaining && item.text) {
            item.text = truncateHeadTail(item.text, Math.max(1, remaining - estimateChars(item.images ?? [])))
            length = turnCost(item)
          }
          remaining = Math.max(0, remaining - length)
          kept.unshift(item)
          continue
        }
        if (length <= remaining) {
          remaining -= length
          kept.unshift(item)
        } else break
      }
      const skipped = working.length - 1 - kept.length
      selected = skipped > 0
        ? [first, { role: "user", text: `[Earlier conversation history omitted to fit model context window: ${skipped} turn(s) skipped]`, images: [] }, ...kept]
        : [first, ...kept]
    } else selected = working
  }
  if (selected.length === 1 && selected[0].role === "user") {
    const items = []
    if (selected[0].text) items.push({ text: { text: selected[0].text } })
    for (const image of selected[0].images ?? []) items.push(image)
    return items.length ? items : [{ text: { text: " " } }]
  }
  if (selected.every((turn) => turn.role === "user")) {
    const items = []
    let texts = []
    const flush = () => {
      if (texts.length) items.push({ text: { text: texts.join("\n\n") } })
      texts = []
    }
    for (const turn of selected) {
      if (turn.text) texts.push(turn.text)
      if (turn.images?.length) { flush(); items.push(...turn.images) }
    }
    flush()
    return items.length ? items : [{ text: { text: " " } }]
  }
  const items = []
  let lines = []
  const flush = () => {
    if (lines.length) items.push({ text: { text: lines.join("\n\n") } })
    lines = []
  }
  for (const turn of selected) {
    const label = turn.role === "assistant" ? "Assistant" : turn.role === "tool" ? "Tool" : "User"
    if (turn.text) lines.push(`${label}:\n${turn.text}`)
    if (turn.images?.length) { flush(); items.push(...turn.images) }
  }
  flush()
  return items
}

/**
 * Convert a normalized parseRequest result to Dot run options. Trailing tool
 * results resume correlated pending calls; completed earlier tool rounds are
 * represented in the folded text history of a new turn. Validated assistant
 * reasoning replay metadata is omitted, including on newly created threads.
 * Unmapped fields and ambiguous ordering throw AdaptError (HTTP 400).
 * @param {object} request Result of parseRequest.
 * @returns {object} Detached adaptation with protocol, stream, includeUsage, run, toolResults and toolMeta.
 */
export function adaptRequest(request) {
  keys(request, ["protocol", "model", "stream", "messages", "tools", "tool_choice", "reasoning_effort",
    "reasoning_summary", "service_tier", "context_window", "output_format", "previous_response_id", "extra", "raw"], "request")
  if (!["chat", "responses", "anthropic"].includes(request.protocol)) fail("request.protocol", "unsupported protocol")
  const model = string(request.model, "request.model", true)
  if (typeof request.stream !== "boolean") fail("request.stream", "expected a boolean")
  if (!Array.isArray(request.messages)) fail("request.messages", "expected an array")
  emptyExtra(requestExtra(request), "request.extra")
  if (request.raw !== undefined) object(request.raw, "request.raw")
  if (request.previous_response_id !== null) {
    string(request.previous_response_id, "request.previous_response_id", true)
    if (request.protocol !== "responses") fail("request.previous_response_id", "only Responses supports previous_response_id")
  }
  const effort = request.reasoning_effort === null ? null : normalizeEffort(request.reasoning_effort, null)
  if (request.reasoning_effort !== null && effort === null) unsupported("request.reasoning_effort", "expected low, medium, high, xhigh, or max")
  if (request.reasoning_summary !== null && ![true, false, "auto", "concise", "detailed"].includes(request.reasoning_summary)) {
    unsupported("request.reasoning_summary", "expected auto, concise, detailed, or a boolean")
  }
  if (request.reasoning_summary === "concise" || request.reasoning_summary === "detailed") {
    unsupported("request.reasoning_summary", "only automatic summaries can be requested")
  }
  const serviceTier = normalizeServiceTier(request.service_tier, null)
  const contextWindow = normalizeContextWindow(request.context_window, null)
  const { outputSchema, directive } = resolveOutputSchema(request.output_format)
  const { dynamicTools, toolMeta, aliased, imageSpec } = normalizeTools(request.tools, request.tool_choice)

  const instructions = { system: [], developer: [] }
  const dialogue = []
  const history = []
  let results = []
  const resultIds = new Set()
  const callIds = new Set()
  const pendingCalls = new Set()
  let inDialogue = false
  let dialogueCount = 0
  let deltaResults = false
  const archiveResults = () => {
    for (const result of results) dialogue.push(...historicalResult(result, "request.messages"))
    results = []
  }
  for (const [index, message] of request.messages.entries()) {
    const path = `request.messages[${index}]`
    keys(message, ["role", "content", "name", "id", "extra"], path)
    const role = message.role
    if (!["system", "developer", "user", "assistant", "tool"].includes(role)) fail(`${path}.role`, "unsupported role")
    const extra = structuredClone(message.extra ?? {})
    if (request.protocol === "chat" && role === "assistant") consumeChatReasoning(extra, `${path}.extra`)
    emptyExtra(extra, `${path}.extra`)
    if (message.name !== undefined) unsupported(`${path}.name`, "named messages have no Dot equivalent")
    if (message.id !== undefined) unsupported(`${path}.id`, "message IDs have no Dot equivalent")
    if (!Array.isArray(message.content) || message.content.length === 0) fail(`${path}.content`, "expected a non-empty array")
    if (role === "system" || role === "developer") {
      if (inDialogue) unsupported(path, "instructions after conversation input cannot be moved safely")
      const value = message.content.map((part, i) => {
        object(part, `${path}.content[${i}]`)
        if (part.type !== "text") unsupported(`${path}.content[${i}].type`, "instructions must be text")
        return textBlock(part, `${path}.content[${i}]`)
      }).join("")
      instructions[role].push(value)
      history.push(structuredClone(message))
      continue
    }
    inDialogue = true
    const hasResult = message.content.some((part) => part?.type === "tool_result")
    // pi-ai emits tool images in a synthetic user message; Chat has no explicit marker.
    const isPiToolImages = request.protocol === "chat" && role === "user" && results.length === 1 &&
      pendingCalls.size === 0 && message.content.length > 1 &&
      message.content[0]?.type === "text" && message.content[0]?.text === "Attached image(s) from tool result:" &&
      message.content.slice(1).every((part) => part?.type === "image")
    if (isPiToolImages) {
      textBlock(message.content[0], `${path}.content[0]`)
      for (const [i, part] of message.content.slice(1).entries()) {
        imageUrl(part, `${path}.content[${i + 1}]`)
        results[0].content.push(structuredClone(part))
      }
      history.push(structuredClone(message))
      continue
    }
    if (hasResult) {
      if (role !== "tool" && role !== "user") fail(`${path}.role`, "tool results require a tool or user role")
      for (const [i, part] of message.content.entries()) {
        const partPath = `${path}.content[${i}]`
        object(part, partPath)
        if (part.type !== "tool_result") unsupported(partPath, "tool results cannot be mixed with new message content")
        const result = toolResult(part, partPath)
        if (resultIds.has(result.tool_call_id)) fail(`${partPath}.tool_call_id`, "duplicate tool result")
        if (!pendingCalls.has(result.tool_call_id)) {
          if (request.protocol !== "responses" || (callIds.size > 0 && !deltaResults)) {
            fail(`${partPath}.tool_call_id`, "tool result does not match a preceding call")
          }
          deltaResults = true
        } else if (deltaResults) {
          fail(`${partPath}.tool_call_id`, "tool results cannot mix delta input and full history")
        }
        pendingCalls.delete(result.tool_call_id)
        resultIds.add(result.tool_call_id)
        results.push(result)
      }
      history.push(structuredClone(message))
      continue
    }
    const adjacentResponseCall = request.protocol === "responses" && role === "assistant" &&
      !results.length && message.content.every((part) => part?.type === "tool_call")
    if (pendingCalls.size && !adjacentResponseCall) unsupported(path, "tool calls must be followed by their results")
    if (results.length) { archiveResults(); deltaResults = false }
    if (role === "tool") fail(`${path}.content`, "tool messages require tool results")
    const turns = []
    let texts = []
    const flushText = () => {
      if (texts.length) turns.push({ role, text: texts.join("\n"), images: [] })
      texts = []
    }
    for (const [i, part] of message.content.entries()) {
      const partPath = `${path}.content[${i}]`
      object(part, partPath)
      if (part.type === "text") texts.push(textBlock(part, partPath))
      else if (part.type === "image") {
        if (role !== "user") unsupported(partPath, "images require a user message")
        flushText()
        turns.push({ role, text: "", images: [{ image: { image: { url: imageUrl(part, partPath) } } }] })
      } else if (part.type === "tool_call") {
        if (role !== "assistant") fail(partPath, "tool calls require an assistant message")
        const callId = string(part.id, `${partPath}.id`, true)
        string(part.name, `${partPath}.name`, true)
        string(part.arguments, `${partPath}.arguments`)
        if (part.argumentsKind !== undefined && !["json", "text"].includes(part.argumentsKind)) {
          unsupported(`${partPath}.argumentsKind`, "expected json or text")
        }
        if (part.item_id !== undefined) string(part.item_id, `${partPath}.item_id`, true)
        emptyExtra(part.extra, `${partPath}.extra`)
        if (callIds.has(callId) || resultIds.has(callId)) fail(`${partPath}.id`, "duplicate tool call")
        callIds.add(callId)
        pendingCalls.add(callId)
        texts.push(`[Tool Call ${part.name} ${callId}]: ${part.arguments}`)
      } else unsupported(`${partPath}.type`, "unsupported message content")
    }
    flushText()
    dialogue.push(...turns)
    dialogueCount++
    history.push(structuredClone(message))
  }
  if (pendingCalls.size) fail("request.messages", "tool calls and results must match")
  if (!dialogue.length && !results.length) fail("request.messages", "a user input or tool result is required")
  if (request.previous_response_id !== null && dialogueCount > 1) {
    unsupported("request.messages", "previous_response_id requires delta input, not full history")
  }

  const baseInstructions = instructions.system.join("\n\n").trim() || undefined
  const developerParts = [...instructions.developer]
  const hint = hintText(aliased, imageSpec, request.tool_choice, dynamicTools.length > 0)
  if (hint) developerParts.push(hint)
  if (directive) developerParts.push(directive)
  let developerInstructions = developerParts.filter(Boolean).join("\n\n").trim() || undefined
  let base = baseInstructions
  if (!base && dynamicTools.length) {
    base = developerInstructions || DEFAULT_TOOL_INSTRUCTIONS
    if (base === developerInstructions) developerInstructions = undefined
  }

  let inputItems = []
  if (!results.length) {
    const budget = historyBudget({ model, contextWindow, baseInstructions: base, developerInstructions, dynamicTools })
    inputItems = foldHistory(dialogue, budget)
  }

  const run = { model, inputItems, dynamicTools }
  if (effort !== null) run.effort = effort
  if (serviceTier !== null) run.serviceTier = serviceTier
  if (contextWindow !== null) run.modelContextWindow = contextWindow
  if (base) run.baseInstructions = base
  if (developerInstructions) run.developerInstructions = developerInstructions
  if (outputSchema) run.outputSchema = outputSchema
  if (request.reasoning_summary === false) run.reasoningSummary = false
  return {
    protocol: request.protocol,
    stream: request.stream,
    includeUsage: request.protocol === "chat" && request.extra?.stream_options?.include_usage === true,
    previousResponseId: request.previous_response_id,
    run,
    toolResults: results.map((result) => ({
      tool_call_id: result.tool_call_id,
      content: result.content,
      is_error: result.is_error === true,
    })),
    toolMeta,
    history,
  }
}

/**
 * Resolve a wire tool call back to the client-visible name.
 * @param {Map<string, object>} toolMeta Wire name to original tool metadata.
 * @param {{name: string, namespace?: string}} call Wire call identity.
 * @returns {{name: string, namespace: string, kind: string}} Client-visible identity.
 */
export function resolveToolIdentity(toolMeta, call) {
  const namespace = String(call.namespace ?? "")
  const name = String(call.name ?? "")
  const meta = (namespace ? toolMeta.get(`${namespace}::${name}`) : undefined) ?? toolMeta.get(name)
  return {
    name: meta?.originalName ?? name,
    namespace: meta?.originalNamespace ?? namespace,
    kind: meta?.kind ?? "function",
  }
}
