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
- A writable, executable temporary directory. Release libraries bundle Node.js and the worker scripts;
  the official Debian-based Linux container does not need Node.js or an internet connection to start
  them. FreeBSD's bundled Node depends on system libraries from the FreeBSD `node22` package.
- One or more Codex/ChatGPT authentication JSON files that contain `access_token` and, when
  available, `account_id`/`id_token`. Both the flat layout and the `tokens`-wrapped layout are read.
  Files are opened on every request, never refreshed, and never modified.
- Choose one path directly, or configure multiple candidates and explicitly select one by index.
  The plugin does not rotate, schedule, or fail over between accounts.

## Install

1. Enable CPA's global `plugins.enabled` setting and add the Dot store source shown below. Install Dot
   through CPA's plugin store, or put the platform library in the directory CPA scans, for example
   `plugins/windows/amd64/dot-v0.1.9.dll`. CPA derives the plugin ID from the filename;
   `dot-v<version>.<ext>` registers as `dot`. A relative `plugins.dir` is resolved against CPA's working
   directory. The built-in official catalogue does not currently include Dot.
2. Open **Dot 账号设置** from CPA's plugin list, enter the management key, read the account list and
   save a file-backed Codex account. No worker or Node paths are required in an official release.
3. Send a request using a `dot/` model to verify that the selected account can use it upstream.

```yaml
plugins:
  enabled: true
  dir: "plugins"
  store-sources:
    - "https://raw.githubusercontent.com/xiabinhan2004/cpa-dot/main/registry.json"
```

Merge these fields into CPA's existing configuration rather than duplicating `plugins`. The store source
is a one-time prerequisite; it does not modify the official catalogue or install Node in the container.

The plugin store installs only the root library. That library contains its own Node runtime and worker,
so no other files need to be copied into an original Debian-based CPA Docker container. The bundled
runtime increases the compressed plugin download to tens of megabytes; CPA holds the archive and library
in memory during installation. On first request, the plugin extracts the runtime into a private temporary
directory, starts the worker, and removes the directory after a normal shutdown. The CPA process needs an
executable writable temporary directory; set `TMPDIR` before
starting CPA if the default is read-only or mounted `noexec`. An abrupt process termination can leave a
`cpa-dot-*` temporary directory behind. Docker container recreation removes files in its writable layer.

For manual configuration instead of the management page:

```yaml
plugins:
  enabled: true
  dir: "plugins"
  configs:
    dot:
      enabled: true
      model_access_enabled: true  # set false to hide and stop Dot models without disabling the UI
      auth_path: "/root/.cli-proxy-api/example.json"
```

`auth_path` is an absolute path inside the CPA process or container, read on every request. Official
bundled builds always use their embedded worker and Node, ignoring legacy `worker_path` and `node_path`
even when those files are missing. Existing account selection and other settings remain unchanged; the
legacy keys stay in CPA's configuration until removed or an account is saved from the management page.
Explicit external runtime paths remain available only in development builds without bundled Node.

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
select a file-backed Codex account, and save. The page validates the account before saving and polls
the runtime until it matches the saved configuration. If the configuration was already active, a
match does not confirm a new reload. This does not start the worker or verify the upstream; send a
request separately. The **Dot 模型访问** control independently persists `model_access_enabled` and
retains the account selection. Its default is `true`, including for existing configurations. Set it to
`false` to hide the plugin's registered models and stop requests handled by Dot while retaining this
management page. It is distinct from CPA's `plugins.configs.dot.enabled`, which disables the plugin and
its management page. A setting change stops the worker, interrupts active requests, and clears its
in-memory sessions; CPA applies configuration changes asynchronously. Other plugins or providers may
still recognize the same model name according to their own routing rules.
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
  trailing `[DONE]`. A final usage chunk is included only when requested with
  `stream_options.include_usage: true` and actual usage is available. Responses and Anthropic streaming
  keep their SSE frames. Chat accepts `store: false`, but does not persist completions.
- Validated assistant reasoning replay fields are omitted when folding a new conversation; a pending
  tool continuation resumes the original cloud thread. Completed tool rounds are represented as text
  in a new thread rather than restored as native tool calls. A trailing tool result requires its original
  pending call in the same worker; after a restart or session expiry, it fails rather than silently starting
  a new thread. For compatibility with pi-ai, a user message consisting of the exact text `Attached
  image(s) from tool result:` followed only by images, immediately after a single tool result, is merged
  into that result; Chat does not mark such messages separately, so the same user-authored sequence is
  interpreted identically. History budgeting estimates each image at 3,200 tokens; actual upstream image
  costs and request-size limits can differ.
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
# Compress the target platform's Node 22 executable and pass the absolute path at build time.
gzip -c /absolute/path/to/node > /tmp/dot-node.gz
DOT_EMBEDDED_NODE_GZ=/tmp/dot-node.gz cargo build --release
node --test "test/*.test.mjs"
```

Builds without `DOT_EMBEDDED_NODE_GZ` are development builds and require an explicitly configured
external `node_path`; they may also use a valid absolute `worker_path`. Published builds set this variable
for each native platform and ignore both external runtime paths. The included
`NODE-LICENSE.txt` covers the pinned Node.js release and its third-party notices; set
`DOT_NODE_LICENSE_PATH` to the matching license file when bundling a different Node build.

Windows needs the MSVC target or a GNU toolchain with MinGW; Linux and macOS need their platform C
toolchain. The library links only system libraries (`bcryptprimitives`, `KERNEL32`, `msvcrt`, `ntdll`,
`USERENV`, `WS2_32` on Windows), so no extra runtime DLL ships beside it.

`integration-tests/` runs the real CPA binary against the built library:

```powershell
# Simulated worker: use a separate development build without an embedded Node runtime.
Remove-Item Env:DOT_EMBEDDED_NODE_GZ -ErrorAction SilentlyContinue
cargo build --release --target x86_64-pc-windows-msvc --target-dir target/dev-integration
powershell.exe -NoProfile -ExecutionPolicy Bypass -File integration-tests/run-integration.ps1 `
  -CpaExe 'C:\path\to\cli-proxy-api.exe' -DotDll 'target\dev-integration\x86_64-pc-windows-msvc\release\cpa_dot.dll'

# Real worker: use the bundled release build with a loopback upstream fixture.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File integration-tests/run-real-worker.ps1 `
  -CpaExe 'C:\path\to\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll' -BundledRuntime
```

`scripts/package.mjs` builds the release archive for the current platform, verifies its contents, and
smoke-tests the packaged library through the ABI in `scripts/smoke.c`.
`.github/workflows/release.yml` builds and tests Linux (amd64, arm64), Windows (amd64), macOS
(amd64, arm64) and FreeBSD (amd64) natively, then publishes a release with checksums when a `v*`
tag matching the Cargo version is pushed.

## Licensing

The plugin code is provided as-is under the MIT license. Each release archive includes the Node.js
license and third-party notices. Since CPA installs only the dynamic library, the installed plugin also
serves these texts at `/v0/resource/plugins/dot/licenses`; the settings page links to them. FreeBSD
release builds use the license supplied with their `node22` package.

The repository retains an unmodified copy of
[chatgpt-dot-bridge](https://github.com/DaBinBinah/chatgpt-dot-bridge) for reference and attribution;
its modules are not loaded by the plugin or included in release packages.
