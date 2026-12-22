; TokenPulse Windows NSIS Installer Script (Unicode, Per-User, Zero Admin Required)
Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !error "APP_VERSION must be passed via /DAPP_VERSION=<version> (use scripts/build-setup-windows.ps1)"
!endif
!ifndef APP_VI_VERSION
  !define APP_VI_VERSION "${APP_VERSION}.0"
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
SetCompressor zlib
BrandingText "TokenPulse · Local AI Usage & Quota Workbench"

VIProductVersion "${APP_VI_VERSION}"
VIAddVersionKey /LANG=2052 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "TokenPulse Windows 安装程序"
VIAddVersionKey /LANG=2052 "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright (c) ${APP_PUBLISHER}"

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
  ; Wait up to 4 seconds for an in-app updater's parent TokenPulse process to exit gracefully
  ; and release its file lock (allowing its own TunnelManager to clean up child ssh tunnels).
  StrCpy $9 0
  tp_wait_graceful_${ID}:
    IfFileExists "$INSTDIR\bin\TokenPulse.exe" 0 tp_graceful_done_${ID}
    ClearErrors
    FileOpen $8 "$INSTDIR\bin\TokenPulse.exe" a
    IfErrors tp_wait_next_${ID} tp_unlocked_close_${ID}
    tp_unlocked_close_${ID}:
      FileClose $8
      Goto tp_graceful_done_${ID}
    tp_wait_next_${ID}:
      IntOp $9 $9 + 1
      IntCmp $9 20 tp_graceful_done_${ID} 0 tp_graceful_done_${ID}
      Sleep 200
      Goto tp_wait_graceful_${ID}
  tp_graceful_done_${ID}:

  ; Terminate any remaining TokenPulse desktop & CLI processes WITHOUT `/T` so a silent
  ; installer launched directly by TokenPulse never terminates itself via parent-tree kill.
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM TokenPulse.exe'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\taskkill.exe" /F /IM tokenpulse-cli.exe'
  Pop $0
  Pop $1
  Sleep 450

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
  ; In silent (/S) mode, relaunch the updated app unless explicitly suppressed.
  IfSilent 0 done
  ReadEnvStr $0 "TOKENPULSE_UPDATER_RELAUNCH"
  StrCmp $0 "1" done
  ReadEnvStr $1 "TOKENPULSE_UPDATER_MODE"
  StrCmp $1 "cli" relaunch_cli relaunch_gui
relaunch_cli:
  IfFileExists "$INSTDIR\bin\tokenpulse-cli.exe" 0 done
  nsExec::Exec '"$INSTDIR\bin\tokenpulse-cli.exe" web -d --no-open'
  Goto done
relaunch_gui:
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
  nsExec::ExecToStack '"$INSTDIR\bin\tokenpulse-cli.exe" install-path add "$INSTDIR\bin"'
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

  ; Remove bin from User PATH via tokenpulse-cli before removing it (avoids PowerShell & 1024-char truncation)
  IfFileExists "$INSTDIR\bin\tokenpulse-cli.exe" 0 skip_uninst_path
    nsExec::ExecToStack '"$INSTDIR\bin\tokenpulse-cli.exe" install-path remove "$INSTDIR\bin"'
    Pop $0
    Pop $1
  skip_uninst_path:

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
