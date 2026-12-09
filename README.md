# CPA ChatGPT Dot

CLIProxyAPI native plugin that serves ChatGPT Dot models through an existing Codex/ChatGPT
authentication file. Requests are routed by the `dot/` model prefix; the plugin never creates,
refreshes, or rewrites credentials.

## What it does

- Registers eight text models as `dot/<id>`: `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`,
  `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, `gpt-6-astra`, `gpt-5.6-luna`.
- Claims `model.route` only for `dot/`-prefixed models and executes them through its own executor,
  so no separate `dot` provider auth record is required.
- Accepts `openai` (chat completions), `openai-response` (responses) and `claude` (messages)
  requests, including streaming and tool-call continuation.
- Runs the protocol translation and the Dot transport in a Node.js worker that talks to CLIProxyAPI
  through host callbacks, so all upstream traffic uses CPA's HTTP client and request logging.

Unprefixed model names are not handled by this plugin; CPA keeps resolving them normally.

## Requirements

- CLIProxyAPI 8.0.16 (`a2976eb8`) on Windows, Linux, macOS, or FreeBSD for the platform the library
  was built for.
- Node.js 22 or newer, installed separately. The release archive does not bundle Node.
- A Codex/ChatGPT authentication JSON file that contains `access_token` and, when available,
  `account_id`/`id_token`. Both the flat layout and the `tokens`-wrapped layout are read. The file is
  opened on every request, is never refreshed, and is not modified.
- The plugin reads that file directly instead of CPA's multi-account scheduling, so one deployment
  serves one ChatGPT account.

## Install

1. Put the platform library in the plugin directory CPA scans, for example
   `plugins/windows/amd64/dot-v0.1.0.dll`. CPA derives the plugin ID from the file name, so a file
   named `dot-v<version>.<ext>` registers as plugin `dot`, while `cpa_dot.dll` would register as
   `cpa_dot`. Only `<plugins.dir>/<goos>/<goarch>/` and `<plugins.dir>/` are scanned, and a relative
   `plugins.dir` is resolved against the CPA working directory.
2. Extract `worker/` and `vendored/` from the archive somewhere stable and keep their relative
   layout; `worker/index.mjs` imports `../vendored/bridge/lib/*`. The CPA plugin store installs only
   the root library, so this step is manual.
3. Enable plugins and configure the plugin in the CPA configuration:

```yaml
plugins:
  enabled: true
  dir: "plugins"
  configs:
    dot:
      enabled: true
      priority: 1
      worker_path: "C:/cpa-dot/worker/index.mjs"      # absolute, must exist
      node_path: "C:/Program Files/nodejs/node.exe"   # optional, defaults to node on PATH
      auth_path: "C:/cpa-creds/codex-auth.json"       # absolute, read per request
      request_timeout_secs: 300                       # optional, 1-86400
```

Use forward slashes or escaped backslashes in those paths. The plugin rejects a relative or missing
`worker_path` and a relative `auth_path`. Configuration is parsed at registration and again on every
reconfigure, and a changed configuration stops the previous worker.

Then request a model with its prefix:

```sh
curl http://127.0.0.1:8317/v1/chat/completions \
  -H "Authorization: Bearer $CPA_KEY" -H "Content-Type: application/json" \
  -d '{"model":"dot/gpt-6.2-sol","messages":[{"role":"user","content":"hi"}]}'
```

## Behaviour and limits

- Streaming chat completions reach CPA as individual JSON chunks; CPA adds the SSE framing and the
  trailing `[DONE]`. Responses and Anthropic streaming keep their SSE frames.
- `executor.count_tokens` is not implemented and answers HTTP 501, so `/v1/messages/count_tokens` is
  unavailable for this plugin.
- Only `dot/`-prefixed models are routed. Image generation endpoints and the upstream bridge's image
  models are not registered.
- The plugin declares no scheduler, quota, or usage capability; CPA's usage statistics do not
  receive Dot usage from it.
- `request_timeout_secs` bounds the wait for response headers, each non-streaming read, and the gap
  between stream chunks. CPA cannot cancel a running native call, so a request that produces no
  events at all is reclaimed only after that timeout, and a stream stalled because the client
  stopped reading is released by the CPA request context or by `plugin.quiesce`.
- Redirects are followed inside CPA's HTTP client, so the worker can only validate the first URL
  against its allowlist (`codex-cloud-backend.chatgpt.com` and the two ChatGPT Codex image
  endpoints). CPA's request recorder also receives the original request headers and body, so the
  host-side logging configuration decides what is retained; do not enable request logging unless the
  logs are adequately protected.
- Model IDs and upstream behaviour follow the vendored bridge constants and can change upstream.

## Build

```sh
cargo build --release   # target/<triple>/release/{cpa_dot.dll,libcpa_dot.so,libcpa_dot.dylib}
node --test test        # worker tests against a simulated host
```

Windows needs the MSVC target or a GNU toolchain with MinGW; Linux and macOS need their platform C
toolchain. The library links only system libraries (`bcryptprimitives`, `KERNEL32`, `msvcrt`, `ntdll`,
`USERENV`, `WS2_32` on Windows), so no extra runtime DLL ships beside it.

`integration-tests/` runs the real CPA binary against the built library with a simulated worker, an
isolated profile, and a fixture-only credential:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File integration-tests/run-integration.ps1 `
  -CpaExe 'C:\path\to\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll'
```

`scripts/package.mjs` builds the release archive for the current platform, verifies its contents, and
smoke-tests the packaged library through the ABI in `scripts/smoke.c`.
`.github/workflows/release.yml` builds and tests Linux (amd64, arm64), Windows (amd64, arm64), macOS
(amd64, arm64) and FreeBSD (amd64) natively, then creates a draft release with checksums when a `v*`
tag matching the Cargo version is pushed. FreeBSD arm64 is not part of the matrix.

## Licensing

The plugin code in this repository is provided as-is with no warranty. `vendored/bridge/` is a subset
of [chatgpt-dot-bridge](https://github.com/DaBinBinah/chatgpt-dot-bridge) at revision
`1d4289f37e4ca927465ed01d415993b3d4c945ae`, MIT licensed; see `vendored/bridge/LICENSE` and
`vendored/bridge/NOTICE.md` for the upstream notice and the local modifications.
