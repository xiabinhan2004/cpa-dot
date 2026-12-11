[CmdletBinding()]
param(
  [string]$CpaExe = 'F:\code\CPA-manager\cli-proxy-api.exe',
  [string]$DotDll = (Join-Path $PSScriptRoot '..\target\dev-integration\x86_64-pc-windows-msvc\release\cpa_dot.dll'),
  [string]$NodeExe = '',
  [switch]$StartDisabledWithoutAccount,
  [ValidateRange(5, 180)][int]$TimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
$root = $null
$jobHandle = [IntPtr]::Zero
$nativeStarted = $false
$success = $false
$reason = 'The test did not finish.'

function Assert-ExistingFile([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "$Label not found: $Path" }
  return (Get-Item -LiteralPath $Path).FullName
}

function Write-Utf8([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Json-String([string]$Value) {
  return ConvertTo-Json -InputObject $Value -Compress
}

function Reserve-Port {
  $listener = New-Object System.Net.Sockets.TcpListener ([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  try { return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port }
  finally { $listener.Stop() }
}

$jobCode = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class DotIntegrationJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount,
        ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimit { public BasicLimit BasicLimitInformation; public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY,
        dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow,
        cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInformation { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime,
        ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string path, uint desiredAccess, uint shareMode,
        ref SecurityAttributes attributes, uint creationDisposition, uint flagsAndAttributes, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, uint length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, System.Text.StringBuilder commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string currentDirectory,
        ref StartupInfo startup, out ProcessInformation process);

    static Win32Exception Error(string action) { return new Win32Exception(Marshal.GetLastWin32Error(), action); }
    static string Quote(string value) {
        if (value.IndexOf('"') >= 0 || value.EndsWith("\\", StringComparison.Ordinal))
            throw new ArgumentException("Unexpected command argument");
        return "\"" + value + "\"";
    }

    public static IntPtr Create() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw Error("CreateJobObject");
        var limits = new ExtendedLimit();
        limits.BasicLimitInformation.LimitFlags = 0x2000;
        int size = Marshal.SizeOf(typeof(ExtendedLimit));
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try {
            Marshal.StructureToPtr(limits, buffer, false);
            if (!SetInformationJobObject(job, 9, buffer, (uint)size)) throw Error("SetInformationJobObject");
            return job;
        } catch { CloseHandle(job); throw; }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    public static uint Start(IntPtr job, string exe, string config, string cwd, string logPath, string[] environment) {
        var startup = new StartupInfo();
        startup.cb = Marshal.SizeOf(typeof(StartupInfo));
        startup.dwFlags = 0x00000100;
        string command = Quote(exe) + " -config " + Quote(config) + " -local-model";
        string block = String.Join("\0", environment) + "\0\0";
        IntPtr env = Marshal.StringToHGlobalUni(block);
        var security = new SecurityAttributes();
        security.nLength = Marshal.SizeOf(typeof(SecurityAttributes));
        security.bInheritHandle = true;
        IntPtr log = new IntPtr(-1);
        IntPtr input = new IntPtr(-1);
        ProcessInformation process = new ProcessInformation();
        bool assigned = false;
        try {
            // Regular files have no pipe buffer to fill while the verifier is running.
            log = CreateFileW(logPath, 0x40000000, 0x00000001 | 0x00000002, ref security, 1, 0x80, IntPtr.Zero);
            if (log == new IntPtr(-1)) throw Error("CreateFileW CPA log");
            input = CreateFileW("NUL", 0x80000000, 0x00000001 | 0x00000002, ref security, 3, 0x80, IntPtr.Zero);
            if (input == new IntPtr(-1)) throw Error("CreateFileW NUL");
            startup.hStdInput = input;
            startup.hStdOutput = log;
            startup.hStdError = log;
            if (!CreateProcessW(exe, new System.Text.StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
                true, 0x00000004 | 0x00000400 | 0x08000000, env, cwd, ref startup, out process))
                throw Error("CreateProcessW");
            if (!AssignProcessToJobObject(job, process.hProcess)) throw Error("AssignProcessToJobObject");
            assigned = true;
            if (ResumeThread(process.hThread) == UInt32.MaxValue) throw Error("ResumeThread");
            return process.dwProcessId;
        } catch {
            if (process.hProcess != IntPtr.Zero) {
                if (assigned) TerminateJobObject(job, 1); else TerminateProcess(process.hProcess, 1);
            }
            throw;
        } finally {
            Marshal.FreeHGlobal(env);
            if (input != new IntPtr(-1)) CloseHandle(input);
            if (log != new IntPtr(-1)) CloseHandle(log);
            if (process.hThread != IntPtr.Zero) CloseHandle(process.hThread);
            if (process.hProcess != IntPtr.Zero) CloseHandle(process.hProcess);
        }
    }

    public static void StopAndClose(IntPtr job) {
        try {
            if (!TerminateJobObject(job, 1)) throw Error("TerminateJobObject");
            var deadline = DateTime.UtcNow.AddSeconds(10);
            while (true) {
                Accounting info;
                if (!QueryInformationJobObject(job, 1, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                    throw Error("QueryInformationJobObject");
                if (info.ActiveProcesses == 0) break;
                if (DateTime.UtcNow > deadline) throw new TimeoutException("Owned processes did not exit");
                Thread.Sleep(50);
            }
        } finally { CloseHandle(job); }
    }
}
'@

try {
  if ($env:OS -ne 'Windows_NT') { throw 'This harness requires Windows.' }
  $CpaExe = Assert-ExistingFile $CpaExe 'CPA executable'
  $DotDll = Assert-ExistingFile $DotDll 'Dot DLL'
  if (-not $NodeExe) { $NodeExe = (Get-Command node.exe -ErrorAction Stop).Source }
  $NodeExe = Assert-ExistingFile $NodeExe 'Node executable'
  $worker = Assert-ExistingFile (Join-Path $PSScriptRoot 'fake-worker.cjs') 'Fake worker'
  $verifier = Assert-ExistingFile (Join-Path $PSScriptRoot 'verify.cjs') 'Node verifier'

  $root = Join-Path ([System.IO.Path]::GetTempPath()) ('dot-integration-' + [Guid]::NewGuid().ToString('N'))
  [void][System.IO.Directory]::CreateDirectory($root)
  Write-Host "Evidence directory: $root"
  foreach ($name in @('plugins\windows\amd64', 'oauth', 'fixture', 'profile', 'temp', 'state')) {
    [void][System.IO.Directory]::CreateDirectory((Join-Path $root $name))
  }
  $copiedExe = Join-Path $root 'cli-proxy-api.exe'
  $copiedDll = Join-Path $root 'plugins\windows\amd64\dot.dll'
  $copiedWorker = Join-Path $root 'fixture\fake-worker.cjs'
  Copy-Item -LiteralPath $CpaExe -Destination $copiedExe
  Copy-Item -LiteralPath $DotDll -Destination $copiedDll
  Copy-Item -LiteralPath $worker -Destination $copiedWorker
  $authPath = Join-Path $root 'oauth\auth.json'
  $otherAuthPath = Join-Path $root 'oauth\other-auth.json'
  $disabledAuthPath = Join-Path $root 'oauth\disabled-auth.json'
  Write-Utf8 $otherAuthPath '{"type":"codex","email":"secondary@example.test","access_token":"wrong-fixture-token","account_id":"wrong-fixture-account"}'
  Write-Utf8 $authPath '{"type":"codex","email":"primary@example.test","access_token":"fake-dot-access-token-integration","account_id":"fake-dot-account-integration"}'
  Write-Utf8 $disabledAuthPath '{"type":"codex","email":"disabled@example.test","disabled":true,"access_token":"disabled-fixture-token"}'

  $port = Reserve-Port
  $key = 'fixture-cpa-' + [Guid]::NewGuid().ToString('N')
  $managementKey = 'fixture-management-' + [Guid]::NewGuid().ToString('N')
  $configPath = Join-Path $root 'config.yaml'
  $pluginPath = Join-Path $root 'plugins'
  $oauthPath = Join-Path $root 'oauth'
  $records = Join-Path $root 'worker-events.jsonl'
  $cpaLog = Join-Path $root 'cpa-stdio.log'
  $authConfig = if ($StartDisabledWithoutAccount) { '      model_access_enabled: false' } else { @"
      auth_paths:
        - $(Json-String $otherAuthPath)
        - $(Json-String $authPath)
      auth_index: 1
"@ }
  $cfg = @"
config-version: 8
server:
  host: "127.0.0.1"
  port: $port
  discovery:
    enabled: false
management:
  secret-key: $(Json-String $managementKey)
  disable-control-panel: true
  disable-auto-update-panel: true
access:
  api-keys: [$(Json-String $key)]
oauth:
  auth-dir: $(Json-String $oauthPath)
requests:
  proxy-url: "http://127.0.0.1:1"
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
  dir: $(Json-String $pluginPath)
  configs:
    dot:
      enabled: true
      priority: 1
      worker_path: $(Json-String $copiedWorker)
      node_path: $(Json-String $NodeExe)
$authConfig
"@
  Write-Utf8 $configPath $cfg
  $manifest = [ordered]@{
    cpa_sha256 = (Get-FileHash -LiteralPath $copiedExe -Algorithm SHA256).Hash
    dot_sha256 = (Get-FileHash -LiteralPath $copiedDll -Algorithm SHA256).Hash
    fake_worker_sha256 = (Get-FileHash -LiteralPath $copiedWorker -Algorithm SHA256).Hash
    port = $port
  }
  Write-Utf8 (Join-Path $root 'manifest.json') ($manifest | ConvertTo-Json -Compress)

  Add-Type -TypeDefinition $jobCode -Language CSharp
  $envMap = @{
    SystemRoot = $env:SystemRoot; WINDIR = $env:SystemRoot;
    PATH = "$env:SystemRoot\system32;$env:SystemRoot";
    USERPROFILE = (Join-Path $root 'profile'); HOME = (Join-Path $root 'profile');
    APPDATA = (Join-Path $root 'profile'); LOCALAPPDATA = (Join-Path $root 'profile');
    TEMP = (Join-Path $root 'temp'); TMP = (Join-Path $root 'temp');
    HTTP_PROXY = 'http://127.0.0.1:1'; HTTPS_PROXY = 'http://127.0.0.1:1';
    ALL_PROXY = 'http://127.0.0.1:1'; NO_PROXY = '127.0.0.1,localhost';
    DOT_TEST_RECORD_PATH = $records
  }
  [string[]]$environment = @($envMap.Keys | Sort-Object | ForEach-Object { "$_=$($envMap[$_])" })
  $jobHandle = [DotIntegrationJob]::Create()
  $pidOwned = [DotIntegrationJob]::Start($jobHandle, $copiedExe, $configPath, (Join-Path $root 'state'), $cpaLog, $environment)
  $nativeStarted = $true
  Write-Host "Started isolated CPA pid=$pidOwned port=$port"
  $verifyArgs = @('--root', $root, '--pid', "$pidOwned", '--port', "$port", '--key', $key, '--management-key', $managementKey, '--timeout', "$TimeoutSeconds", '--log', $cpaLog)
  if ($StartDisabledWithoutAccount) {
    & $NodeExe $verifier @verifyArgs '--save-disabled-before-restart'
    if ($LASTEXITCODE -ne 0) { throw "Pre-restart verifier failed with exit code $LASTEXITCODE" }
    [DotIntegrationJob]::StopAndClose($jobHandle)
    $jobHandle = [IntPtr]::Zero
    $jobHandle = [DotIntegrationJob]::Create()
    $restartLog = Join-Path $root 'cpa-restart-stdio.log'
    $pidOwned = [DotIntegrationJob]::Start($jobHandle, $copiedExe, $configPath, (Join-Path $root 'state'), $restartLog, $environment)
    Write-Host "Restarted isolated CPA pid=$pidOwned port=$port"
    $verifyArgs = @('--root', $root, '--pid', "$pidOwned", '--port', "$port", '--key', $key, '--management-key', $managementKey, '--timeout', "$TimeoutSeconds", '--log', $restartLog, '--start-disabled-without-account')
  }
  & $NodeExe $verifier @verifyArgs
  if ($LASTEXITCODE -ne 0) { throw "Node verifier failed with exit code $LASTEXITCODE" }
  $success = $true
  $reason = 'All assertions passed.'
} catch {
  $reason = $_.Exception.Message
  Write-Host "Integration failure: $reason"
} finally {
  if ($jobHandle -ne [IntPtr]::Zero) {
    try { [DotIntegrationJob]::StopAndClose($jobHandle) }
    catch { $success = $false; $reason = 'Owned process cleanup failed: ' + $_.Exception.Message; Write-Host $reason }
  }
  if ($root -and (Test-Path -LiteralPath $root -PathType Container)) {
    try {
      $result = [ordered]@{ success = $success; reason = $reason; native_started = $nativeStarted }
      Write-Utf8 (Join-Path $root 'harness-result.json') ($result | ConvertTo-Json -Compress)
      Write-Host "Evidence retained: $root"
    } catch { $success = $false; Write-Host ('Could not write harness result: ' + $_.Exception.Message) }
  }
}
if (-not $success) { exit 1 }
