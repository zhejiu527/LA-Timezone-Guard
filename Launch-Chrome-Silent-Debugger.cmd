@echo off
REM Optional reversible launcher to hide Chrome's "started debugging this browser" infobar.
REM Important: Chrome only reads --silent-debugger-extension-api on the first browser process launch.
REM Fully exit Chrome first (e.g., visit chrome://quit) before running this script.

set "CHROME_EXE=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_EXE%" set "CHROME_EXE=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_EXE%" set "CHROME_EXE=%LocalAppData%\Google\Chrome\Application\chrome.exe"

if not exist "%CHROME_EXE%" (
  echo Chrome executable not found. Please edit this script with your chrome.exe path.
  pause
  exit /b 1
)

start "" "%CHROME_EXE%" --silent-debugger-extension-api
