function Find-Docker {
    $candidate = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
    if (Test-Path -LiteralPath $candidate) { return $candidate }
    $command = Get-Command docker.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($command) { return @($command)[0].Source }
}

function Set-DockerExecutable {
    $script:Docker = Find-Docker
    if (!$script:Docker) { return }
    $bin = Split-Path $script:Docker -Parent
    if (($env:Path -split ';')[0] -ne $bin) { $env:Path = "$bin;$env:Path" }
}

function Test-Docker {
    if (!$script:Docker) { return $false }
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $script:Docker
    $start.Arguments = "--context desktop-linux info --format `"{{.OSType}}`""
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    try {
        $process = [Diagnostics.Process]::Start($start)
        try {
            $output = $process.StandardOutput.ReadToEndAsync()
            [void]$process.StandardError.ReadToEndAsync()
            if (!$process.WaitForExit(8000)) {
                if (!$process.HasExited) { $process.Kill() }
                return $false
            }
            return $process.ExitCode -eq 0 -and $output.Wait(500) -and $output.Result.Trim() -eq 'linux'
        } finally { $process.Dispose() }
    } catch { return $false }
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
            Write-Host "Docker Engine пока недоступен. Проверка $i из $Attempts."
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
    $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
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
    if (!(Test-Path -LiteralPath $desktop)) {
        Write-Host 'Устанавливаем Docker Desktop.'
        if ((Install-Package 'Docker.DockerDesktop' -DetectRestart) -eq 'RestartRequired') { return 'RestartRequired' }
    }
    if (Test-Path -LiteralPath $desktop) {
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
