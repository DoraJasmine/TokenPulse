<#
.SYNOPSIS
  Build and install TokenPulse (Desktop + CLI) on Windows without admin privileges.
.DESCRIPTION
  Installs TokenPulse.exe and tokenpulse-cli.exe into %LOCALAPPDATA%\TokenPulse\bin,
  creates `tokenpulse.cmd` and backward-compatible `doramonitor.cmd` shims, adds the
  directory to user PATH, creates a Start Menu shortcut, and optionally registers autostart.
#>
param(
  [string]$InstallDir = $(if (Test-Path "D:\") { "D:\TokenPulse" } else { Join-Path $env:LOCALAPPDATA "TokenPulse" }),
  [switch]$SkipBuild,
  [switch]$WithWeb,
  [switch]$Autostart,
  [switch]$Start
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$InstallRoot = $InstallDir
$BinDir = Join-Path $InstallRoot "bin"

function Info($Message) { Write-Host "==> $Message" -ForegroundColor Cyan }

if (-not $SkipBuild) {
  Info "Building frontend bundle"
  & npm.cmd --prefix (Join-Path $RepoRoot "frontend") run build
  if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }

  Info "Building Release binaries (TokenPulse + tokenpulse-cli)"
  Push-Location $RepoRoot
  try {
    & cargo build --release --locked -p dm-cli -p dm-desktop
    if ($LASTEXITCODE -ne 0) { throw "Cargo release build failed" }
  } finally {
    Pop-Location
  }
}

$DesktopSrc = Join-Path $RepoRoot "target\release\TokenPulse.exe"
$CliSrc = Join-Path $RepoRoot "target\release\tokenpulse-cli.exe"
if (-not (Test-Path $DesktopSrc)) { throw "Missing $DesktopSrc (run without -SkipBuild)" }
if (-not (Test-Path $CliSrc)) { throw "Missing $CliSrc (run without -SkipBuild)" }

$running = Get-Process -Name "TokenPulse" -ErrorAction SilentlyContinue
if ($running) {
  throw "TokenPulse.exe is currently running (PID $($running.Id -join ', ')). Exit it from the system tray and re-run."
}

New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
Copy-Item $DesktopSrc (Join-Path $BinDir "TokenPulse.exe") -Force
Copy-Item $CliSrc (Join-Path $BinDir "tokenpulse-cli.exe") -Force

$IconSrc = Join-Path $RepoRoot "assets\tokenpulse.ico"
$IconDst = Join-Path $InstallRoot "tokenpulse.ico"
if (Test-Path $IconSrc) { Copy-Item $IconSrc $IconDst -Force }

# CLI shims (tokenpulse + backward-compatible doramonitor alias)
$shim = "@echo off`r`n`"%~dp0tokenpulse-cli.exe`" %*`r`n"
Set-Content -Path (Join-Path $BinDir "tokenpulse.cmd") -Value $shim -Encoding ASCII
Set-Content -Path (Join-Path $BinDir "doramonitor.cmd") -Value $shim -Encoding ASCII

# Add to User PATH
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = @($UserPath -split ";" | Where-Object { $_ })
if (($Parts | Where-Object { $_ -ieq $BinDir }).Count -eq 0) {
  $NextPath = (($Parts + $BinDir) -join ";")
  [Environment]::SetEnvironmentVariable("Path", $NextPath, "User")
  Info "Added $BinDir to User PATH"
}
$env:Path = "$BinDir;$env:Path"

# Create Start Menu shortcut
try {
  $ProgramsDir = [Environment]::GetFolderPath("Programs")
  $ShortcutPath = Join-Path $ProgramsDir "TokenPulse.lnk"
  $Shell = New-Object -ComObject WScript.Shell
  $Shortcut = $Shell.CreateShortcut($ShortcutPath)
  $Shortcut.TargetPath = Join-Path $BinDir "TokenPulse.exe"
  $Shortcut.WorkingDirectory = $BinDir
  $Shortcut.Description = "TokenPulse — AI coding usage, quota, session & extension monitor"
  if (Test-Path $IconDst) { $Shortcut.IconLocation = "$IconDst,0" }
  $Shortcut.Save()
  Info "Created Start Menu shortcut: $ShortcutPath"
} catch {
  Write-Host "[warn] Could not create Start Menu shortcut: $($_.Exception.Message)" -ForegroundColor Yellow
}

if ($Autostart -or $WithWeb) {
  $mode = if ($WithWeb) { "web" } else { "desktop" }
  Info "Registering logon autostart ($mode mode)"
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "register-autostart.ps1") -Mode $mode -InstallDir $InstallRoot
}

if ($Start) {
  if ($WithWeb) {
    Info "Starting TokenPulse Web in background"
    & (Join-Path $BinDir "tokenpulse-cli.exe") web --background --no-open
  } else {
    Info "Launching TokenPulse"
    Start-Process -FilePath (Join-Path $BinDir "TokenPulse.exe")
  }
}

Write-Host ""
Write-Host "TokenPulse installed successfully." -ForegroundColor Green
Write-Host "  Desktop : $(Join-Path $BinDir 'TokenPulse.exe')"
Write-Host "  CLI     : tokenpulse (legacy alias: doramonitor)"
Write-Host "  Web UI  : http://127.0.0.1:3847"
