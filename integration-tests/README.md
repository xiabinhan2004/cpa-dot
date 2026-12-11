# Isolated CPA integration tests

`run-container.mjs` runs the original `eceasy/cli-proxy-api:v8.0.16` image with a local fixture-only
store and upstream. It installs the Linux archive through CPA's store, selects a generated account via
management APIs and verifies a successful `dot/` request, stale legacy paths across restart, and model
access toggle without Node in the image. Linux CI runs this
for both release architectures. It requires Docker, host networking and a free local port 24817; it
creates and removes its own temporary container and fixture files.

```sh
node integration-tests/run-container.mjs dist/dot_0.1.9_linux_amd64.zip
```

## Windows

Both harnesses run on Windows with Node.js and PowerShell 5.1 or later. Supply the freshly built
Windows x64 DLL and the CPA v8.0.16 executable. Each copies the executable, the DLL and its worker
fixtures into a new temporary directory, uses a separate CPA OAuth directory and fixture-only
authentication files, explicitly selects the second file, disables model catalogue downloads and
management-panel updates, and never touches a running CPA instance.

`run-integration.ps1` uses a simulated worker (`fake-worker.cjs`) and requires a development DLL built
without `DOT_EMBEDDED_NODE_GZ`; a bundled release DLL ignores the external fixture path. It proves native
loading, model registration, `dot/` routing, explicit selection of the second authentication file, IPC framing, chunk
acknowledgement and unprefixed-model fallthrough without depending on the real worker. It also verifies
menu registration, management-key access control, account list redaction, invalid settings rejection,
configuration preservation, asynchronous reload, model hiding and request rejection while access is disabled,
re-enabling the models, and execution with the newly selected fixture account. Run it with
`-StartDisabledWithoutAccount` to save disabled access, restart CPA, and toggle without an account.

`run-real-worker.ps1` normally stages the checkout's `worker/` for a development DLL; `-BundledRuntime`
instead uses the runtime embedded in the supplied release DLL and removes Node from the CPA process PATH.
Add `-MigrateLegacyRuntime` to configure existing poison worker and Node paths, or add both
`-MigrateLegacyRuntime -MissingLegacyRuntime` to configure missing paths. Both verify a successful
request before account save, preserve account selection and other settings, and verify account switching.
It starts a
loopback fixture upstream (`fake-upstream.cjs`) and points the worker at it with
`DOT_UPSTREAM_OVERRIDE`. It asserts that the image model is registered, that a
non-streaming chat completion returns the fixture text, that a streaming Responses request carries
`response.output_text.delta` and `response.completed`, that an image request returns fixture image
bytes, and that the upstream received `Prewarm`, `Attach`, `AddUserMessage` and the image request,
all with the explicitly selected second fixture credential. It then changes accounts through the
management API and verifies that the real worker sends the newly selected fixture credential upstream.

```powershell
Remove-Item Env:DOT_EMBEDDED_NODE_GZ -ErrorAction SilentlyContinue
cargo build --release --target x86_64-pc-windows-msvc --target-dir target/dev-integration
powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'integration-tests\run-integration.ps1' `
  -CpaExe 'F:\code\CPA-manager\cli-proxy-api.exe' -DotDll 'target\dev-integration\x86_64-pc-windows-msvc\release\cpa_dot.dll'

# Use a separate DLL built with DOT_EMBEDDED_NODE_GZ for the bundled-runtime test.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'integration-tests\run-real-worker.ps1' `
  -CpaExe 'F:\code\CPA-manager\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll' -BundledRuntime
```

`-NodeExe` selects a specific Node executable. `-DshPiModule` optionally points to the installed DSH
rc.3 `@earendil-works/pi-ai/dist/api/openai-completions.js`; the harness invokes its actual
`streamSimple` client against the isolated CPA and verifies its serialized fields, streamed content,
measured usage, tool aliasing, and image-result continuation on the original thread. With
`-BaselineWorkerDir`, it copies a supplied old worker into the isolated test
and expects the rc.3 request to fail with HTTP 400 before the fixture upstream; it also checks which
captured request fields the old adapter rejects. These options use only generated fixture accounts and
the loopback upstream. `-TimeoutSeconds` controls the startup deadline.
Both harnesses exit nonzero on failure and print the evidence directory they retain on success and on
failure; neither recursively deletes any directory. Artifacts contain generated fixture values only
and include `harness-result.json`, `models.json`, the captured HTTP responses, `upstream-events.jsonl`,
`cpa-stdio.log`, and CPA's file log under `oauth/logs`.
