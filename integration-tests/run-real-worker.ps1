[CmdletBinding()]
param(
  [string]$CpaExe = 'F:\code\CPA-manager\cli-proxy-api.exe',
  [string]$DotDll = '',
  [string]$NodeExe = '',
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

  [void][System.IO.Directory]::CreateDirectory($root)
  Write-Host "Evidence directory: $root"
  foreach ($name in @('plugins\windows\amd64', 'oauth', 'fixture', 'profile', 'temp', 'state', 'worker')) {
    [void][System.IO.Directory]::CreateDirectory((Join-Path $root $name))
  }
  Copy-Item -LiteralPath $CpaExe -Destination (Join-Path $root 'cli-proxy-api.exe')
  Copy-Item -LiteralPath $DotDll -Destination (Join-Path $root 'plugins\windows\amd64\dot.dll')
  foreach ($file in @('index.mjs', 'host-fetch.mjs', 'adapt.mjs', 'dot-client.mjs', 'request.mjs', 'response.mjs', 'session.mjs', 'image.mjs')) {
    Copy-Item -LiteralPath (Join-Path $repoRoot "worker\$file") -Destination (Join-Path $root "worker\$file")
  }
  $authPath = Join-Path $root 'fixture\auth.json'
  $otherAuthPath = Join-Path $root 'fixture\other-auth.json'
  Write-Utf8 $otherAuthPath '{"access_token":"wrong-real-worker-token","account_id":"wrong-real-worker-account"}'
  Write-Utf8 $authPath '{"access_token":"fixture-real-worker-token","account_id":"fixture-real-account"}'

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
  $configPath = Join-Path $root 'config.yaml'
  $cpaLog = Join-Path $root 'cpa-stdio.log'
  $forward = { param($p) $p.Replace('\', '/') }
  $cfg = @"
config-version: 8
server:
  host: "127.0.0.1"
  port: $port
  discovery:
    enabled: false
management:
  secret-key: ""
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
      worker_path: "$(& $forward (Join-Path $root 'worker/index.mjs'))"
      node_path: "$(& $forward $NodeExe)"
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
  try {
    $cpaProc = Start-Process -FilePath (Join-Path $root 'cli-proxy-api.exe') -ArgumentList @('-config', $configPath, '-local-model') `
      -WorkingDirectory (Join-Path $root 'state') -PassThru -NoNewWindow `
      -RedirectStandardOutput $cpaLog -RedirectStandardError (Join-Path $root 'cpa-stderr.log')
  } finally {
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
  $success = $true
  $reason = 'Real worker served chat, Responses streaming, and image requests through the isolated CPA process.'
} catch {
  $reason = $_.Exception.Message
  Write-Host "Real-worker integration failure: $reason"
} finally {
  if ($cpaProc -and -not $cpaProc.HasExited) { try { $cpaProc.Kill($true) } catch { } }
  if ($upstreamProc -and -not $upstreamProc.HasExited) { try { $upstreamProc.Kill() } catch { } }
  if (Test-Path -LiteralPath $root -PathType Container) {
    Write-Utf8 (Join-Path $root 'harness-result.json') (([ordered]@{ success = $success; reason = $reason }) | ConvertTo-Json -Compress)
    Write-Host "Evidence retained: $root"
  }
}
if (-not $success) { exit 1 }
