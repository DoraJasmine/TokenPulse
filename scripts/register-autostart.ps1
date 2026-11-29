param([switch]$Force)

# register-autostart.ps1 — 注册登录自启（Web + daemon 单进程）
# - 自动定位安装目录和 Node.js
# - 生成隐藏窗口启动器，注册一个用户登录任务
# - 清理旧版独立 daemon 任务，避免升级后形成双进程
$ErrorActionPreference = "Stop"

$InstallDir = Split-Path -Parent $PSScriptRoot
$Node = $null
$Candidates = @(
    "$env:LOCALAPPDATA\doramonitor-node\node.exe",
    "$env:LOCALAPPDATA\ai-usage-node\node.exe",
    "$env:ProgramFiles\nodejs\node.exe",
    "${env:ProgramFiles(x86)}\nodejs\node.exe"
)
$PathNode = Get-Command node -ErrorAction SilentlyContinue
if ($PathNode) { $Candidates += $PathNode.Source }
foreach ($Candidate in $Candidates) {
  if (-not (Test-Path $Candidate)) { continue }
  $Supported = & $Candidate -e "try { require('node:sqlite'); process.stdout.write('yes') } catch { process.stdout.write('no') }"
  if ($Supported -eq "yes") { $Node = $Candidate; break }
}
if (-not $Node) { throw "未找到支持 node:sqlite 的 Node.js 22.13+，请先安装受支持版本" }

$webLauncher = Join-Path $InstallDir "web-hidden.vbs"
$batchLauncher = Join-Path $InstallDir "start-doramonitor.bat"
$webLine = ('CreateObject("Wscript.Shell").Run """{0}"" ""{1}\src\server.js"" --with-daemon --host 127.0.0.1 --port 3847 --no-open", 0, True' -f $Node, $InstallDir) + "`r`n" + 'WScript.Quit 1'
$batchLine = '@echo off' + "`r`n" + '"' + $Node + '" "' + $InstallDir + '\src\doramonitor.js" web --background --with-daemon --no-open'
Set-Content -Path $webLauncher -Value $webLine -Encoding ASCII
Set-Content -Path $batchLauncher -Value $batchLine -Encoding ASCII
Write-Host "已生成单进程启动器" -ForegroundColor Green

$wscript = "$env:SystemRoot\System32\wscript.exe"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$failed = @()

# 旧 daemon 任务若继续存在，登录时会与内嵌调度器重复。
$oldDaemonTask = Get-ScheduledTask -TaskName "doramonitor-daemon" -ErrorAction SilentlyContinue
if ($oldDaemonTask) {
  Unregister-ScheduledTask -TaskName "doramonitor-daemon" -Confirm:$false -ErrorAction Stop
  Write-Host "已移除旧版 doramonitor-daemon 任务" -ForegroundColor Green
}
Remove-Item -Path (Join-Path $InstallDir "daemon-hidden.vbs") -Force -ErrorAction SilentlyContinue

try {
  $act = New-ScheduledTaskAction -Execute $wscript -Argument "`"$webLauncher`"" -ErrorAction Stop
  $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -ErrorAction Stop
  Register-ScheduledTask -TaskName "doramonitor-web" -Action $act -Trigger $trigger -Settings $settings -Force -ErrorAction Stop | Out-Null
  Write-Host "已注册 doramonitor-web（Web + daemon 单进程）" -ForegroundColor Green
} catch {
  $failed += "doramonitor-web"
  Write-Host "注册计划任务失败: $($_.Exception.Message)" -ForegroundColor Red
}

if ($failed.Count) {
  Write-Host ""
  Write-Host "计划任务不可用时,请改用 scripts\keep-alive.cmd 循环守护。" -ForegroundColor Yellow
  exit 2
}

Write-Host ""
Write-Host "安装目录: $InstallDir" -ForegroundColor Cyan
Write-Host "下次登录自动启动 Web + daemon: http://127.0.0.1:3847" -ForegroundColor Cyan
Write-Host "移除自启: powershell -Command ""Unregister-ScheduledTask -TaskName doramonitor-web -Confirm:`$false""" -ForegroundColor Cyan
