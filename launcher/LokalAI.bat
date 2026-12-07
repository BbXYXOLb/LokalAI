@echo off
setlocal
chcp 65001 >nul
if exist "%~dp0..\node_modules\playwright-core\.local-browsers" set "PLAYWRIGHT_BROWSERS_PATH=0"
for %%I in ("%~dp0..") do set "ROOT=%%~fI"
if exist "%ROOT%\runtime\node\node.exe" set "PATH=%ROOT%\runtime\node;%PATH%"
if exist "%ROOT%\installer\Runtime.ps1" if exist "%ROOT%\..\cache\playwright" set "PLAYWRIGHT_BROWSERS_PATH=%ROOT%\..\cache\playwright"
if exist "%ROOT%\..\app-updates\update-worker.js" (
  "%ROOT%\runtime\node\node.exe" "%ROOT%\..\app-updates\update-worker.js" recover "%ROOT%"
  if errorlevel 21 (
    echo LokalAI update recovery could not finish. Close other LokalAI windows and try again.
    pause
    exit /b 1
  )
  if errorlevel 1 exit /b 1
)
cd /d "%ROOT%"
if not exist "%ROOT%\node_modules\electron\dist\electron.exe" (
  echo [LokalAI] electron.exe не найден. Запустите: runtime\node\npm.cmd install
  pause
  exit /b 1
)
"%ROOT%\node_modules\electron\dist\electron.exe" "%ROOT%"
exit /b %ERRORLEVEL%
