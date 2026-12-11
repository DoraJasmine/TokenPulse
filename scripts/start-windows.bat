@echo off
rem TokenPulse Windows launcher
rem Double-click to launch TokenPulse desktop app, or pass "--web" to start headless Web mode.
setlocal
set "ROOT=%~dp0.."

if /I "%~1"=="--web" goto webmode
if /I "%~1"=="web" goto webmode

set "APP_EXE="
if exist "%ROOT%\target\release\TokenPulse.exe" set "APP_EXE=%ROOT%\target\release\TokenPulse.exe"
if not defined APP_EXE if exist "D:\TokenPulse\bin\TokenPulse.exe" set "APP_EXE=D:\TokenPulse\bin\TokenPulse.exe"
if not defined APP_EXE if exist "%LOCALAPPDATA%\TokenPulse\bin\TokenPulse.exe" set "APP_EXE=%LOCALAPPDATA%\TokenPulse\bin\TokenPulse.exe"

if not defined APP_EXE (
  echo [TokenPulse] TokenPulse.exe not found.
  echo Run: powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1"
  pause
  exit /b 1
)

start "" "%APP_EXE%"
exit /b 0

:webmode
set "CLI_EXE="
if exist "%ROOT%\target\release\tokenpulse-cli.exe" set "CLI_EXE=%ROOT%\target\release\tokenpulse-cli.exe"
if not defined CLI_EXE if exist "D:\TokenPulse\bin\tokenpulse-cli.exe" set "CLI_EXE=D:\TokenPulse\bin\tokenpulse-cli.exe"
if not defined CLI_EXE if exist "%LOCALAPPDATA%\TokenPulse\bin\tokenpulse-cli.exe" set "CLI_EXE=%LOCALAPPDATA%\TokenPulse\bin\tokenpulse-cli.exe"

if not defined CLI_EXE (
  echo [TokenPulse] tokenpulse-cli.exe not found.
  echo Run: powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1"
  exit /b 1
)

set "PORT=3847"
if not "%~2"=="" set "PORT=%~2"
"%CLI_EXE%" web --port %PORT% --background --no-open
if errorlevel 1 exit /b 1
echo TokenPulse Web started at http://127.0.0.1:%PORT%
exit /b 0
