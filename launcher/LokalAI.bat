@echo off
rem LokalAI — запуск с консолью (отладка). Для обычного запуска — ярлык на рабочем столе.
setlocal
set ROOT=%~dp0..
cd /d "%ROOT%"
if not exist "%ROOT%\node_modules\electron\dist\electron.exe" (
  echo [LokalAI] electron.exe не найден. Запустите: runtime\node\npm.cmd install
  pause
  exit /b 1
)
"%ROOT%\node_modules\electron\dist\electron.exe" "%ROOT%"
