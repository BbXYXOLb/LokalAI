@echo off
setlocal
chcp 65001 >nul
if exist "%~dp0..\node_modules\playwright-core\.local-browsers" set "PLAYWRIGHT_BROWSERS_PATH=0"
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
if exist "%ROOT%\runtime\node\node.exe" set "PATH=%ROOT%\runtime\node;%PATH%"
cd /d "%ROOT%"
if not exist "%ROOT%\node_modules\electron\dist\electron.exe" (
  echo [LokalAI] electron.exe не найден. Запустите: runtime\node\npm.cmd install
  pause
  exit /b 1
)
"%ROOT%\node_modules\electron\dist\electron.exe" "%ROOT%"
exit /b %ERRORLEVEL%
