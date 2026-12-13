# CastCode installer for Windows: irm https://github.com/izevo/castcode/releases/latest/download/install.ps1 | iex
# Puts castcode.exe in %USERPROFILE%\.castcode\bin and adds that folder to your user PATH. No admin needed.
# $env:CASTCODE_VERSION picks a release (default: latest).
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Fail($msg) { Write-Host "CastCode install failed: $msg" -ForegroundColor Red; exit 1 }

if ($env:CASTCODE_VERSION) { $base = "https://github.com/izevo/castcode/releases/download/v$($env:CASTCODE_VERSION.TrimStart('v'))" }
else { $base = "https://github.com/izevo/castcode/releases/latest/download" }

$arch = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "Arm64") { "arm64" } else { "x64" }
$name = "castcode-windows-$arch.exe"

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("castcode-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  try { Invoke-WebRequest "$base/SHA256SUMS" -OutFile "$tmp\SHA256SUMS" -UseBasicParsing } catch { Fail "cannot download $base/SHA256SUMS" }
  Write-Host "Downloading CastCode (about 240 MB)..."
  try { Invoke-WebRequest "$base/$name" -OutFile "$tmp\$name" -UseBasicParsing } catch { Fail "cannot download $base/$name" }

  $line = Get-Content "$tmp\SHA256SUMS" | Where-Object { ($_ -split '\s+')[1] -in @($name, "*$name") } | Select-Object -First 1
  if (-not $line) { Fail "$name is not listed in SHA256SUMS" }
  $want = ($line -split '\s+')[0].ToLower()
  $got = (Get-FileHash "$tmp\$name" -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $got) { Fail "checksum mismatch for $name, nothing was installed" }

  $dir = Join-Path $env:USERPROFILE ".castcode\bin"
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Move-Item -Force "$tmp\$name" (Join-Path $dir "castcode.exe")
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not ($userPath -split ';' | Where-Object { $_ -eq $dir })) {
  [Environment]::SetEnvironmentVariable("Path", (($userPath, $dir) | Where-Object { $_ }) -join ';', "User")
  Write-Host "Added $dir to your PATH. Open a new terminal to use it."
}
$env:Path = "$dir;$env:Path"

Write-Host ""
Write-Host "CastCode is installed."
Write-Host "Next: open TokenCast on your phone and run  castcode pair"
