function Get-DockerRegistryRoots {
    if ($env:OS -ne 'Windows_NT') { return }
    foreach ($hive in @('HKCU:', 'HKLM:')) {
        foreach ($appName in @('Docker Desktop.exe', 'docker.exe')) {
            $entry = Get-Item -LiteralPath "$hive\Software\Microsoft\Windows\CurrentVersion\App Paths\$appName" -ErrorAction SilentlyContinue
            if ($entry) {
                $executable = [Environment]::ExpandEnvironmentVariables([string]$entry.GetValue('')).Trim('"')
                if ($executable -and [IO.Path]::IsPathRooted($executable)) {
                    $directory = Split-Path -Parent $executable
                    if ($directory -match '[\\/]resources[\\/]bin$') { Split-Path -Parent (Split-Path -Parent $directory) }
                    else { $directory }
                }
            }
        }
        foreach ($prefix in @('Software', 'Software\WOW6432Node')) {
            $uninstall = "$hive\$prefix\Microsoft\Windows\CurrentVersion\Uninstall"
            Get-ItemProperty -Path "$uninstall\*" -ErrorAction SilentlyContinue |
                Where-Object { $_.DisplayName -eq 'Docker Desktop' -and $_.InstallLocation } |
                ForEach-Object { [Environment]::ExpandEnvironmentVariables([string]$_.InstallLocation).Trim('"') }
        }
    }
}

function Get-DockerInstallRoots {
    $directories = @(
        foreach ($process in @(Get-Process -Name 'Docker Desktop','com.docker.backend' -ErrorAction SilentlyContinue)) {
            if (!$process.Path) { continue }
            $name = [IO.Path]::GetFileName($process.Path)
            if ($name -eq 'Docker Desktop.exe') { Split-Path -Parent $process.Path }
            elseif ($name -eq 'com.docker.backend.exe') {
                $directory = Split-Path -Parent $process.Path
                if ((Split-Path -Leaf $directory) -eq 'resources') { Split-Path -Parent $directory }
            }
        }
        Get-DockerRegistryRoots
        if ($env:LOCALAPPDATA) {
            Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop'
            Join-Path $env:LOCALAPPDATA 'Programs\Docker\Docker'
        }
        if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'Docker\Docker' }
    )
    $directories | Where-Object { $_ -and [IO.Path]::IsPathRooted($_) } | Select-Object -Unique
}

function Find-Docker {
    foreach ($directory in Get-DockerInstallRoots) {
        $candidate = Join-Path $directory 'resources\bin\docker.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf -ErrorAction SilentlyContinue) { return $candidate }
    }
    $command = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($command) { return @($command)[0].Source }
}

function Find-DockerDesktop {
    foreach ($directory in Get-DockerInstallRoots) {
        $candidate = Join-Path $directory 'Docker Desktop.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf -ErrorAction SilentlyContinue) { return $candidate }
    }
}

function Set-DockerExecutable {
    $script:Docker = Find-Docker
    if (!$script:Docker) { return }
    $bin = Split-Path $script:Docker -Parent
    $separator = [IO.Path]::PathSeparator
    $previous = @(($env:Path -split [regex]::Escape([string]$separator)) | Where-Object { $_ -and $_ -ne $bin })
    $env:Path = (@($bin) + @($previous)) -join $separator
}

function Invoke-DockerSetupProbe([string]$Arguments) {
    if (!$script:Docker) { return @{ Ok = $false; Error = 'docker.exe не найден.' } }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $script:Docker
    $start.Arguments = "--context desktop-linux $Arguments"
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    try {
        $process = [Diagnostics.Process]::Start($start)
        try {
            $output = $process.StandardOutput.ReadToEndAsync()
            $errors = $process.StandardError.ReadToEndAsync()
            if (!$process.WaitForExit(8000)) {
                if (!$process.HasExited) { $process.Kill() }
                return @{ Ok = $false; Error = "Docker CLI не ответил за 8 секунд ($Arguments)." }
            }
            $stdout = if ($output.Wait(500)) { $output.Result.Trim() } else { '' }
            $stderr = if ($errors.Wait(500)) { $errors.Result.Trim() } else { '' }
            if ($process.ExitCode -ne 0) {
                $details = if ($stderr) { $stderr } else { $stdout }
                if ($details.Length -gt 1400) { $details = $details.Substring(0, 1400) }
                return @{ Ok = $false; Error = "Docker CLI, код $($process.ExitCode). $details" }
            }
            return @{ Ok = $true; Output = $stdout }
        } finally { $process.Dispose() }
    } catch { return @{ Ok = $false; Error = "Ошибка запуска docker.exe: $($_.Exception.Message)" } }
}

function Test-Docker {
    $probe = Invoke-DockerSetupProbe 'info --format "{{.OSType}}"'
    $script:DockerDiagnostic = if (!$probe.Ok) { $probe.Error } elseif ($probe.Output -ne 'linux') {
        "Docker CLI отвечает, но тип движка: '$($probe.Output)'. Нужен Linux Engine."
    } else { '' }
    return $probe.Ok -and $probe.Output -eq 'linux'
}

function Get-SetupBootId {
    try { return 'boot-' + (Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToUniversalTime().Ticks }
    catch { return $null }
}

function Read-SetupProgress([string]$File) {
    if (!(Test-Path -LiteralPath $File -PathType Leaf)) { return @{} }
    try { return (Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop) }
    catch { return @{} }
}

function Save-SetupProgress([string]$File, [hashtable]$State) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $File) | Out-Null
    $temp = $File + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temp, ($State | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $File) { [IO.File]::Replace($temp, $File, [NullString]::Value) }
        else { [IO.File]::Move($temp, $File) }
    } finally { Remove-Item -LiteralPath $temp -ErrorAction SilentlyContinue }
}

function Show-DockerSetupChoice([switch]$RestartRequired) {
    Add-Type -AssemblyName System.Windows.Forms
    $form = [Windows.Forms.Form]::new()
    try {
        $form.Text = 'Установка LokalAI'
        $form.StartPosition = 'CenterScreen'
        $form.AutoSize = $true
        $form.AutoSizeMode = 'GrowAndShrink'
        $form.MinimizeBox = $false
        $form.MaximizeBox = $false
        $form.TopMost = $true
        $layout = [Windows.Forms.FlowLayoutPanel]::new()
        $layout.FlowDirection = 'TopDown'
        $layout.WrapContents = $false
        $layout.AutoSize = $true
        $layout.Padding = [Windows.Forms.Padding]::new(12)
        $form.Controls.Add($layout)
        $label = [Windows.Forms.Label]::new()
        $label.AutoSize = $true
        $label.MaximumSize = [Drawing.Size]::new(460, 0)
        $label.Text = if ($RestartRequired) {
            'Для завершения установки WSL или Docker требуется перезагрузка Windows. После перезагрузки откройте этот установщик снова. Настройки установки сохранены.'
        } else {
            'Docker Desktop установлен, но движок Docker ещё не готов. Откройте Docker Desktop, завершите первоначальную настройку и дождитесь запуска движка Linux (WSL 2). Затем нажмите «Повторить проверку». Если требуется перезагрузка, выберите «Продолжить позже» и откройте этот установщик снова.'
        }
        if (!$RestartRequired -and $script:DockerDiagnostic) {
            $label.Text += "`r`n`r`n" + $script:DockerDiagnostic
        }
        $layout.Controls.Add($label)
        if (!$RestartRequired) {
            $retry = [Windows.Forms.Button]::new()
            $retry.Text = 'Повторить проверку'
            $retry.AutoSize = $true
            $retry.DialogResult = 'Retry'
            $layout.Controls.Add($retry)
            $form.AcceptButton = $retry
        }
        $later = [Windows.Forms.Button]::new()
        $later.Text = 'Продолжить позже'
        $later.AutoSize = $true
        $later.DialogResult = 'Cancel'
        $layout.Controls.Add($later)
        $form.CancelButton = $later
        return $form.ShowDialog() -eq [Windows.Forms.DialogResult]::Retry
    } finally { $form.Dispose() }
}

function Wait-DockerEngine([int]$Attempts = 12, [int]$DelaySeconds = 5) {
    Write-Host 'Ожидаем Docker. Завершите первоначальную настройку в окне Docker Desktop.'
    do {
        for ($i = 1; $i -le $Attempts; $i++) {
            Set-DockerExecutable
            if (Test-Docker) {
                Write-Host 'Docker Engine (Linux) готов.'
                return $true
            }
            Write-Host "Проверка Docker $i из ${Attempts}: $script:DockerDiagnostic"
            if ($i -lt $Attempts) { Start-Sleep -Seconds $DelaySeconds }
        }
    } while (Show-DockerSetupChoice)
    Write-Host 'Установка приостановлена. После настройки Docker снова откройте этот установщик.'
    return $false
}

function Test-SetupWsl([string]$Executable) {
    $ErrorActionPreference = 'Continue'
    & $Executable --status *> $null
    return $LASTEXITCODE -eq 0
}

function Start-Docker([string]$RestartBoot) {
    Set-DockerExecutable
    if (Test-Docker) { return 'Ready' }
    if ($RestartBoot -and $RestartBoot -eq (Get-SetupBootId)) { return 'RestartRequired' }
    $desktop = Find-DockerDesktop
    if (!$desktop -and (Get-Process -Name 'Docker Desktop','com.docker.backend' -ErrorAction SilentlyContinue)) {
        if (Wait-DockerEngine) { return 'Ready' }
        return 'Deferred'
    }
    if ($desktop) {
        Write-Host "Docker Desktop найден: $desktop"
        if (!(Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
            try { Start-Process -FilePath $desktop }
            catch { Write-Host 'Откройте Docker Desktop вручную через меню «Пуск».' }
        }
        if (Wait-DockerEngine) { return 'Ready' }
        return 'Deferred'
    }
    $wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
    if (!(Test-Path -LiteralPath $wsl)) { throw 'WSL 2 is unavailable. Install a supported Windows 10/11 update.' }
    if (!(Test-SetupWsl $wsl)) {
        Write-Host 'Подготавливаем WSL 2. Windows запросит повышение прав для WSL.'
        try {
            $process = Start-Process $wsl -ArgumentList '--install','--no-distribution' -Verb RunAs -PassThru -Wait
        } catch {
            if ($_.Exception.NativeErrorCode -eq 1223) { return 'Deferred' }
            throw
        }
        if ($process.ExitCode -in @(1641, 3010)) { return 'RestartRequired' }
        if ($process.ExitCode -ne 0) { throw "WSL installation failed: $($process.ExitCode)" }
        if (!(Test-SetupWsl $wsl)) { return 'RestartRequired' }
    }
    Write-Host 'Устанавливаем Docker Desktop.'
    if ((Install-Package 'Docker.DockerDesktop' -DetectRestart) -eq 'RestartRequired') { return 'RestartRequired' }
    $desktop = Find-DockerDesktop
    if ($desktop) {
        Write-Host 'Docker Desktop установлен. Проверяем готовность движка Docker.'
        if (!(Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue)) {
            try { Start-Process -FilePath $desktop }
            catch { Write-Host 'Откройте Docker Desktop вручную через меню «Пуск».' }
        }
    } else {
        Write-Host 'Docker Desktop ещё не появился в стандартной папке. Проверьте окно установки Docker.'
    }
    if (Wait-DockerEngine) { return 'Ready' }
    return 'Deferred'
}
