<#
.SYNOPSIS
  Start TokenPulse on Windows (Desktop GUI or Headless Web Server).
.EXAMPLE
  .\scripts\start-windows.ps1
  .\scripts\start-windows.ps1 -Mode web -Port 3847 -Background
  .\scripts\start-windows.ps1 -Build
#>
param(
  [ValidateSet("desktop", "web")]
  [string]$Mode = "desktop",
  [int]$Port = 3847,
  [string]$InstallDir = $(if (Test-Path "D:\") { "D:\TokenPulse" } else { Join-Path $env:LOCALAPPDATA "TokenPulse" }),
  [switch]$Background,
  [switch]$NoOpen,
  [switch]$Build
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$InstallBin = Join-Path $InstallDir "bin"

function Resolve-Binary([string]$Name) {
  $candidates = @(
    (Join-Path $RepoRoot "target\release\$Name"),
    (Join-Path $InstallBin $Name),
    "D:\TokenPulse\bin\$Name",
    (Join-Path $env:LOCALAPPDATA "TokenPulse\bin\$Name")
  ) | Select-Object -Unique
  foreach ($c in $candidates) {
    if (Test-Path $c) { return $c }
  }
  $inPath = Get-Command $Name -ErrorAction SilentlyContinue
  if ($inPath) { return $inPath.Source }
  return $null
}

if ($Build) {
  Write-Host "==> Building frontend..." -ForegroundColor Cyan
  & npm.cmd --prefix (Join-Path $RepoRoot "frontend") run build
  if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }
  $pkg = if ($Mode -eq "desktop") { "dm-desktop" } else { "dm-cli" }
  Write-Host "==> Building Rust release ($pkg)..." -ForegroundColor Cyan
  Push-Location $RepoRoot
  try {
    & cargo build --release --locked -p $pkg
    if ($LASTEXITCODE -ne 0) { throw "Cargo build failed" }
  } finally {
    Pop-Location
  }
}

if ($Mode -eq "desktop") {
  $exe = Resolve-Binary "TokenPulse.exe"
  if (-not $exe) {
    throw "TokenPulse.exe not found. Run .\scripts\start-windows.ps1 -Build or .\scripts\install-windows.ps1 first."
  }
  Write-Host "==> Launching TokenPulse ($exe)" -ForegroundColor Green
  Start-Process -FilePath $exe
  exit 0
}

$cli = Resolve-Binary "tokenpulse-cli.exe"
if (-not $cli) {
  throw "tokenpulse-cli.exe not found. Run .\scripts\start-windows.ps1 -Mode web -Build or .\scripts\install-windows.ps1 first."
}

$argsList = @("web", "--port", "$Port")
if ($NoOpen) { $argsList += "--no-open" }
if ($Background) { $argsList += "--background" }

Write-Host "==> Starting TokenPulse Web on http://127.0.0.1:$Port" -ForegroundColor Green
& $cli @argsList
exit $LASTEXITCODE
