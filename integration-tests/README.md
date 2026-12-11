# Isolated Windows CPA integration tests

Both harnesses run on Windows with Node.js and PowerShell 5.1 or later. Supply the freshly built
Windows x64 DLL and the CPA v8.0.16 executable. Each copies the executable, the DLL and its worker
fixtures into a new temporary directory, uses a separate CPA OAuth directory and fixture-only
authentication files, explicitly selects the second file, disables model catalogue downloads and
management-panel updates, and never touches a running CPA instance.

`run-integration.ps1` uses a simulated worker (`fake-worker.cjs`). It proves native loading, model
registration, `dot/` routing, explicit selection of the second authentication file, IPC framing, chunk
acknowledgement and unprefixed-model fallthrough without depending on the real worker. It also verifies
menu registration, management-key access control, account list redaction, invalid settings rejection,
configuration preservation, asynchronous reload, and execution with the newly selected fixture account.

`run-real-worker.ps1` stages the current checkout's `worker/` in the same layout as the release archive,
starts a loopback fixture upstream (`fake-upstream.cjs`), and points the worker at it with
`DOT_UPSTREAM_OVERRIDE`. It asserts that the image model is registered, that a
non-streaming chat completion returns the fixture text, that a streaming Responses request carries
`response.output_text.delta` and `response.completed`, that an image request returns fixture image
bytes, and that the upstream received `Prewarm`, `Attach`, `AddUserMessage` and the image request,
all with the explicitly selected second fixture credential. It then changes accounts through the
management API and verifies that the real worker sends the newly selected fixture credential upstream.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'integration-tests\run-integration.ps1' `
  -CpaExe 'F:\code\CPA-manager\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll'

powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'integration-tests\run-real-worker.ps1' `
  -CpaExe 'F:\code\CPA-manager\cli-proxy-api.exe' -DotDll 'target\release\cpa_dot.dll'
```

`-NodeExe` selects a specific Node executable and `-TimeoutSeconds` controls the startup deadline.
Both harnesses exit nonzero on failure and print the evidence directory they retain on success and on
failure; neither recursively deletes any directory. Artifacts contain generated fixture values only
and include `harness-result.json`, `models.json`, the captured HTTP responses, `upstream-events.jsonl`,
`cpa-stdio.log`, and CPA's file log under `oauth/logs`.
