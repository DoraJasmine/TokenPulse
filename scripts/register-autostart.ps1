<#
.SYNOPSIS
  Register or remove Windows logon autostart for TokenPulse.
.DESCRIPTION
  - desktop mode (default): registers TokenPulse.exe in HKCU Run (matches desktop tray toggle).
  - web mode: registers a hidden Task Scheduler logon task `tokenpulse-web` with 1-minute auto-restart.
  - Cleans up legacy DoraMonitor scheduled tasks (`doramonitor-web`, `doramonitor-daemon`).
#>
param(
  [ValidateSet("desktop", "web")]
  [string]$Mode = "desktop",
  [int]$Port = 3847,
  [string]$InstallDir = $(if (Test-Path "D:\") { "D:\TokenPulse" } else { Join-Path $env:LOCALAPPDATA "TokenPulse" }),
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$InstallBin = Join-Path $InstallDir "bin"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"

function Remove-LegacyTasks {
  foreach ($taskName in @("doramonitor-daemon", "doramonitor-web", "tokenpulse-web")) {
    try {
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
      Write-Host "Removed scheduled task: $taskName" -ForegroundColor Yellow
    } catch {
      # Task does not exist
    }
  }
  foreach ($valName in @("DoraMonitor", "TokenPulse")) {
    try {
      Remove-ItemProperty -Path $RunKey -Name $valName -ErrorAction Stop
      Write-Host "Removed HKCU Run entry: $valName" -ForegroundColor Yellow
    } catch {
      # Registry value does not exist
    }
  }
}

if ($Uninstall) {
  Remove-LegacyTasks
  Write-Host "TokenPulse autostart removed." -ForegroundColor Green
  exit 0
}

function Find-Bin([string]$Name) {
  foreach ($p in @((Join-Path $InstallBin $Name), (Join-Path $RepoRoot "target\release\$Name"))) {
    if (Test-Path $p) { return $p }
  }
  throw "$Name not found in $InstallBin or $RepoRoot\target\release. Build or install first."
}

Remove-LegacyTasks

if ($Mode -eq "desktop") {
  $exe = Find-Bin "TokenPulse.exe"
  Set-ItemProperty -Path $RunKey -Name "TokenPulse" -Value "`"$exe`""
  Write-Host "Registered desktop logon autostart: $exe" -ForegroundColor Green
  exit 0
}

$cli = Find-Bin "tokenpulse-cli.exe"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$action = New-ScheduledTaskAction -Execute $cli -Argument "web --port $Port --no-open"
$settings = New-ScheduledTaskSettingsSet `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0) `
  -Hidden

Register-ScheduledTask `
  -TaskName "tokenpulse-web" `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Force | Out-Null

Write-Host "Registered Task Scheduler logon task: tokenpulse-web (http://127.0.0.1:$Port)" -ForegroundColor Green
