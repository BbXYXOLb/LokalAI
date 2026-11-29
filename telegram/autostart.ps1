param([ValidateSet('Install','Remove','Status')][string]$Action = 'Status')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = Join-Path $root 'runtime\node\node.exe'
$worker = Join-Path $PSScriptRoot 'worker.js'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$sha = [Security.Cryptography.SHA256]::Create()
try { $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant() + '|' + $user.ToLowerInvariant())))).Replace('-','').Substring(0,12) } finally { $sha.Dispose() }
$name = 'LokalAI-Telegram-' + $hash
if ($Action -eq 'Status') {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { 'installed' } else { 'not_installed' }
    exit 0
}
if ($Action -eq 'Remove') {
    if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
    'removed'
    exit 0
}
if (!(Test-Path -LiteralPath $node -PathType Leaf)) { throw 'Portable Node.js not found' }
$taskAction = New-ScheduledTaskAction -Execute $node -Argument ('"' + $worker + '"') -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $name -Action $taskAction -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
'installed'
