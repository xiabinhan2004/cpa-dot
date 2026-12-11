[CmdletBinding()]
param(
  [string]$CpaExe = 'F:\code\CPA-manager\cli-proxy-api.exe',
  [string]$DotDll = '',
  [string]$NodeExe = '',
  [string]$DshPiModule = '',
  [string]$BaselineWorkerDir = '',
  [switch]$BundledRuntime,
  [switch]$MigrateLegacyRuntime,
  [switch]$MissingLegacyRuntime,
  [ValidateRange(5, 180)][int]$TimeoutSeconds = 60
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $DotDll) { $DotDll = Join-Path $here '..\target\x86_64-pc-windows-msvc\release\cpa_dot.dll' }
$repoRoot = (Get-Item $here).Parent.FullName
$root = Join-Path ([System.IO.Path]::GetTempPath()) ('dot-real-' + [Guid]::NewGuid().ToString('N'))
$upstreamProc = $null
$cpaProc = $null
$success = $false
$reason = 'The test did not finish.'

function Assert-ExistingFile([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Label not found: $Path" }
  return (Get-Item -LiteralPath $Path).FullName
}
function Write-Utf8([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}
function Reserve-Port {
  $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port } finally { $listener.Stop() }
}

try {
  if ($env:OS -ne 'Windows_NT') { throw 'This harness requires Windows.' }
  $CpaExe = Assert-ExistingFile $CpaExe 'CPA executable'
  $DotDll = Assert-ExistingFile $DotDll 'Dot DLL'
  if (-not $NodeExe) { $NodeExe = (Get-Command node.exe -ErrorAction Stop).Source }
  $NodeExe = Assert-ExistingFile $NodeExe 'Node executable'
  $upstreamScript = Assert-ExistingFile (Join-Path $here 'fake-upstream.cjs') 'Fake upstream'
  if ($MigrateLegacyRuntime -and -not $BundledRuntime) { throw 'MigrateLegacyRuntime requires BundledRuntime' }
  if ($MissingLegacyRuntime -and -not $MigrateLegacyRuntime) { throw 'MissingLegacyRuntime requires MigrateLegacyRuntime' }
  if ($BaselineWorkerDir -and (-not $DshPiModule -or $BundledRuntime -or $MigrateLegacyRuntime)) {
    throw 'BaselineWorkerDir requires DshPiModule and an external worker runtime'
  }

  [void][System.IO.Directory]::CreateDirectory($root)
  Write-Host "Evidence directory: $root"
  foreach ($name in @('plugins\windows\amd64', 'oauth', 'fixture', 'profile', 'temp', 'state')) {
    [void][System.IO.Directory]::CreateDirectory((Join-Path $root $name))
  }
  Copy-Item -LiteralPath $CpaExe -Destination (Join-Path $root 'cli-proxy-api.exe')
  Copy-Item -LiteralPath $DotDll -Destination (Join-Path $root 'plugins\windows\amd64\dot.dll')
  if (-not $BundledRuntime) {
    [void][System.IO.Directory]::CreateDirectory((Join-Path $root 'worker'))
    $workerSource = if ($BaselineWorkerDir) { $BaselineWorkerDir } else { Join-Path $repoRoot 'worker' }
    foreach ($file in @('index.mjs', 'host-fetch.mjs', 'adapt.mjs', 'dot-client.mjs', 'request.mjs', 'response.mjs', 'session.mjs', 'image.mjs')) {
      Copy-Item -LiteralPath (Assert-ExistingFile (Join-Path $workerSource $file) "Worker module $file") -Destination (Join-Path $root "worker\$file")
    }
  } elseif ($MigrateLegacyRuntime -and -not $MissingLegacyRuntime) {
    [void][System.IO.Directory]::CreateDirectory((Join-Path $root 'worker'))
    Write-Utf8 (Join-Path $root 'worker\index.mjs') "process.stderr.write('unexpected legacy worker'); process.exit(41);`n"
    Copy-Item -LiteralPath (Assert-ExistingFile (Join-Path $env:SystemRoot 'System32\cmd.exe') 'Poison legacy Node') -Destination (Join-Path $root 'legacy-node.exe')
  }
  $authPath = Join-Path $root 'oauth\auth.json'
  $otherAuthPath = Join-Path $root 'oauth\other-auth.json'
  Write-Utf8 $otherAuthPath '{"type":"codex","email":"secondary@example.test","access_token":"wrong-real-worker-token","account_id":"wrong-real-worker-account"}'
  Write-Utf8 $authPath '{"type":"codex","email":"primary@example.test","access_token":"fixture-real-worker-token","account_id":"fixture-real-account"}'

  $upstreamPort = Reserve-Port
  $upstreamRecord = Join-Path $root 'upstream-events.jsonl'
  $savedPort = $env:DOT_UPSTREAM_PORT
  $savedRecord = $env:DOT_UPSTREAM_RECORD
  $env:DOT_UPSTREAM_PORT = "$upstreamPort"
  $env:DOT_UPSTREAM_RECORD = $upstreamRecord
  try {
    $upstreamProc = Start-Process -FilePath $NodeExe -ArgumentList @($upstreamScript) -PassThru -NoNewWindow
  } finally {
    $env:DOT_UPSTREAM_PORT = $savedPort
    $env:DOT_UPSTREAM_RECORD = $savedRecord
  }
  Start-Sleep -Milliseconds 800

  $port = Reserve-Port
  $key = 'fixture-cpa-' + [Guid]::NewGuid().ToString('N')
  $managementKey = 'fixture-management-' + [Guid]::NewGuid().ToString('N')
  $configPath = Join-Path $root 'config.yaml'
  $cpaLog = Join-Path $root 'cpa-stdio.log'
  $forward = { param($p) $p.Replace('\', '/') }
  $legacyNode = if ($MigrateLegacyRuntime) { Join-Path $root 'legacy-node.exe' } else { $NodeExe }
  $runtimeConfig = if ($BundledRuntime -and -not $MigrateLegacyRuntime) { '' } else { @"
      worker_path: "$(& $forward (Join-Path $root 'worker/index.mjs'))"
      node_path: "$(& $forward $legacyNode)"
"@ }
  $cfg = @"
config-version: 8
server:
  host: "127.0.0.1"
  port: $port
  discovery:
    enabled: false
management:
  secret-key: "$managementKey"
  disable-control-panel: true
  disable-auto-update-panel: true
access:
  api-keys: ["$key"]
oauth:
  auth-dir: "$(& $forward (Join-Path $root 'oauth'))"
requests:
  proxy-url: ""
routing:
  retry:
    request-retry: 0
observability:
  logs:
    debug: false
    logging-to-file: true
    request-log: false
  usage:
    usage-statistics-enabled: false
plugins:
  enabled: true
  dir: "$(& $forward (Join-Path $root 'plugins'))"
  configs:
    dot:
      enabled: true
      priority: 1
$runtimeConfig
      auth_paths:
        - "$(& $forward $otherAuthPath)"
        - "$(& $forward $authPath)"
      auth_index: 1
      request_timeout_secs: 30
"@
  Write-Utf8 $configPath $cfg

  # DOT_UPSTREAM_OVERRIDE lets the worker reach the loopback fixture while keeping the
  # production host allowlist; production never sets it.
  $env:DOT_UPSTREAM_OVERRIDE = "127.0.0.1:$upstreamPort"
  $savedPath = $env:PATH
  if ($BundledRuntime) { $env:PATH = (Join-Path $env:SystemRoot 'System32') }
  try {
    $cpaProc = Start-Process -FilePath (Join-Path $root 'cli-proxy-api.exe') -ArgumentList @('-config', $configPath, '-local-model') `
      -WorkingDirectory (Join-Path $root 'state') -PassThru -NoNewWindow `
      -RedirectStandardOutput $cpaLog -RedirectStandardError (Join-Path $root 'cpa-stderr.log')
  } finally {
    $env:PATH = $savedPath
    Remove-Item Env:\DOT_UPSTREAM_OVERRIDE -ErrorAction SilentlyContinue
  }
  Write-Host "Started isolated CPA pid=$($cpaProc.Id) port=$port upstream=$upstreamPort"

  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    if ($cpaProc.HasExited) { throw "Isolated CPA exited during startup with code $($cpaProc.ExitCode)" }
    if (Get-Content $cpaLog -ErrorAction SilentlyContinue | Select-String -SimpleMatch "API server started successfully on: 127.0.0.1:$port") { break }
    Start-Sleep -Milliseconds 200
  }
  if (-not (Get-Content $cpaLog | Select-String -SimpleMatch "API server started successfully on: 127.0.0.1:$port")) {
    throw 'Isolated CPA did not start listening'
  }
  if (-not (Get-Content $cpaLog | Select-String -SimpleMatch 'pluginhost: plugin loaded') ) {
    throw 'Isolated CPA did not load the Dot plugin'
  }

  if ($DshPiModule) {
    $DshPiModule = Assert-ExistingFile $DshPiModule 'DSH rc.3 pi-ai module'
    $mode = if ($BaselineWorkerDir) { 'baseline-400' } else { 'success' }
    & $NodeExe (Join-Path $here 'dsh-rc3.mjs') "http://127.0.0.1:$port" $key $DshPiModule $mode (Join-Path $root 'worker')
    if ($LASTEXITCODE -ne 0) { throw "DSH rc.3 client integration failed with exit code $LASTEXITCODE" }
    if ($BaselineWorkerDir) {
      if (Test-Path -LiteralPath $upstreamRecord) { throw 'Rejected baseline request unexpectedly reached the upstream' }
      $success = $true
      $reason = 'DSH rc.3 HTTP 400 reproduced with the supplied old worker and did not reach upstream.'
      return
    }
  }

  $headers = @{ Authorization = "Bearer $key" }
  $models = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v1/models" -Headers $headers -TimeoutSec 20
  $ids = @($models.data | ForEach-Object { $_.id })
  foreach ($required in @('dot/gpt-6.2-sol', 'dot/gpt-image-2')) {
    if ($ids -notcontains $required) { throw "model not registered: $required" }
  }

  $chatBody = @{ model = 'dot/gpt-6.2-sol'; stream = $false; messages = @(@{ role = 'user'; content = 'fixture-real-worker' }) } | ConvertTo-Json -Depth 6
  $chat = Invoke-WebRequest -Uri "http://127.0.0.1:$port/v1/chat/completions" -Method POST -Headers $headers `
    -ContentType 'application/json' -Body $chatBody -TimeoutSec 40 -UseBasicParsing
  Write-Utf8 (Join-Path $root 'response-chat.txt') $chat.Content
  if ($chat.StatusCode -ne 200) { throw "chat status $($chat.StatusCode)" }
  $chatJson = $chat.Content | ConvertFrom-Json
  if ($chatJson.choices[0].message.content -ne 'UPSTREAM_OK') { throw "unexpected chat content: $($chat.Content)" }

  $streamBody = @{ model = 'dot/gpt-6.2-sol'; stream = $true; input = 'fixture-real-worker' } | ConvertTo-Json -Depth 6
  $stream = Invoke-WebRequest -Uri "http://127.0.0.1:$port/v1/responses" -Method POST -Headers $headers `
    -ContentType 'application/json' -Body $streamBody -TimeoutSec 40 -UseBasicParsing
  Write-Utf8 (Join-Path $root 'response-stream.txt') $stream.Content
  if ($stream.StatusCode -ne 200) { throw "stream status $($stream.StatusCode)" }
  if ($stream.Content -notmatch 'response\.output_text\.delta') { throw 'stream did not carry an output delta' }
  if ($stream.Content -notmatch 'response\.completed') { throw 'stream did not complete' }

  $imageBody = @{ model = 'dot/gpt-image-2'; stream = $false; messages = @(@{ role = 'user'; content = 'draw fixture' }) } | ConvertTo-Json -Depth 6
  $image = Invoke-WebRequest -Uri "http://127.0.0.1:$port/v1/chat/completions" -Method POST -Headers $headers `
    -ContentType 'application/json' -Body $imageBody -TimeoutSec 40 -UseBasicParsing
  Write-Utf8 (Join-Path $root 'response-image.txt') $image.Content
  if ($image.StatusCode -ne 200 -or $image.Content -notmatch 'data:image/png;base64,aGVsbG8=') { throw 'image response was invalid' }

  $events = Get-Content $upstreamRecord -ErrorAction SilentlyContinue
  if ($events | Select-String -SimpleMatch '"method":"InvalidCredential"') { throw 'upstream received the wrong authentication file' }
  foreach ($event in $events) {
    if (($event | ConvertFrom-Json).credential -ne 'selected') { throw 'upstream credential was not the selected file' }
  }
  foreach ($expected in @('"method":"Prewarm"', '"method":"Attach"', '"method":"AddUserMessage"', '"method":"Image"')) {
    if (-not ($events | Select-String -SimpleMatch $expected)) { throw "upstream did not receive $expected" }
  }

  $managementHeaders = @{ Authorization = "Bearer $managementKey" }
  $accounts = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/accounts" -Headers $managementHeaders -TimeoutSec 20
  $other = @($accounts.accounts | Where-Object { $_.name -eq 'other-auth.json' -and $_.selectable })
  if ($other.Count -ne 1) { throw 'Secondary fixture account is not available in the management list' }
  $runtimeBefore = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/runtime" -Headers $managementHeaders -TimeoutSec 20
  if ($BundledRuntime -and -not $runtimeBefore.bundled_node_available) { throw 'Release DLL does not contain Node' }
  if ($MigrateLegacyRuntime) {
    if ($runtimeBefore.worker_path -or $runtimeBefore.node_path -ne 'node') { throw 'Legacy runtime paths were not ignored' }
    if ($runtimeBefore.auth_path.Replace('\', '/') -ne (& $forward $authPath) -or $runtimeBefore.request_timeout_secs -ne 30 -or -not $runtimeBefore.model_access_enabled) {
      throw 'Existing account selection or other settings changed during runtime migration'
    }
    $beforeSave = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/config" -Headers $managementHeaders -TimeoutSec 20
    if (-not $beforeSave.worker_path -or -not $beforeSave.node_path -or $beforeSave.auth_paths.Count -ne 2 -or $beforeSave.auth_index -ne 1 -or $beforeSave.priority -ne 1) {
      throw 'Legacy configuration was unexpectedly changed before account save'
    }
  }
  $workerPath = if ($BundledRuntime) { '' } else { $runtimeBefore.worker_path }
  $nodePath = if ($BundledRuntime) { 'node' } else { $runtimeBefore.node_path }
  $settings = @{ worker_path = $workerPath; node_path = $nodePath; auth_path = $other[0].path; request_timeout_secs = 30 }
  $validation = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/validate" -Method POST -Headers $managementHeaders `
    -ContentType 'application/json' -Body ($settings | ConvertTo-Json -Compress) -TimeoutSec 20
  if (-not $validation.valid) { throw 'Secondary fixture account validation failed' }
  $patch = @{ auth_path = $settings.auth_path; auth_paths = $null; auth_index = $null }
  if ($BundledRuntime) { $patch.worker_path = $null; $patch.node_path = $null }
  $saved = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/config" -Method PATCH -Headers $managementHeaders `
    -ContentType 'application/json' -Body ($patch | ConvertTo-Json -Compress) -TimeoutSec 20
  if ($saved.status -ne 'ok') { throw 'Secondary fixture account save failed' }
  $reloaded = $false
  $reloadDeadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $reloadDeadline) {
    try {
      $runtime = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/runtime" -Headers $managementHeaders -TimeoutSec 3
      if ($runtime.accepting -and $runtime.auth_path -eq $settings.auth_path -and $runtime.worker_path -eq $settings.worker_path) { $reloaded = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 250
  }
  if (-not $reloaded) { throw 'Secondary fixture account did not become active' }
  if ($BundledRuntime) {
    $persisted = Invoke-RestMethod -Uri "http://127.0.0.1:$port/v0/management/plugins/dot/config" -Headers $managementHeaders -TimeoutSec 20
    if ($persisted.worker_path -or $persisted.node_path) { throw 'Legacy runtime paths remain after account save' }
  }
  $afterCount = $events.Count
  $after = Invoke-WebRequest -Uri "http://127.0.0.1:$port/v1/chat/completions" -Method POST -Headers $headers `
    -ContentType 'application/json' -Body $chatBody -TimeoutSec 40 -UseBasicParsing
  if ($after.StatusCode -ne 200 -or ($after.Content | ConvertFrom-Json).choices[0].message.content -ne 'UPSTREAM_OK') { throw 'Chat failed after account switch' }
  $afterEvents = @(Get-Content $upstreamRecord | Select-Object -Skip $afterCount)
  if ($afterEvents.Count -eq 0 -or @($afterEvents | ForEach-Object { (($_ | ConvertFrom-Json).credential) } | Where-Object { $_ -ne 'other' }).Count -gt 0) {
    throw 'Upstream did not receive the newly selected fixture credential'
  }
  Write-Host 'Real worker account switch reached upstream with the selected fixture credential'
  $success = $true
  $reason = 'Real worker served chat, Responses streaming, and image requests, then switched credentials through management.'
} catch {
  $reason = $_.Exception.Message
  Write-Host "Real-worker integration failure: $reason"
} finally {
  if ($cpaProc -and -not $cpaProc.HasExited) {
    try {
      $owned = Get-CimInstance Win32_Process -Filter "ProcessId=$($cpaProc.Id)"
      $expected = Join-Path $root 'cli-proxy-api.exe'
      if ($owned -and $owned.ExecutablePath -eq $expected) {
        & taskkill.exe /PID $cpaProc.Id /T /F | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Failed to stop isolated CPA process tree' }
        $cpaProc.WaitForExit()
      } elseif ($owned) { throw 'Isolated CPA process identity changed during cleanup' }
    } catch { $success = $false; $reason = 'CPA cleanup failed: ' + $_.Exception.Message }
  }
  if ($upstreamProc -and -not $upstreamProc.HasExited) {
    try { $upstreamProc.Kill(); $upstreamProc.WaitForExit() }
    catch { $success = $false; $reason = 'Upstream cleanup failed: ' + $_.Exception.Message }
  }
  if (Test-Path -LiteralPath $root -PathType Container) {
    Write-Utf8 (Join-Path $root 'harness-result.json') (([ordered]@{ success = $success; reason = $reason }) | ConvertTo-Json -Compress)
    Write-Host "Evidence retained: $root"
  }
}
if (-not $success) { exit 1 }
