# Создаёт ярлык LokalAI на рабочем столе текущего пользователя (без админ-прав).
# Консоль отладки сворачивается (WindowStyle=7), чтобы не мешать.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$bat = Join-Path $root 'launcher\LokalAI.bat'
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = Join-Path $desktop 'LokalAI.lnk'
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($lnk)
$sc.TargetPath = $bat
$sc.WorkingDirectory = $root
$sc.WindowStyle = 7
$sc.IconLocation = "$electron,0"
$sc.Description = 'LokalAI — локальный ИИ-ассистент'
$sc.Save()
Write-Output "Ярлык создан: $lnk"

