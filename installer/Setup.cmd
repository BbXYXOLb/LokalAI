@echo off
setlocal
chcp 65001 >nul
set "SETUP_PS=%SystemRoot%\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
if exist "%SETUP_PS%" goto run
set "SETUP_PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if exist "%SETUP_PS%" goto run
set "SETUP_PS=%ProgramFiles%\PowerShell\7\pwsh.exe"
if exist "%SETUP_PS%" goto run
for %%P in (pwsh.exe powershell.exe) do if not "%%~$PATH:P"=="" (
    set "SETUP_PS=%%~$PATH:P"
    goto run
)
echo PowerShell was not found. Restore Windows PowerShell or install PowerShell 7, then rerun Setup.
pause
exit /b 1

:run
set "LOKALAI_SETUP_PRIVILEGES=%~dp0Setup-Privileges.ps1"
"%SETUP_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; . $env:LOKALAI_SETUP_PRIVILEGES; if (Test-LokalAISetupElevated) { Show-LokalAISetupNormalUserMessage; exit 5 }; exit 0"
set "RESULT=%ERRORLEVEL%"
if "%RESULT%"=="5" exit /b 5
if not "%RESULT%"=="0" (
    pause
    exit /b %RESULT%
)
"%SETUP_PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" %*
set "RESULT=%ERRORLEVEL%"
if "%RESULT%"=="5" exit /b 5
if "%RESULT%"=="20" exit /b 20
if not "%RESULT%"=="0" if not defined LOKALAI_MIGRATION_ID pause
exit /b %RESULT%
