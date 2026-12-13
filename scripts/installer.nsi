; TokenPulse Windows NSIS Installer Script (Unicode, Per-User, Zero Admin Required)
Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "2.8.12"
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

!macro StopRunningTokenPulse
  DetailPrint "正在检查并停止运行中的 TokenPulse 进程..."
  ; Stop desktop app and CLI background server WITHOUT `/T` so an outer in-app updater script
  ; spawned by the exiting desktop process is never killed as part of the process tree.
  nsExec::ExecToStack 'taskkill.exe /F /IM TokenPulse.exe'
  Pop $0
  Pop $1
  nsExec::ExecToStack 'taskkill.exe /F /IM tokenpulse-cli.exe'
  Pop $0
  Pop $1
  ; Wait until processes exit and target binaries are unlocked before overwriting/deleting
  nsExec::ExecToStack 'powershell -NoProfile -ExecutionPolicy Bypass -Command "$$targets = @(\"$INSTDIR\bin\TokenPulse.exe\", \"$INSTDIR\bin\tokenpulse-cli.exe\"); for ($$i = 0; $$i -lt 40; $$i++) { $$procs = Get-Process -Name \"TokenPulse\",\"tokenpulse-cli\" -ErrorAction SilentlyContinue; if ($$procs) { $$procs | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 200; continue }; $$locked = $$false; foreach ($$t in $$targets) { if (Test-Path -LiteralPath $$t) { try { $$fs = [System.IO.File]::Open($$t, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); $$fs.Close() } catch { $$locked = $$true; break } } }; if (-not $$locked) { break }; Start-Sleep -Milliseconds 200 }"'
  Pop $0
  Pop $1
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
  !insertmacro StopRunningTokenPulse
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
  !insertmacro StopRunningTokenPulse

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
