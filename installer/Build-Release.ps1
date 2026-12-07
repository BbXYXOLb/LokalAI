[CmdletBinding()]
param([string]$OutputDirectory = 'release')
$ErrorActionPreference = 'Stop'
$source = Split-Path $PSScriptRoot -Parent
$output = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $output | Out-Null
$stage = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-release-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    foreach ($entry in @('core','config','main','renderer','telegram','launcher','package.json','package-lock.json','README.md',
        'INSTALL_WINDOWS_RU.md','DOCUMENTS_RU.md','REMOTE_CONTROL_RU.md','MODEL_NETWORK_RU.md','WORKSPACE_RU.md','GENERATION_RU.md','WORKSPACE_PERMISSIONS_RU.md','ORCHESTRATION_RU.md','STABILITY_0.3.0_RU.md','CHANGELOG.md','RELEASE_REPORT.md','UPDATE_AND_RECOVERY_RU.md','ANDROID_DEVELOPMENT_RU.md','SETTINGS_VOICE_RU.md')) {
        Copy-Item (Join-Path $source $entry) -Destination $stage -Recurse
    }
    $smoke = Join-Path $stage 'tests'
    New-Item -ItemType Directory -Path $smoke | Out-Null
    Copy-Item (Join-Path $source 'tests/orchestrator-live.cjs') $smoke
    $setup = Join-Path $stage 'installer'
    New-Item -ItemType Directory -Path $setup | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'Install.ps1'), (Join-Path $PSScriptRoot 'Setup.cmd'), (Join-Path $PSScriptRoot 'Runtime.ps1'), (Join-Path $PSScriptRoot 'Setup-Privileges.ps1'), (Join-Path $PSScriptRoot 'Docker-Setup.ps1'), (Join-Path $PSScriptRoot 'update-worker.js') $setup
    $nsis = Get-Command makensis -ErrorAction SilentlyContinue
    if ($nsis) { $compiler = $nsis.Source }
    else { $compiler = Join-Path ${env:ProgramFiles(x86)} 'NSIS\makensis.exe' }
    if (!(Test-Path $compiler)) { throw 'Install NSIS before building the installer.' }
    $exe = Join-Path $output 'LokalAI-Setup-win-x64.exe'
    $flag = if ($env:OS -eq 'Windows_NT') { '/D' } else { '-D' }
    $version = (Get-Content (Join-Path $source 'package.json') -Raw | ConvertFrom-Json).version
    if ($version -notmatch '^\d+\.\d+\.\d+(?:-(rc|nightly)\.\d+)?$') { throw 'Unsupported app version' }
    $fileVersion = ($version -replace '-.*$', '') + '.0'
    $payloadGlob = Join-Path $stage '*'
    & $compiler "${flag}OUTPUT=$exe" "${flag}PAYLOAD_GLOB=$payloadGlob" "${flag}APP_VERSION=$version" "${flag}FILE_VERSION=$fileVersion" (Join-Path $PSScriptRoot 'Setup.nsi')
    if ($LASTEXITCODE -ne 0 -or !(Test-Path $exe)) { throw 'NSIS build failed' }
    $zip = Join-Path $output 'LokalAI-Setup-win-x64.zip'
    Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -Force
    $checksums = foreach ($file in @($exe, $zip)) {
        '{0}  {1}' -f (Get-FileHash $file -Algorithm SHA256).Hash.ToLowerInvariant(), (Split-Path -Leaf $file)
    }
    $checksums | Set-Content (Join-Path $output 'SHA256SUMS.txt') -Encoding Ascii
} finally {
    Remove-Item $stage -Recurse -Force
}
