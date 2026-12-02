[CmdletBinding()]
param(
    [string]$Model,
    [switch]$SkipDocumentDependencies,
    [switch]$LibreOffice,
    [switch]$Tesseract,
    [switch]$PythonPdf,
    [switch]$NoLaunch
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

. (Join-Path $PSScriptRoot 'Runtime.ps1')

function Test-Docker {
    $ErrorActionPreference = 'Continue'
    if (!$script:Docker) { return $false }
    & $script:Docker --context desktop-linux info --format '{{.OSType}}' 2>$null | Out-Null
    return $LASTEXITCODE -eq 0
}

function Find-Docker {
    $candidate = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin\docker.exe'
    if (Test-Path $candidate) { return $candidate }
    $command = Get-Command docker.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
}

function Add-DockerToPath {
    if (!$script:Docker) { return }
    $bin = Split-Path $script:Docker -Parent
    if (($env:Path -split ';')[0] -ne $bin) { $env:Path = "$bin;$env:Path" }
}

function Start-Docker {
    if (!(Test-Docker)) {
        $wsl = Join-Path $env:SystemRoot 'System32\wsl.exe'
        if (!(Test-Path $wsl)) { throw 'WSL 2 is unavailable. Install a supported Windows 10/11 update.' }
        $ErrorActionPreference = 'Continue'
        & $wsl --status *> $null
        $wslStatus = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($wslStatus -ne 0) {
            Write-Host 'Preparing WSL 2. Approve the Windows elevation prompt.'
            try {
                $process = Start-Process $wsl -ArgumentList '--install','--no-distribution' -Verb RunAs -PassThru -Wait
            } catch {
                if ($_.Exception.NativeErrorCode -eq 1223) {
                    throw 'Windows elevation was cancelled (1223). Run Setup again to resume WSL installation.'
                }
                throw
            }
            if ($process.ExitCode -notin @(0, 3010)) { throw "WSL installation failed: $($process.ExitCode)" }
            throw 'Restart Windows if requested and run this installer again to continue after WSL setup.'
        }
        if (!$script:Docker) {
            Install-Package 'Docker.DockerDesktop'
            $script:Docker = Find-Docker
            Add-DockerToPath
        }
        $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
        if (!(Test-Path $desktop)) { throw 'Docker Desktop was not found in the standard installation directory.' }
        Start-Process -FilePath $desktop
        Write-Host 'Waiting for Docker Desktop. If prompted, review its license in the Docker window.'
        $limit = (Get-Date).AddMinutes(5)
        while (!(Test-Docker)) {
            if ((Get-Date) -ge $limit) { throw 'Docker is not ready. Resolve the message in Docker Desktop, then rerun Setup.' }
            Start-Sleep -Seconds 3
        }
    }
}

function Start-Ollama([int]$Port) {
    $container = 'lokalai-ollama'
    $volume = 'lokalai-ollama-models'
    $image = 'ollama/ollama:0.13.5@sha256:2c9595c555fd70a28363489ac03bd5bf9e7c5bdf2890373c3a830ffd7252ce6d'
    $binding = "127.0.0.1:${Port}:11434"
    $existing = & $script:Docker --context desktop-linux container ls --all --filter 'name=^/lokalai-ollama$' --format '{{.Names}}'
    if ($LASTEXITCODE -ne 0) { throw 'Could not query containers.' }
    if ($existing -eq $container) {
        $info = & $script:Docker --context desktop-linux inspect --type container $container | ConvertFrom-Json
        if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the existing container.' }
        $ports = @($info.HostConfig.PortBindings.'11434/tcp')
        $mount = @($info.Mounts | Where-Object { $_.Type -eq 'volume' -and $_.Name -eq $volume -and $_.Destination -eq '/root/.ollama' })
        if ($info.Config.Labels.'app.lokalai.managed' -ne 'ollama' -or $ports.Count -ne 1 -or
            $ports[0].HostIp -ne '127.0.0.1' -or $ports[0].HostPort -ne "$Port" -or $mount.Count -ne 1) {
            throw 'The existing lokalai-ollama container has unexpected settings; it was left untouched.'
        }
        Invoke-Checked $script:Docker @('--context','desktop-linux','start',$container)
    } else {
        $ErrorActionPreference = 'Continue'
        & $script:Docker --context desktop-linux image inspect $image *> $null
        $cachedImage = $LASTEXITCODE -eq 0
        $ErrorActionPreference = 'Stop'
        if (!$cachedImage) { Invoke-Checked $script:Docker @('--context','desktop-linux','pull',$image) }
        Invoke-Checked $script:Docker @('--context','desktop-linux','run','--detach','--restart','unless-stopped',
            '--label','app.lokalai.managed=ollama','--name',$container,'--publish',$binding,
            '--mount',"type=volume,source=$volume,target=/root/.ollama",'--env','OLLAMA_CONTEXT_LENGTH=8192',$image)
    }
    $url = "http://127.0.0.1:$Port"
    $deadline = (Get-Date).AddMinutes(2)
    do {
        try {
            $tags = Invoke-RestMethod "$url/api/tags" -TimeoutSec 3
            if ($null -ne $tags.models) { return $url }
        } catch { Start-Sleep -Seconds 2 }
    } while ((Get-Date) -lt $deadline)
    throw 'Ollama did not answer /api/tags on the loopback port.'
}

function Choose-Model {
    Write-Host '1  qwen2.5:3b (default, about 2 GB)'
    Write-Host '2  qwen2.5:7b (about 5 GB)'
    Write-Host '3  Enter a model from the Ollama library'
    Write-Host '0  Install without a model'
    switch (Read-Host 'Model [1]') {
        ''  { 'qwen2.5:3b' }
        '1' { 'qwen2.5:3b' }
        '2' { 'qwen2.5:7b' }
        '3' { Read-Host 'Ollama model tag' }
        '0' { 'none' }
        default { throw 'Select 0, 1, 2 or 3.' }
    }
}

if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'LokalAI Setup requires x64 Windows.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Launch Setup as your usual user. Windows will ask for elevation only for system packages.'
}
if (!(Get-Command winget -ErrorAction SilentlyContinue)) { throw 'Install or update Microsoft App Installer (winget) and rerun Setup.' }
$source = Split-Path $PSScriptRoot -Parent
$root = Join-Path $env:LOCALAPPDATA 'LokalAI'
$app = Join-Path $root 'app'
$previousConfig = Join-Path $app 'config\config.json'
$old = if (Test-Path $previousConfig) { Get-Content $previousConfig -Raw -Encoding UTF8 | ConvertFrom-Json }
if ((Test-Path $app) -and (!$old -or $old.engine.backend -ne 'ollama')) {
    throw 'The existing install directory does not contain a managed Ollama installation.'
}
function Assert-LokalAIClosed([string]$AppPath) {
    if (Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
        $_.ExecutablePath -eq (Join-Path $AppPath 'node_modules\electron\dist\electron.exe')
    }) { throw 'Exit LokalAI from its tray menu before updating.' }
}
Assert-LokalAIClosed $app

$script:Docker = Find-Docker
Add-DockerToPath
Write-Host 'Step 1/3: Docker Desktop and Ollama'
Start-Docker
$port = if ($old) { [int]$old.engine.port } else { 11435 }
$url = Start-Ollama $port
if (!$PSBoundParameters.ContainsKey('Model')) {
    $Model = if ($old -and $old.engine.modelId) { $old.engine.modelId } elseif ($old) { 'none' } else { Choose-Model }
}
if ($Model -ne 'none') {
    if ($Model -notmatch '^[A-Za-z0-9][A-Za-z0-9._/-]{0,140}(:[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$') {
        throw 'Enter a valid Ollama model identifier.'
    }
    if ($Model -notlike '*:*') { $Model += ':latest' }
    $models = (Invoke-RestMethod "$url/api/tags" -TimeoutSec 5).models
    if ($Model -notin @($models.name)) {
        Invoke-Checked $script:Docker @('--context','desktop-linux','exec','-e','OLLAMA_HOST=127.0.0.1:11434','lokalai-ollama','ollama','pull',$Model)
        $models = (Invoke-RestMethod "$url/api/tags" -TimeoutSec 5).models
        if ($Model -notin @($models.name)) { throw 'The downloaded model is not listed by Ollama.' }
    }
} else { $Model = '' }

Write-Host 'Step 2/3: Application runtime and supporting tools'
New-Item -ItemType Directory -Path $root -Force | Out-Null
$stage = Join-Path $root ('setup-' + [guid]::NewGuid().ToString('N'))
$downloads = Join-Path $stage 'downloads'
New-Item -ItemType Directory -Path $downloads -Force | Out-Null
try {
    foreach ($item in @('core','config','main','renderer','telegram','launcher','package.json','package-lock.json','STABILITY_0.3.0_RU.md','tests')) {
        Copy-Item (Join-Path $source $item) -Destination $stage -Recurse
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $stage 'installer') | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'Runtime.ps1') (Join-Path $stage 'installer')
    $cache = Join-Path $root 'cache'
    Install-Node $stage $downloads -Cache $cache
    Remove-SetupDirectory $downloads
    Install-AppDependencies $stage -Cache $cache

    Write-Host 'Step 3/3: Install LokalAI and create a shortcut'
    $config = if ($old) { $old } else { Get-Content (Join-Path $stage 'config\config.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
    $config.app.version = (Get-Content (Join-Path $stage 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($old -and (Test-Path (Join-Path $app 'runtime\tessdata'))) {
        Copy-Item (Join-Path $app 'runtime\tessdata') (Join-Path $stage 'runtime') -Recurse
    }
    $config.engine | Add-Member -Force -NotePropertyName backend -NotePropertyValue 'ollama'
    $config.engine | Add-Member -Force -NotePropertyName container -NotePropertyValue 'lokalai-ollama'
    $config.engine | Add-Member -Force -NotePropertyName dockerExecutable -NotePropertyValue $script:Docker
    $config.engine | Add-Member -Force -NotePropertyName dockerContext -NotePropertyValue 'desktop-linux'
    $config.engine.host = '127.0.0.1'
    $config.engine.port = $port
    $config.engine.apiKey = ''
    $config.engine.modelId = $Model
    if (!$old) {
        $config.engine.contextSize = 8192
        $config.limits.defaultTokenBudget = 6000
        $config.safety.allowedReadPaths = @()
        $config.safety.allowedWritePaths = @()
    }
    [IO.File]::WriteAllText((Join-Path $stage 'config\config.json'), ($config | ConvertTo-Json -Depth 32), (New-Object Text.UTF8Encoding($false)))
    $backup = $null
    if ($old) {
        Assert-LokalAIClosed $app
        $backup = Join-Path $root ('backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N'))
        Move-Item $app $backup
    }
    try {
        if ($backup -and (Test-Path (Join-Path $backup 'data'))) {
            Copy-Item (Join-Path $backup 'data') -Destination $stage -Recurse
        }
        Move-Item $stage $app
    } catch {
        if ($backup -and !(Test-Path $app)) { Move-Item $backup $app }
        throw
    }

    if (!$SkipDocumentDependencies -and ($LibreOffice -or $Tesseract -or $PythonPdf)) {
        try {
            & (Join-Path $app 'launcher\Install-Documents.ps1') -LibreOffice:$LibreOffice -Tesseract:$Tesseract -PythonPdf:$PythonPdf
        } catch {
            Write-Warning ('Optional components are incomplete. LokalAI is installed. ' + $_.Exception.Message) -WarningAction Continue
        }
    }

    $shell = New-Object -ComObject WScript.Shell
    $desktop = [Environment]::GetFolderPath('DesktopDirectory')
    $shortcut = $shell.CreateShortcut((Join-Path $desktop 'LokalAI.lnk'))
    $shortcut.TargetPath = Join-Path $app 'launcher\LokalAI.bat'
    $shortcut.WorkingDirectory = $app
    $shortcut.IconLocation = (Join-Path $app 'node_modules\electron\dist\electron.exe') + ',0'
    $shortcut.Save()
    Write-Host "LokalAI installed at $app"
    if ($backup) { Write-Host "Previous application and data backup: $backup" }
    if (!$Model) { Write-Host 'No model selected. Pull one in Docker and select it in LokalAI Settings.' }
    if (!$NoLaunch) { Start-Process -FilePath $shortcut.TargetPath -WorkingDirectory $app }
} finally {
    Remove-SetupDirectory $stage
}
