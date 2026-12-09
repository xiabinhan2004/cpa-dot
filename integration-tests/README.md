# Isolated Windows CPA integration test

Run on Windows with Node.js and PowerShell 5.1 or later. Supply the freshly built Windows x64 DLL and the CPA v8.0.16 executable. The harness copies the executable, DLL and fake worker into a new temporary directory; it uses a separate empty CPA OAuth directory and a fixture-only authentication file. It inherits no account or proxy environment settings and disables model catalog downloads and management-panel updates. The HTTP(S) proxy is set to an unusable loopback address; OS firewall rules are needed to enforce network isolation for programs that bypass the proxy.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File 'F:\code\插件\dot\integration-tests\run-integration.ps1' -CpaExe 'F:\code\CPA-manager\cli-proxy-api.exe' -DotDll 'F:\code\插件\dot\target\release\cpa_dot.dll'
```

`-NodeExe` selects a specific Node executable and `-TimeoutSeconds` controls the startup deadline. The older `run-local-e2e.py DLL CPA_EXE` entry point forwards to the same PowerShell harness. The test exits nonzero on failure. It prints and retains its fresh temporary evidence directory on both success and failure; it never recursively deletes any directory. Artifacts contain generated fixture values only and include `manifest.json`, `verification.json`, `harness-result.json`, `worker-events.jsonl`, the four mock responses in `response-*.txt`, the combined startup stdout/stderr in `cpa-stdio.log`, and CPA's file log under `oauth/logs`.

The test checks the native-load log, eight prefixed models, non-streaming and streaming chat completions and responses, protocol-correct mock content, every worker chunk/ack pair, the fixture credential, and unprefixed-model fallthrough. A Windows Job Object owns the suspended CPA process before it starts; closing the job terminates and waits for its worker descendants. The listener port is OS-selected but not reserved during CPA startup; the verifier checks the listener's PID before issuing requests. A port collision fails the run rather than targeting an existing CPA process.
