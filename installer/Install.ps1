[CmdletBinding()]
param(
    [string]$Model,
    [switch]$SkipDocumentDependencies,
    [switch]$LibreOffice,
    [switch]$Tesseract,
    [switch]$PythonPdf,
    [switch]$NoLaunch,
    [switch]$SkipDocker,
    [switch]$WithDocker,
    [switch]$MigrationPrepare
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'LokalAI Setup requires x64 Windows.' }
. (Join-Path $PSScriptRoot 'Setup-Privileges.ps1')
if (Test-LokalAISetupElevated) {
    Show-LokalAISetupNormalUserMessage
    exit 5
}
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

. (Join-Path $PSScriptRoot 'Runtime.ps1')

. (Join-Path $PSScriptRoot 'Docker-Setup.ps1')

function Start-Ollama([int]$Port) {
    $container = 'lokalai-ollama'
    $volume = 'lokalai-ollama-models'
    $image = 'ollama/ollama:0.13.5@sha256:2c9595c555fd70a28363489ac03bd5bf9e7c5bdf2890373c3a830ffd7252ce6d'
    $binding = "127.0.0.1:${Port}:11434"
    $ErrorActionPreference = 'Continue'
    $listing = Invoke-DockerSetupProbe 'container ls --all --filter "name=^/lokalai-ollama$" --format "{{.Names}}"'
    if (!$listing.Ok) {
        $script:DockerDiagnostic = $listing.Error
        $errorDetails = [InvalidOperationException]::new($listing.Error)
        $errorDetails.Data['DockerListingUnavailable'] = $true
        throw $errorDetails
    }
    $ErrorActionPreference = 'Stop'
    if ($listing.Output -eq $container) {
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

$source = Split-Path $PSScriptRoot -Parent
$root = Join-Path $env:LOCALAPPDATA 'LokalAI'
function Initialize-SetupStage([string]$Stage, [string]$InstalledNode) {
    $downloads = Join-Path $Stage 'downloads'
    New-Item -ItemType Directory -Path $downloads -Force | Out-Null
    foreach ($item in @('core','config','main','renderer','telegram','launcher','package.json','package-lock.json','STABILITY_0.3.0_RU.md','tests')) {
        Copy-Item (Join-Path $source $item) -Destination $Stage -Recurse
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $Stage 'installer') | Out-Null
    foreach ($helper in @('Runtime.ps1', 'update-worker.js')) {
        Copy-Item (Join-Path $PSScriptRoot $helper) (Join-Path $Stage 'installer')
    }
    $cache = Join-Path $root 'cache'
    Install-Node $Stage $downloads -Cache $cache -ExistingRuntime $InstalledNode
    Remove-SetupDirectory $downloads
    Install-AppDependencies $Stage -Cache $cache

}
if ($MigrationPrepare) {
    $migrationId = $env:LOKALAI_MIGRATION_ID
    if ($migrationId -notmatch '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') { throw 'Invalid migration ID.' }
    $transaction = Join-Path $root ('git-migrations\' + $migrationId)
    if (!(Test-Path -LiteralPath $transaction -PathType Container)) { throw 'Migration session is missing.' }
    foreach ($directory in @($root, (Split-Path -Parent $transaction), $transaction)) {
        if ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'Linked migration directory is not allowed.'
        }
    }
    $prepared = Join-Path $transaction 'prepared'
    if (Test-Path -LiteralPath $prepared) { throw 'Migration package was already prepared.' }
    New-Item -ItemType Directory -Path $prepared | Out-Null
    try { Initialize-SetupStage $prepared }
    catch { Remove-SetupDirectory $prepared; throw }
    exit 0
}
$app = Join-Path $root 'app'
$previousConfig = Join-Path $app 'config\config.json'
$old = if (Test-Path $previousConfig) { Get-Content $previousConfig -Raw -Encoding UTF8 | ConvertFrom-Json }
$previousOllama = if ($old.engine.localGguf) { $old.engine.previousGgufEngine } else { $old.engine }
if (Test-Path -LiteralPath $app) {
    $manifestPath = Join-Path $app 'package.json'
    $installed = if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    if (!$old -or $old.app.name -ne 'LokalAI' -or $installed.name -ne 'lokalai') {
        throw 'В папке назначения не обнаружена управляемая установка LokalAI.'
    }
}
function Assert-LokalAIClosed([string]$AppPath) {
    if (Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
        $_.ExecutablePath -eq (Join-Path $AppPath 'node_modules\electron\dist\electron.exe')
    }) { throw 'Exit LokalAI from its tray menu before updating.' }
}
Assert-LokalAIClosed $app

$resumeFile = Join-Path $root 'setup-resume.json'
$resume = Read-SetupProgress $resumeFile
$hasModel = $PSBoundParameters.ContainsKey('Model')
if (!$hasModel -and $resume.Model -is [string] -and $resume.Model) {
    $Model = $resume.Model
    $hasModel = $true
}
if (!$PSBoundParameters.ContainsKey('LibreOffice')) { $LibreOffice = $resume.LibreOffice -eq $true }
if (!$PSBoundParameters.ContainsKey('Tesseract')) { $Tesseract = $resume.Tesseract -eq $true }
if (!$PSBoundParameters.ContainsKey('PythonPdf')) { $PythonPdf = $resume.PythonPdf -eq $true }
if (!$PSBoundParameters.ContainsKey('SkipDocumentDependencies')) { $SkipDocumentDependencies = $resume.SkipDocumentDependencies -eq $true }
if (!$PSBoundParameters.ContainsKey('NoLaunch')) { $NoLaunch = $resume.NoLaunch -eq $true }
if (!$SkipDocker -and !$WithDocker) { $SkipDocker = $resume.SkipDocker -eq $true }
if ($old -and ($previousOllama.backend -ne 'ollama' -or
    ($previousOllama.profile -and $previousOllama.profile.type -ne 'docker-ollama'))) {
    $SkipDocker = $true
    Write-Host 'Сохраняем настроенный движок LokalAI.'
}
$progress = @{
    Model = $Model; LibreOffice = [bool]$LibreOffice; Tesseract = [bool]$Tesseract; PythonPdf = [bool]$PythonPdf
    SkipDocumentDependencies = [bool]$SkipDocumentDependencies; NoLaunch = [bool]$NoLaunch; SkipDocker = [bool]$SkipDocker; RestartBoot = $resume.RestartBoot
}
Save-SetupProgress $resumeFile $progress
Write-Host 'Step 1/3: Docker Desktop and Ollama'
$withoutDocker = [bool]$SkipDocker
$result = 'Ready'
while (!$withoutDocker) {
    try { $result = Start-Docker $progress.RestartBoot }
    catch {
        Write-Warning ('Не удалось подготовить Docker или WSL: ' + $_.Exception.Message)
        try { $choice = Read-Host '[R] Повторить, [S] установить только LokalAI, [Enter] продолжить позже' } catch { $choice = '' }
        if ($choice -eq 'r') { continue }
        if ($choice -eq 's') { $withoutDocker = $true; $result = 'Ready' }
        else { $result = 'Deferred' }
    }
    break
}
if ($result -eq 'RestartRequired') {
    $progress.RestartBoot = Get-SetupBootId
    Save-SetupProgress $resumeFile $progress
    [void](Show-DockerSetupChoice -RestartRequired)
    exit 20
}
if ($result -ne 'Ready') {
    try { $choice = Read-Host '[S] Установить только LokalAI, [Enter] продолжить позже' } catch { $choice = '' }
    if ($choice -ne 's') { exit 20 }
    $withoutDocker = $true
}
$progress.RestartBoot = $null
Save-SetupProgress $resumeFile $progress
$port = if ($old) { [int]$previousOllama.port } else { 11435 }
while (!$withoutDocker) {
    try {
        $url = Start-Ollama $port
        break
    } catch {
        if (Test-Docker) {
            if (!$_.Exception.Data['DockerListingUnavailable']) { throw }
            $script:DockerDiagnostic = $_.Exception.Message
            if (!(Show-DockerSetupChoice)) { exit 20 }
        }
        if (!(Wait-DockerEngine)) { exit 20 }
    }
}
if ($withoutDocker) { $Model = 'none'; $hasModel = $true }
if (!$hasModel) {
    $Model = if ($old -and $previousOllama.modelId) { $previousOllama.modelId } elseif ($old) { 'none' } else { Choose-Model }
}
try {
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
} catch {
    Write-Warning ('The model was not downloaded. LokalAI setup will continue. Add the model later under Settings. ' + $_.Exception.Message)
    $Model = if ($old -and $previousOllama.modelId) { $previousOllama.modelId } else { '' }
}

$progress.Model = if ($Model) { $Model } else { 'none' }
Save-SetupProgress $resumeFile $progress
Write-Host 'Step 2/3: Application runtime and supporting tools'
New-Item -ItemType Directory -Path $root -Force | Out-Null
$stage = Join-Path $root ('setup-' + [guid]::NewGuid().ToString('N'))
try {
    $installedNode = if ($old) { Join-Path $app 'runtime\node' }
    Initialize-SetupStage $stage $installedNode

    Write-Host 'Step 3/3: Install LokalAI and create a shortcut'
    $config = if ($old) { $old } else { Get-Content (Join-Path $stage 'config\config.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
    $config.app.version = (Get-Content (Join-Path $stage 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($old -and (Test-Path (Join-Path $app 'runtime\tessdata'))) {
        Copy-Item (Join-Path $app 'runtime\tessdata') (Join-Path $stage 'runtime') -Recurse
    }
    $ollamaConfig = if ($config.engine.localGguf) { $config.engine.previousGgufEngine } else { $config.engine }
    if (!$withoutDocker) {
        $ollamaConfig | Add-Member -Force -NotePropertyName backend -NotePropertyValue 'ollama'
        $ollamaConfig | Add-Member -Force -NotePropertyName container -NotePropertyValue 'lokalai-ollama'
        $ollamaConfig | Add-Member -Force -NotePropertyName dockerExecutable -NotePropertyValue $script:Docker
        $ollamaConfig | Add-Member -Force -NotePropertyName dockerContext -NotePropertyValue 'desktop-linux'
        $ollamaConfig.host = '127.0.0.1'
        $ollamaConfig.port = $port
        $ollamaConfig.apiKey = ''
        $ollamaConfig.modelId = $Model
    } elseif (!$old) {
        $ollamaConfig | Add-Member -Force -NotePropertyName backend -NotePropertyValue 'ollama'
        $ollamaConfig.host = '127.0.0.1'
        $ollamaConfig.port = 11434
        $ollamaConfig.apiKey = ''
        $ollamaConfig.modelId = ''
        $ollamaConfig.autoStart = $false
    }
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
    Remove-Item -LiteralPath $resumeFile -ErrorAction SilentlyContinue
    Write-Host "LokalAI installed at $app"
    if ($backup) { Write-Host "Previous application and data backup: $backup" }
    if (!$Model) { Write-Host 'No model selected. Pull one in Docker and select it in LokalAI Settings.' }
    if (!$NoLaunch) { Start-Process -FilePath $shortcut.TargetPath -WorkingDirectory $app }
} finally {
    Remove-SetupDirectory $stage
}
