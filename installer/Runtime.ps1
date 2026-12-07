function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $Executable" }
}

function Get-VerifiedDownload([string]$Url, [string]$File, [string]$Sha256) {
    if ((Test-Path -LiteralPath $File -PathType Leaf) -and (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Sha256) {
        Write-Host ('Using verified download: ' + [IO.Path]::GetFileName($File))
        return
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $File) | Out-Null
    $partial = $File + '.' + [guid]::NewGuid().ToString('N') + '.partial'
    try {
        Invoke-WebRequest -UseBasicParsing $Url -OutFile $partial -TimeoutSec 180
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $Sha256) {
            throw ('SHA-256 verification failed: ' + [IO.Path]::GetFileName($File))
        }
        Move-Item -LiteralPath $partial -Destination $File -Force
    } finally {
        Remove-SetupDirectory $partial
    }
}

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user;$env:Path"
}

function Test-WinGet([string]$Executable) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Executable
    $start.Arguments = '--version'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    try {
        $child = [Diagnostics.Process]::Start($start)
        try {
            $stdout = $child.StandardOutput.ReadToEndAsync()
            [void]$child.StandardError.ReadToEndAsync()
            if (!$child.WaitForExit(6000)) { $child.Kill(); return $false }
            return $child.ExitCode -eq 0 -and $stdout.Wait(500) -and $stdout.Result.Trim() -match '^v?\d+\.\d+'
        } finally { $child.Dispose() }
    } catch { return $false }
}

function Get-AppInstaller {
    if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
        Get-AppxPackage -Name Microsoft.DesktopAppInstaller -ErrorAction SilentlyContinue |
            Sort-Object Version -Descending | Select-Object -First 1
    }
}

function Find-WinGet {
    $command = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue
    $package = Get-AppInstaller
    $candidates = @(
        if ($command) { @($command)[0].Source }
        if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\winget.exe' }
        if ($package.InstallLocation) { Join-Path $package.InstallLocation 'winget.exe' }
    )
    foreach ($candidate in ($candidates | Select-Object -Unique)) {
        if ((Test-Path -LiteralPath $candidate -PathType Leaf -ErrorAction SilentlyContinue) -and (Test-WinGet $candidate)) { return $candidate }
    }
}

function Resolve-WinGet {
    $exe = Find-WinGet
    if ($exe) { return $exe }
    Write-Host 'WinGet отсутствует или не отвечает. Установщик может использовать прямую загрузку.'
    if ($script:WinGetRepairOffered) { return }
    $script:WinGetRepairOffered = $true
    try { $choice = Read-Host '[W] Восстановить или установить WinGet, [Enter] продолжить без него' } catch { $choice = '' }
    if ($choice -ne 'w') { return }
    try {
        $package = Get-AppInstaller
        if ($package.InstallLocation) {
            $manifest = Join-Path $package.InstallLocation 'AppxManifest.xml'
            Add-AppxPackage -DisableDevelopmentMode -Register $manifest -ErrorAction Stop
        } else {
            # AppX verifies the publisher signature and refuses unsigned bundles.
            $bundle = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-appinstaller-' + [guid]::NewGuid().ToString('N') + '.msixbundle')
            try {
                Invoke-WebRequest -UseBasicParsing 'https://aka.ms/getwinget' -OutFile $bundle -TimeoutSec 120
                Add-AppxPackage -Path $bundle -ErrorAction Stop
            } finally { Remove-SetupDirectory $bundle }
        }
        Refresh-Path
    } catch {
        Write-Warning ('Восстановление WinGet завершилось ошибкой. Можно обновить App Installer через Microsoft Store. ' + $_.Exception.Message)
    }
    Find-WinGet
}

function Install-VendorPackage([string]$Id, [switch]$DetectRestart) {
    $ErrorActionPreference = 'Stop'
    $package = switch ($Id) {
        'Docker.DockerDesktop' { @{
            Url = 'https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe'
            Name = 'Docker-Desktop-Installer.exe'; Publisher = 'Docker Inc'; Args = @('install')
        } }
        'Python.Python.3.12' { @{
            Url = 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe'
            Name = 'python-3.12.10-amd64.exe'; Publisher = 'Python Software Foundation'; Args = @()
        } }
    }
    if (!$package) {
        $link = switch ($Id) {
            'TheDocumentFoundation.LibreOffice' { 'https://www.libreoffice.org/download/download-libreoffice/' }
            'UB-Mannheim.TesseractOCR' { 'https://github.com/UB-Mannheim/tesseract/wiki' }
        }
        throw "Для $Id недоступна автоматическая установка без WinGet. Сайт разработчика: $link. Установите компонент и повторите проверку либо пропустите его."
    }
    $folder = Join-Path $env:LOCALAPPDATA 'LokalAI\cache\vendor-installers'
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
    $file = Join-Path $folder $package.Name
    function Test-VendorSignature([string]$FileName) {
        if (!(Test-Path -LiteralPath $FileName -PathType Leaf)) { return $false }
        $signature = Get-AuthenticodeSignature -LiteralPath $FileName
        return $signature.Status -eq 'Valid' -and
            $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false).Replace(',', '').Trim().TrimEnd('.') -eq $package.Publisher
    }
    if (!(Test-VendorSignature $file)) {
        $partial = $file + '.' + [guid]::NewGuid().ToString('N') + '.exe'
        try {
            Write-Host "Скачиваем $Id с сайта разработчика."
            Invoke-WebRequest -UseBasicParsing $package.Url -OutFile $partial -TimeoutSec 300
            if (!(Test-VendorSignature $partial)) { throw "Цифровая подпись установщика $Id не прошла проверку." }
            Move-Item -LiteralPath $partial -Destination $file -Force
        } finally { Remove-SetupDirectory $partial }
    }
    if (!(Test-VendorSignature $file)) { throw "Цифровая подпись установщика $Id не прошла проверку." }
    Write-Host "Открываем подписанный установщик $Id. Подтвердите установку в его окне."
    $options = @{ FilePath = $file; PassThru = $true; Wait = $true }
    if ($package.Args.Count) { $options.ArgumentList = $package.Args }
    $result = Start-Process @options
    if ($DetectRestart -and $result.ExitCode -in @(1641, 3010)) { return 'RestartRequired' }
    if ($result.ExitCode -ne 0) { throw "Установщик $Id вернул код $($result.ExitCode)." }
    Refresh-Path
}

function Find-InstalledSetupPackage([string]$Id) {
    $paths = switch ($Id) {
        'Docker.DockerDesktop' { if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe' } }
        'TheDocumentFoundation.LibreOffice' { if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'LibreOffice\program\soffice.exe' } }
        'UB-Mannheim.TesseractOCR' {
            if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'Tesseract-OCR\tesseract.exe' }
            $command = Get-Command tesseract.exe -CommandType Application -ErrorAction SilentlyContinue
            if ($command) { @($command)[0].Source }
        }
        'Python.Python.3.12' {
            if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe' }
            if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'Python312\python.exe' }
        }
    }
    $paths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

function Install-Package([string]$Id, [switch]$DetectRestart) {
    if (Find-InstalledSetupPackage $Id) {
        Write-Host "$Id уже установлен."
        Refresh-Path
        return
    }
    $ErrorActionPreference = 'Continue'
    $exe = Resolve-WinGet
    if (!$exe) { return Install-VendorPackage $Id -DetectRestart:$DetectRestart }
    & $exe list --id $Id --exact --source winget --accept-source-agreements *> $null
    if ($LASTEXITCODE -eq 0) { Refresh-Path; return }
    Write-Host "Устанавливаем $Id через WinGet."
    & $exe install --id $Id --exact --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity *> $null
    $code = $LASTEXITCODE
    if ($DetectRestart -and $code -in @(1641, 3010, -1978334967, -1978334966, -1978334965)) { return 'RestartRequired' }
    if ($code -ne 0) {
        Write-Warning "$Id : WinGet вернул код $code. Журнал доступен через winget --logs."
        if ($Id -in @('Docker.DockerDesktop', 'Python.Python.3.12')) {
            try { $choice = Read-Host '[D] Открыть подписанный установщик с сайта разработчика, [Enter] отложить' } catch { $choice = '' }
            if ($choice -eq 'd') { return Install-VendorPackage $Id -DetectRestart:$DetectRestart }
        }
        throw "Установка $Id через WinGet завершилась с кодом $code."
    }
    Refresh-Path
}

function Install-Node([string]$Stage, [string]$Downloads, [string]$Cache = $Downloads, [string]$ExistingRuntime) {
    $version = '24.22.3'
    $runtimes = @(
        if ($ExistingRuntime) { $ExistingRuntime }
        if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs' }
    )
    foreach ($directory in $runtimes) {
        $binary = Join-Path $directory 'node.exe'
        $npm = Join-Path $directory 'node_modules\npm\bin\npm-cli.js'
        if ((Test-Path -LiteralPath $binary -PathType Leaf) -and (Test-Path -LiteralPath $npm -PathType Leaf)) {
            try { $actual = & $binary --version 2>$null } catch { $actual = '' }
            if ($actual -eq "v$version") {
                $destination = Join-Path $Stage 'runtime'
                New-Item -ItemType Directory -Force -Path $destination | Out-Null
                Copy-Item -LiteralPath $directory -Destination (Join-Path $destination 'node') -Recurse
                Write-Host "Используем существующий Node.js $version."
                return
            }
        }
    }
    $name = "node-v$version-win-x64.zip"
    $archive = Join-Path $Cache $name
    Get-VerifiedDownload "https://nodejs.org/dist/v$version/$name" $archive 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
    Expand-Archive -LiteralPath $archive -DestinationPath $Downloads
    $runtime = Join-Path $Stage 'runtime'
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    Move-Item (Join-Path $Downloads "node-v$version-win-x64") (Join-Path $runtime 'node')
}

function Install-AppDependencies([string]$Stage, [switch]$SkipBrowser, [string]$Cache) {
    $bin = Join-Path $Stage 'runtime\node'
    $node = Join-Path $bin 'node.exe'
    $npm = Join-Path $bin 'node_modules\npm\bin\npm-cli.js'
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $npm -PathType Leaf)) {
        throw 'Bundled Node.js or npm is missing.'
    }

    $previousPath = $env:Path
    $previousNpmCache = $env:npm_config_cache
    if ($Cache) { $env:npm_config_cache = Join-Path $Cache 'npm' }
    $previousBrowsers = $env:PLAYWRIGHT_BROWSERS_PATH
    $env:Path = "$bin;$previousPath"
    try {
        Push-Location $Stage
        try {
            Invoke-Checked $node @($npm, 'ci', '--no-audit', '--no-fund', '--prefer-offline')
            if (!$SkipBrowser) {
                Invoke-Checked $node @('node_modules/electron/install.js')
                $env:PLAYWRIGHT_BROWSERS_PATH = if ($Cache) { Join-Path $Cache 'playwright' } else { '0' }
                Invoke-Checked $node @('node_modules/playwright/cli.js', 'install', 'chromium')
            }
        } finally { Pop-Location }
    } finally {
        $env:Path = $previousPath
        $env:npm_config_cache = $previousNpmCache
        $env:PLAYWRIGHT_BROWSERS_PATH = $previousBrowsers
    }
}

function Remove-SetupDirectory([string]$Directory) {
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
        try {
            if (Test-Path -LiteralPath $Directory) {
                Remove-Item -LiteralPath $Directory -Recurse -Force -ErrorAction Stop
            }
            return
        } catch {
            if ($attempt -lt 4) {
                Start-Sleep -Milliseconds (250 * ($attempt + 1))
            } else {
                Write-Warning "Could not remove temporary directory '$Directory': $($_.Exception.Message)" -WarningAction Continue
            }
        }
    }
}

function Install-OptionalComponent([string]$Name, [scriptblock]$Install) {
    for (;;) {
        try {
            & $Install
            return
        } catch {
            Write-Warning "$Name was not fully installed. $($_.Exception.Message)" -WarningAction Continue
            try { $choice = Read-Host '[R]etry or [S]kip (default)' } catch { $choice = 's' }
            if ($choice -ne 'r') { return }
        }
    }
}
