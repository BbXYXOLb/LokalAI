function Test-LokalAISetupElevated {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } finally { $identity.Dispose() }
}

function Show-LokalAISetupNormalUserMessage {
    $message = @'
Установщик LokalAI запущен от имени администратора.

Закройте это окно и откройте установщик двойным щелчком в Проводнике. Не выбирайте «Запуск от имени администратора». Если вы вошли под другой учётной записью, вернитесь в свою обычную.

Windows сама запросит разрешение, если оно понадобится для системного компонента.
'@
    $shell = New-Object -ComObject WScript.Shell
    [void]$shell.Popup($message, 0, 'Установка LokalAI', 64)
}
