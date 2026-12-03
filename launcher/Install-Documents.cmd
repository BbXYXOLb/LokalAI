@echo off
setlocal
chcp 65001 >nul
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0Install-Documents.ps1" -Choose
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
