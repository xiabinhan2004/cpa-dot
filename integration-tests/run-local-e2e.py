"""Compatibility entry point for the PowerShell and Node Windows harness."""

from pathlib import Path
import subprocess
import sys

if len(sys.argv) != 3:
    sys.exit("usage: run-local-e2e.py DOT_DLL CPA_EXE")

script = Path(__file__).resolve().with_name("run-integration.ps1")
raise SystemExit(subprocess.call([
    "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script),
    "-DotDll", sys.argv[1], "-CpaExe", sys.argv[2],
]))
