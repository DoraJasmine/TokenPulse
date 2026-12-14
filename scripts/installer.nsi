; TokenPulse Windows NSIS Installer Script (Unicode, Per-User, Zero Admin Required)
Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !error "APP_VERSION must be passed via /DAPP_VERSION=<version> (use scripts/build-setup-windows.ps1)"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "..\target\installer-stage"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "..\target\release\TokenPulse-${APP_VERSION}-x64-setup.exe"
!endif
!ifndef ICON_FILE
  !define ICON_FILE "..\src-tauri\icons\icon.ico"
!endif

!define APP_NAME "TokenPulse"
!define APP_PUBLISHER "DoraJasmine"
!define APP_URL "https://github.com/DoraJasmine/TokenPulse"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\TokenPulse"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
BrandingText "TokenPulse · Local AI Usage & Quota Workbench"

; Default install dir: D:\TokenPulse if D:\ exists, otherwise %LOCALAPPDATA%\TokenPulse
InstallDir "$LOCALAPPDATA\TokenPulse"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"

; MUI Settings
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\bin\TokenPulse.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 TokenPulse"
!define MUI_FINISHPAGE_LINK "访问 TokenPulse GitHub 项目主页"
!define MUI_FINISHPAGE_LINK_LOCATION "${APP_URL}"

; Installer Pages
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

; Uninstaller Pages
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

; Languages (Simplified Chinese primary, English fallback)
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ; Respect explicit /D=<path> override from silent/in-app updater
  IfSilent done
  StrCmp $INSTDIR "$LOCALAPPDATA\TokenPulse" 0 done
  ; If no previous install path was read from registry, prefer D:\TokenPulse when D:\ exists
  ReadRegStr $0 HKCU "${UNINST_KEY}" "InstallLocation"
  StrCmp $0 "" 0 done
  IfFileExists "D:\*.*" 0 done
  StrCpy $INSTDIR "D:\TokenPulse"
done:
FunctionEnd

!macro StopRunningTokenPulse ID
  DetailPrint "正在检查并停止运行中的 TokenPulse 进程..."
  InitPluginsDir
  ; Write a clean helper script into $PLUGINSDIR (auto-removed on exit) to avoid NSIS/PowerShell quoting issues.
  FileOpen $9 "$PLUGINSDIR\stop-tokenpulse.ps1" w
  FileWrite $9 'param([string]$$instDir)$\r$\n'
  FileWrite $9 '$$instDir = [System.IO.Path]::GetFullPath($$instDir.Trim()).TrimEnd("\")$\r$\n'
  FileWrite $9 '$$binDir = Join-Path $$instDir "bin"$\r$\n'
  FileWrite $9 '$$targets = @($\r$\n'
  FileWrite $9 '  (Join-Path $$binDir "TokenPulse.exe"),$\r$\n'
  FileWrite $9 '  (Join-Path $$binDir "tokenpulse-cli.exe"),$\r$\n'
  FileWrite $9 '  (Join-Path $$binDir "TokenPulse.exe.old"),$\r$\n'
  FileWrite $9 '  (Join-Path $$binDir "tokenpulse-cli.exe.old")$\r$\n'
  FileWrite $9 ') | ForEach-Object { $$_.ToLowerInvariant() }$\r$\n'
  FileWrite $9 'function Get-TpPids {$\r$\n'
  FileWrite $9 '  $$found = New-Object System.Collections.Generic.List[int]$\r$\n'
  FileWrite $9 '  try {$\r$\n'
  FileWrite $9 '    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {$\r$\n'
  FileWrite $9 '      $$_.ExecutablePath -and ($$targets -contains $$_.ExecutablePath.ToLowerInvariant())$\r$\n'
  FileWrite $9 '    } | ForEach-Object { $$found.Add([int]$$_.ProcessId) }$\r$\n'
  FileWrite $9 '  } catch {}$\r$\n'
  FileWrite $9 '  if ($$found.Count -eq 0) {$\r$\n'
  FileWrite $9 '    Get-Process -Name "TokenPulse","tokenpulse-cli" -ErrorAction SilentlyContinue | ForEach-Object {$\r$\n'
  FileWrite $9 '      try {$\r$\n'
  FileWrite $9 '        if ($$_.Path -and ($$targets -contains $$_.Path.ToLowerInvariant())) { $$found.Add([int]$$_.Id) }$\r$\n'
  FileWrite $9 '      } catch {}$\r$\n'
  FileWrite $9 '    }$\r$\n'
  FileWrite $9 '  }$\r$\n'
  FileWrite $9 '  return @($$found | Select-Object -Unique)$\r$\n'
  FileWrite $9 '}$\r$\n'
  FileWrite $9 'function Stop-TpProcesses {$\r$\n'
  FileWrite $9 '  $$tpPids = @(Get-TpPids)$\r$\n'
  FileWrite $9 '  if ($$tpPids.Count -gt 0) {$\r$\n'
  FileWrite $9 '    try {$\r$\n'
  FileWrite $9 '      Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.Name -eq "ssh.exe" -and $$tpPids -contains [int]$$_.ParentProcessId } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }$\r$\n'
  FileWrite $9 '    } catch {}$\r$\n'
  FileWrite $9 '    foreach ($$procId in $$tpPids) {$\r$\n'
  FileWrite $9 '      try { $$p = Get-Process -Id $$procId -ErrorAction SilentlyContinue; if ($$p) { $$p.CloseMainWindow() | Out-Null } } catch {}$\r$\n'
  FileWrite $9 '    }$\r$\n'
  FileWrite $9 '    Start-Sleep -Milliseconds 350$\r$\n'
  FileWrite $9 '    foreach ($$procId in $$tpPids) {$\r$\n'
  FileWrite $9 '      Stop-Process -Id $$procId -Force -ErrorAction SilentlyContinue$\r$\n'
  FileWrite $9 '    }$\r$\n'
  FileWrite $9 '  }$\r$\n'
  FileWrite $9 '}$\r$\n'
  FileWrite $9 'Stop-TpProcesses$\r$\n'
  FileWrite $9 'for ($$i = 0; $$i -lt 40; $$i++) {$\r$\n'
  FileWrite $9 '  $$running = @(Get-TpPids)$\r$\n'
  FileWrite $9 '  if ($$running.Count -gt 0) { Stop-TpProcesses; Start-Sleep -Milliseconds 200; continue }$\r$\n'
  FileWrite $9 '  $$locked = $$false$\r$\n'
  FileWrite $9 '  foreach ($$t in @((Join-Path $$binDir "TokenPulse.exe"), (Join-Path $$binDir "tokenpulse-cli.exe"))) {$\r$\n'
  FileWrite $9 '    if (Test-Path -LiteralPath $$t) {$\r$\n'
  FileWrite $9 '      try { $$fs = [System.IO.File]::Open($$t, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); $$fs.Close() } catch { $$locked = $$true; break }$\r$\n'
  FileWrite $9 '    }$\r$\n'
  FileWrite $9 '  }$\r$\n'
  FileWrite $9 '  if (-not $$locked) { break }$\r$\n'
  FileWrite $9 '  Start-Sleep -Milliseconds 200$\r$\n'
  FileWrite $9 '}$\r$\n'
  FileClose $9

  ; Prefer native 64-bit PowerShell under WoW64 so 64-bit process paths are always readable;
  ; Stop-TpProcesses also uses Win32_Process which works in both 32-bit and 64-bit PowerShell.
  IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 tp_ps_sysdir_${ID}
    StrCpy $7 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    Goto tp_ps_run_${ID}
  tp_ps_sysdir_${ID}:
    StrCpy $7 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  tp_ps_run_${ID}:
  ; Strip any trailing backslash via a safe non-trailing arg format (append \.) so `"$INSTDIR"` never escapes the closing quote.
  nsExec::ExecToStack '"$7" -NoProfile -ExecutionPolicy Bypass -File "$PLUGINSDIR\stop-tokenpulse.ps1" -instDir "$INSTDIR\."'
  Pop $0
  Pop $1

  ; Clean up any leftover .old files from a previous rename-on-lock upgrade
  Delete "$INSTDIR\bin\TokenPulse.exe.old"
  Delete "$INSTDIR\bin\tokenpulse-cli.exe.old"

  ; Rename-on-lock safety net: Windows allows renaming a locked EXE on the same volume so new files write cleanly.
  ; Never use /REBOOTOK (per-user installers cannot schedule HKLM reboot deletes and /REBOOTOK triggers NSIS's reboot page).
  IfFileExists "$INSTDIR\bin\TokenPulse.exe" 0 tp_skip_rename_${ID}
    ClearErrors
    FileOpen $8 "$INSTDIR\bin\TokenPulse.exe" a
    IfErrors tp_do_rename_${ID} tp_unlocked_${ID}
    tp_do_rename_${ID}:
      Rename "$INSTDIR\bin\TokenPulse.exe" "$INSTDIR\bin\TokenPulse.exe.old"
      Delete "$INSTDIR\bin\TokenPulse.exe.old"
      Goto tp_skip_rename_${ID}
    tp_unlocked_${ID}:
      FileClose $8
  tp_skip_rename_${ID}:

  IfFileExists "$INSTDIR\bin\tokenpulse-cli.exe" 0 cli_skip_rename_${ID}
    ClearErrors
    FileOpen $8 "$INSTDIR\bin\tokenpulse-cli.exe" a
    IfErrors cli_do_rename_${ID} cli_unlocked_${ID}
    cli_do_rename_${ID}:
      Rename "$INSTDIR\bin\tokenpulse-cli.exe" "$INSTDIR\bin\tokenpulse-cli.exe.old"
      Delete "$INSTDIR\bin\tokenpulse-cli.exe.old"
      Goto cli_skip_rename_${ID}
    cli_unlocked_${ID}:
      FileClose $8
  cli_skip_rename_${ID}:

  SetRebootFlag false
!macroend

Function .onInstSuccess
  ; In silent (/S) mode, skip relaunch when driven by TokenPulse's in-app updater script
  ; (which handles interactive shell relaunch after NSIS exits) to avoid SW_HIDE inheritance races.
  IfSilent 0 done
  ReadEnvStr $0 "TOKENPULSE_UPDATER_RELAUNCH"
  StrCmp $0 "1" done
  IfFileExists "$INSTDIR\bin\TokenPulse.exe" 0 done
  ExecShell "open" "$INSTDIR\bin\TokenPulse.exe"
done:
FunctionEnd

Section "TokenPulse 核心程序（桌面端 + CLI）" SecCore
  SectionIn RO
  !insertmacro StopRunningTokenPulse install
  SetOutPath "$INSTDIR\bin"

  File "${STAGE_DIR}\bin\TokenPulse.exe"
  File "${STAGE_DIR}\bin\tokenpulse-cli.exe"
  File "${STAGE_DIR}\bin\tokenpulse.cmd"
  File "${STAGE_DIR}\bin\doramonitor.cmd"

  ; Write uninstaller
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Start Menu shortcuts
  CreateDirectory "$SMPROGRAMS\TokenPulse"
  CreateShortcut "$SMPROGRAMS\TokenPulse\TokenPulse.lnk" "$INSTDIR\bin\TokenPulse.exe" "" "$INSTDIR\bin\TokenPulse.exe" 0
  CreateShortcut "$SMPROGRAMS\TokenPulse\卸载 TokenPulse.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0

  ; Add/Remove Programs registry entry (HKCU)
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "${APP_URL}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\bin\TokenPulse.exe,0"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
SectionEnd

Section /o "创建桌面快捷方式" SecDesktop
  CreateShortcut "$DESKTOP\TokenPulse.lnk" "$INSTDIR\bin\TokenPulse.exe" "" "$INSTDIR\bin\TokenPulse.exe" 0
SectionEnd

Section "将 tokenpulse CLI 加入用户 PATH" SecPath
  nsExec::ExecToStack 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$bin = \"$INSTDIR\bin\"; $$cur = [Environment]::GetEnvironmentVariable(\"Path\",\"User\"); $$parts = @(); if ($$cur) { $$parts = $$cur.Split(\";\") | Where-Object { $$_ -and $$_.Trim() -ne \"\" -and $$_.TrimEnd(\"\\\") -ne $$bin.TrimEnd(\"\\\") } }; $$parts += $$bin; [Environment]::SetEnvironmentVariable(\"Path\", ($$parts -join \";\"), \"User\")"'
  Pop $0
  Pop $1
SectionEnd

Section /o "开机自动启动 TokenPulse" SecAutostart
  WriteRegStr HKCU "${RUN_KEY}" "TokenPulse" '"$INSTDIR\bin\TokenPulse.exe"'
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecCore} "安装 TokenPulse 桌面客户端（TokenPulse.exe）与命令行工具（tokenpulse / doramonitor）。"
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "在当前用户桌面创建 TokenPulse 快捷方式。"
  !insertmacro MUI_DESCRIPTION_TEXT ${SecPath} "将安装目录下的 bin 文件夹添加到用户 PATH，方便在终端直接运行 tokenpulse。"
  !insertmacro MUI_DESCRIPTION_TEXT ${SecAutostart} "登录 Windows 时自动在系统托盘启动 TokenPulse。"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  !insertmacro StopRunningTokenPulse uninstall

  ; Remove shortcuts
  Delete "$DESKTOP\TokenPulse.lnk"
  Delete "$SMPROGRAMS\TokenPulse\TokenPulse.lnk"
  Delete "$SMPROGRAMS\TokenPulse\卸载 TokenPulse.lnk"
  RMDir "$SMPROGRAMS\TokenPulse"

  ; Remove autostart entry if present
  DeleteRegValue HKCU "${RUN_KEY}" "TokenPulse"

  ; Remove bin from User PATH
  nsExec::ExecToStack 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$bin = \"$INSTDIR\bin\".TrimEnd(\"\\\"); $$cur = [Environment]::GetEnvironmentVariable(\"Path\",\"User\"); if ($$cur) { $$parts = $$cur.Split(\";\") | Where-Object { $$_ -and $$_.Trim() -ne \"\" -and $$_.TrimEnd(\"\\\") -ne $$bin }; [Environment]::SetEnvironmentVariable(\"Path\", ($$parts -join \";\"), \"User\") }"'
  Pop $0
  Pop $1

  ; Remove installed files (preserves user data in %USERPROFILE%\.tokenpulse)
  Delete "$INSTDIR\bin\TokenPulse.exe"
  Delete "$INSTDIR\bin\tokenpulse-cli.exe"
  Delete "$INSTDIR\bin\tokenpulse.cmd"
  Delete "$INSTDIR\bin\doramonitor.cmd"
  RMDir "$INSTDIR\bin"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
