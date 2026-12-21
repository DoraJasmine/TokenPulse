#Requires -Version 5.1
<#
.SYNOPSIS
    Build the TokenPulse Windows NSIS installer (TokenPulse-<version>-x64-setup.exe).
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-setup-windows.ps1
#>
param(
    [switch]$SkipBuild,
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

# Read version from Cargo.toml
$CargoToml = Get-Content (Join-Path $RepoRoot "Cargo.toml") -Raw
if ($CargoToml -notmatch 'version\s*=\s*"([^"]+)"') {
    throw "Failed to parse workspace version from Cargo.toml"
}
$Version = $Matches[1]

# Locate makensis.exe (prefer Tauri's cached NSIS-3.13 or PATH)
$MakeNsisCandidates = @(
    (Join-Path $env:LOCALAPPDATA "tauri\NSIS-3.13\makensis.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "NSIS\makensis.exe"),
    (Join-Path $env:ProgramFiles "NSIS\makensis.exe")
)
$MakeNsis = $null
foreach ($cand in $MakeNsisCandidates) {
    if ($cand -and (Test-Path $cand)) {
        $MakeNsis = $cand
        break
    }
}
if (-not $MakeNsis) {
    $cmd = Get-Command makensis -ErrorAction SilentlyContinue
    if ($cmd) { $MakeNsis = $cmd.Source }
}
if (-not $MakeNsis) {
    throw "makensis.exe not found. Install NSIS 3.x or ensure %LOCALAPPDATA%\tauri\NSIS-3.13\makensis.exe exists."
}

if (-not $SkipBuild) {
    Write-Host "==> Building frontend bundle" -ForegroundColor Cyan
    Push-Location $RepoRoot
    try {
        npm.cmd --prefix frontend run build
        if ($LASTEXITCODE -ne 0) { throw "Frontend build failed" }

        Write-Host "==> Building Release binaries (TokenPulse + tokenpulse-cli)" -ForegroundColor Cyan
        cargo build --release --locked -p dm-desktop --bin TokenPulse -p dm-cli --bin tokenpulse-cli
        if ($LASTEXITCODE -ne 0) { throw "Cargo release build failed" }
    } finally {
        Pop-Location
    }
}

$DesktopSrc = Join-Path $RepoRoot "target\release\TokenPulse.exe"
$CliSrc     = Join-Path $RepoRoot "target\release\tokenpulse-cli.exe"
if (-not (Test-Path $DesktopSrc)) { throw "Missing $DesktopSrc" }
if (-not (Test-Path $CliSrc))     { throw "Missing $CliSrc" }

$StageDir = Join-Path $RepoRoot "target\installer-stage"
$StageBin = Join-Path $StageDir "bin"
if (Test-Path $StageDir) { Remove-Item $StageDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $StageBin | Out-Null

Copy-Item $DesktopSrc (Join-Path $StageBin "TokenPulse.exe") -Force
Copy-Item $CliSrc     (Join-Path $StageBin "tokenpulse-cli.exe") -Force
Set-Content -Path (Join-Path $StageBin "tokenpulse.cmd") -Encoding ASCII -Value "@echo off`r`n`"%~dp0tokenpulse-cli.exe`" %*`r`n"
Set-Content -Path (Join-Path $StageBin "doramonitor.cmd") -Encoding ASCII -Value "@echo off`r`n`"%~dp0tokenpulse-cli.exe`" %*`r`n"

if (-not $OutDir) {
    $OutDir = Join-Path $RepoRoot "target\release"
}
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutFile  = Join-Path $OutDir "TokenPulse-$Version-x64-setup.exe"
$IconFile = Join-Path $RepoRoot "src-tauri\icons\icon.ico"
$NsiFile  = Join-Path $RepoRoot "scripts\installer.nsi"

Write-Host "==> Packaging NSIS setup installer via $MakeNsis" -ForegroundColor Cyan
$ViVersion = if ($Version -match '^\d+\.\d+\.\d+$') { "$Version.0" } else { $Version }
& $MakeNsis `
    "/INPUTCHARSET" "UTF8" `
    "/DAPP_VERSION=$Version" `
    "/DAPP_VI_VERSION=$ViVersion" `
    "/DSTAGE_DIR=$StageDir" `
    "/DOUT_FILE=$OutFile" `
    "/DICON_FILE=$IconFile" `
    $NsiFile
if ($LASTEXITCODE -ne 0) { throw "NSIS packaging failed (exit $LASTEXITCODE)" }

$Info = Get-Item $OutFile
Write-Host ""
Write-Host "Setup installer built successfully:" -ForegroundColor Green
Write-Host ("  File : {0} ({1:N2} MB)" -f $Info.FullName, ($Info.Length / 1MB))
