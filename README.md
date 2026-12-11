# CPA ChatGPT Dot

CLIProxyAPI native plugin that serves ChatGPT Dot models through one selected Codex/ChatGPT
authentication JSON file. Requests are routed by the `dot/` model prefix; the plugin never creates,
refreshes, or rewrites credentials.

## What it does

- Registers the full bridge catalogue as `dot/<id>`: eight text models (`gpt-6.2-sol`,
  `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-luna`, `gpt-6-astra`,
  `gpt-5.6-luna`) plus the image model `gpt-image-2`.
- Claims `model.route` only for `dot/`-prefixed models and executes them through its own executor,
  so no separate `dot` provider auth record is required.
- Accepts `openai` (chat completions), `openai-response` (responses) and `claude` (messages)
  requests, including streaming, tool-call continuation, structured output, reasoning effort,
  service tiers, extended context windows, and direct Codex image generation. Unsupported request
  options are rejected; API output-token limits are validated but advisory because the Dot transport
  has no equivalent field.
- Runs the protocol translation and the Dot transport in a Node.js worker that talks to CLIProxyAPI
  through host callbacks, so all upstream traffic uses CPA's HTTP client and request logging.

Unprefixed model names are not handled by this plugin; CPA keeps resolving them normally.

## Requirements

- CLIProxyAPI 8.0.16 (`a2976eb8`) on Windows, Linux, macOS, or FreeBSD for the platform the library
  was built for.
- Node.js 22 or newer, installed separately. The release archive does not bundle Node.
- One or more Codex/ChatGPT authentication JSON files that contain `access_token` and, when
  available, `account_id`/`id_token`. Both the flat layout and the `tokens`-wrapped layout are read.
  Files are opened on every request, never refreshed, and never modified.
- Choose one path directly, or configure multiple candidates and explicitly select one by index.
  The plugin does not rotate, schedule, or fail over between accounts.

## Install

1. Put the platform library in the plugin directory CPA scans, for example
   `plugins/windows/amd64/dot-v0.1.5.dll`. CPA derives the plugin ID from the file name, so a file
   named `dot-v<version>.<ext>` registers as plugin `dot`, while `cpa_dot.dll` would register as
   `cpa_dot`. Only `<plugins.dir>/<goos>/<goarch>/` and `<plugins.dir>/` are scanned, and a relative
   `plugins.dir` is resolved against the CPA working directory.
2. Extract the `worker/` directory from the archive somewhere stable. The CPA plugin store installs
   only the root library, so this step is manual.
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
      auth_path: "C:/cpa-creds/codex-auth.json"       # selected absolute path, read per request
      request_timeout_secs: 300                       # optional, 1-86400
```

Use forward slashes or escaped backslashes in those paths. The plugin rejects a relative or missing
`worker_path` and a relative `auth_path`. Configuration is parsed at registration and again on every
reconfigure, and a changed configuration stops the previous worker.

Alternatively, replace `auth_path` with `auth_paths` and explicitly select a file with `auth_index`:

```yaml
      auth_paths:
        - "C:/cpa-creds/codex-primary.json"
        - "C:/cpa-creds/codex-secondary.json"
      auth_index: 1  # zero-based: selects codex-secondary.json; use 0 for the primary
```

`auth_index` is required when more than one path is configured. Missing, negative, non-integer, or
out-of-range selections are rejected rather than selecting another account. A one-file configuration
remains compatible without `auth_index`. To switch accounts, change the index (or replace `auth_path`)
and reconfigure CPA; the worker restarts, so its in-memory conversation state is discarded. The
plugin never falls back to another file or refreshes the selected credential. Existing multi-file
configurations from 0.1.3 must add `auth_index` before upgrading.

### Management menu

When the plugin is registered, CPA's plugin list includes **Dot 账号设置**, linking to
`/v0/resource/plugins/dot/settings`. Open it, enter the CPA management key, load the account list,
select a file-backed Codex account, and set the worker path, Node executable, and timeout. The page
validates the account and settings before saving, and polls the runtime until it matches the saved
configuration. If the configuration was already active, a match does not confirm a new reload. This
does not start the worker or verify the upstream; send a request separately.
The management key stays in page memory and is cleared on refresh or close. The page may be embedded
only by a same-origin management panel; open its URL directly for a cross-origin panel. Use HTTPS or a
trusted local connection when entering the key. The static page is public; its account, validation,
runtime, and configuration APIs require the CPA
management key. Account details are read from the host list and exclude credential tokens.

Saving selects one `auth_path` and removes any previous `auth_paths` and `auth_index`; unrelated
settings such as `enabled`, `priority`, and store metadata are preserved. CPA writes the configuration
and reloads it asynchronously. Changing it restarts the worker, interrupting active requests and
clearing in-memory conversation state. Validation and saving are separate operations, so a concurrent
configuration or filesystem change can still cause reload to fail. If the page reports that activation
was not confirmed, inspect CPA logs and correct the configuration through CPA's plugin config editor.
Only accounts with an available backing file can be selected here; direct file paths can still be
configured manually as shown above. This feature does not add account refresh or automatic failover.

Then request a model with its prefix:

```sh
curl http://127.0.0.1:8317/v1/chat/completions \
  -H "Authorization: Bearer $CPA_KEY" -H "Content-Type: application/json" \
  -d '{"model":"dot/gpt-6.2-sol","messages":[{"role":"user","content":"hi"}]}'
```

## Behaviour and limits

- Streaming chat completions reach CPA as individual JSON chunks; CPA adds the SSE framing and the
  trailing `[DONE]`. Responses and Anthropic streaming keep their SSE frames.
- A stream that fails after its headers were sent reports the failure inside the protocol stream
  (`event: error` plus `response.failed`, or the Anthropic error frame) instead of contradicting the
  `200` already sent. Those messages are fixed sentences plus the upstream status code, so upstream
  error text cannot echo credentials.
- Tool calls are parked one at a time. A second concurrent tool call in the same turn is rejected
  with HTTP 400 rather than silently dropped; resume the parked call first.
- `previous_response_id` continuation and tool continuation share one in-memory session store per
  worker process. State is lost when the worker restarts, and one deployment serves one account.
- Image generation uses the direct Codex image endpoint. It does not fall back to a text-model tool
  turn when that endpoint is unavailable; direct `/v1/images/*` routes are not declared by this plugin.
  Chat and Anthropic return generated images as Markdown data URLs; Responses returns an image item.
  Image responses are buffered before streaming begins.
- An empty Attach stream is reattached once before output. A retryable upstream error is also retried
  before output, but terminates after output because replayed deltas have no stable sequence IDs.
- `executor.count_tokens` is not implemented and answers HTTP 501, so `/v1/messages/count_tokens` is
  unavailable for this plugin.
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
- `DOT_UPSTREAM_OVERRIDE=127.0.0.1:<port>` redirects the allowlisted hosts to a loopback fixture for
  isolated verification. Leave it unset in production.
- Model IDs are a static catalogue based on the reference bridge and can change upstream. A listed
  model is not guaranteed to be available for the selected account.

## Build

```sh
cargo build --release   # target/<triple>/release/{cpa_dot.dll,libcpa_dot.so,libcpa_dot.dylib}
node --test "test/*.test.mjs"  # worker tests against a simulated host
```

Windows needs the MSVC target or a GNU toolchain with MinGW; Linux and macOS need their platform C
toolchain. The library links only system libraries (`bcryptprimitives`, `KERNEL32`, `msvcrt`, `ntdll`,
`USERENV`, `WS2_32` on Windows), so no extra runtime DLL ships beside it.

`integration-tests/` runs the real CPA binary against the built library:

```powershell
# Simulated worker: proves native loading, model registration, routing and IPC framing.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File integration-tests/run-integration.ps1 `
  -CpaExe 'C:\path\to\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll'

# Real worker: stages the shipped worker, maps the Codex host to a loopback
# fixture, and asserts non-streaming plus streaming responses end to end.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File integration-tests/run-real-worker.ps1 `
  -CpaExe 'C:\path\to\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll'
```

`scripts/package.mjs` builds the release archive for the current platform, verifies its contents, and
smoke-tests the packaged library through the ABI in `scripts/smoke.c`.
`.github/workflows/release.yml` builds and tests Linux (amd64, arm64), Windows (amd64), macOS
(amd64, arm64) and FreeBSD (amd64) natively, then publishes a release with checksums when a `v*`
tag matching the Cargo version is pushed.

## Licensing

The plugin code is provided as-is under the MIT license. The repository retains an unmodified copy of
[chatgpt-dot-bridge](https://github.com/DaBinBinah/chatgpt-dot-bridge) for reference and attribution;
its modules are not loaded by the plugin or included in release packages.
