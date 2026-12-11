const ALLOWED_URLS = new Set([
  "https://codex-cloud-backend.chatgpt.com/grpc",
  "https://chatgpt.com/backend-api/codex/images/generations",
  "https://chatgpt.com/backend-api/codex/images/edits",
])

// An isolated verification host can redirect the two ChatGPT hosts to a loopback port by
// setting DOT_UPSTREAM_OVERRIDE to `host:port`. Production leaves it unset, and the rewritten
// URL keeps its path so the host still receives the same request.
const OVERRIDE = (process.env.DOT_UPSTREAM_OVERRIDE ?? "").trim()

function upstreamUrl(url) {
  if (!OVERRIDE) return url
  if (!/^(127\.0\.0\.1|localhost):\d{1,5}$/.test(OVERRIDE)) throw new Error("DOT_UPSTREAM_OVERRIDE must be host:port")
  const parsed = new URL(url)
  if (!ALLOWED_URLS.has(url)) return url
  return `http://${OVERRIDE}${parsed.pathname}`
}

function abortError() {
  return new DOMException("Request aborted", "AbortError")
}

function decodeBase64(value) {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("Invalid host stream payload")
  }
  return Buffer.from(value, "base64")
}

export function makeHostFetch({ call, callbackId, signal: requestSignal }) {
  return async function hostFetch(input, init = {}) {
    const url = upstreamUrl(String(input))
    if (!ALLOWED_URLS.has(String(input))) throw new Error("Upstream URL is not allowed")
    const signal = requestSignal && init.signal ? AbortSignal.any([requestSignal, init.signal]) : requestSignal || init.signal || new AbortController().signal
    if (signal.aborted) throw abortError()

    const headers = {}
    for (const [key, value] of new Headers(init.headers)) headers[key] = [value]
    let body = ""
    if (typeof init.body === "string") body = Buffer.from(init.body).toString("base64")
    else if (init.body instanceof Uint8Array) body = Buffer.from(init.body).toString("base64")
    else if (init.body != null) throw new Error("Unsupported upstream request body")

    let operationId = ""
    let streamId = ""
    let finished = false
    let abortListener = null
    let controller = null
    const cleanupCall = (method, request) => {
      call(method, { host_callback_id: callbackId, ...request }, { detached: true }).catch(() => {})
    }
    const close = (cancelOperation) => {
      if (finished) return
      finished = true
      if (abortListener) signal.removeEventListener("abort", abortListener)
      if (streamId) cleanupCall("host.http.stream_close", { stream_id: streamId })
      if (cancelOperation && operationId) cleanupCall("host.http.cancel", { operation_id: operationId })
    }

    const operation = await call("host.http.operation_open", { host_callback_id: callbackId }, { signal })
    operationId = operation?.operation_id
    if (typeof operationId !== "string" || !operationId) throw new Error("Invalid host operation")
    if (signal.aborted) {
      close(true)
      throw abortError()
    }
    abortListener = () => {
      close(true)
      if (controller) controller.error(abortError())
    }
    signal.addEventListener("abort", abortListener, { once: true })

    let response
    try {
      const pending = call("host.http.do_stream", {
        host_callback_id: callbackId,
        operation_id: operationId,
        method: init.method || "GET",
        url,
        headers,
        ...(body ? { body } : {}),
      }, { signal })
      response = await pending
      streamId = response?.stream_id
      if (signal.aborted || finished) {
        if (typeof streamId === "string" && streamId) cleanupCall("host.http.stream_close", { stream_id: streamId })
        throw abortError()
      }
      const status = response?.status_code ?? response?.StatusCode
      if (typeof streamId !== "string" || !streamId || !Number.isInteger(status) || status < 200 || status > 599) {
        throw new Error("Invalid host HTTP response")
      }
      const responseHeaders = new Headers()
      for (const [name, values] of Object.entries(response.headers ?? response.Headers ?? {})) {
        if (!Array.isArray(values)) throw new Error("Invalid host HTTP headers")
        for (const value of values) responseHeaders.append(name, value)
      }
      if ([204, 205, 304].includes(status)) {
        close(false)
        return new Response(null, { status, headers: responseHeaders })
      }

      // A host read blocks until the upstream produces data, so it must not be
      // issued before the caller reads. CPA serves host callbacks from one pool
      // and a speculative read there starves the concurrent AddUserMessage call.
      let reading = null
      const stream = new ReadableStream({
        start(c) {
          controller = c
        },
        pull() {
          if (reading) return reading
          if (finished) return undefined
          reading = call("host.http.stream_read", {
            host_callback_id: callbackId,
            stream_id: streamId,
          }, { signal }).then((result) => {
            reading = null
            if (finished) return
            if (result?.error) throw new Error("Host stream failed")
            if (result?.payload) controller.enqueue(decodeBase64(result.payload))
            if (result?.done) {
              close(false)
              controller.close()
            }
          }).catch((error) => {
            reading = null
            if (finished) return
            close(true)
            controller.error(error?.name === "AbortError" ? abortError() : new Error("Host stream failed"))
          })
          return reading
        },
        cancel() {
          close(true)
        },
      }, { highWaterMark: 0 })
      return new Response(stream, { status, headers: responseHeaders })
    } catch (error) {
      close(true)
      throw error
    }
  }
}
