$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer/Runtime.ps1')

$name = -join (0x0416, 0x0435, 0x043d, 0x044f | ForEach-Object { [char]$_ })
$fixture = Join-Path ([IO.Path]::GetTempPath()) ("LokalAI setup $name " + [guid]::NewGuid().ToString('N'))
$before = $env:LOCALAPPDATA
$beforePrograms = $env:ProgramFiles
try {
    $env:LOCALAPPDATA = $fixture
    $env:ProgramFiles = Join-Path $fixture 'Programs'
    $packageDir = Join-Path $fixture 'App Installer'
    $aliasDir = Join-Path $fixture 'Microsoft/WindowsApps'
    New-Item -ItemType Directory -Force -Path $packageDir, $aliasDir | Out-Null
    $direct = Join-Path $packageDir 'winget.exe'
    $alias = Join-Path $aliasDir 'winget.exe'
    New-Item -ItemType File -Path $direct, $alias | Out-Null
    function Get-AppInstaller { @{ InstallLocation = $packageDir } }
    function Get-Command { $null }
    function Test-WinGet([string]$Executable) { $Executable -eq $direct }
    if ((Find-WinGet) -ne $direct) { throw 'Discovery did not select the working App Installer outside PATH' }
    function Test-WinGet { $false }
    function Read-Host { '' }
    if (Resolve-WinGet) { throw 'Broken WinGet must not be used' }
    function Install-VendorPackage([string]$Id, [switch]$DetectRestart) {
        if ($Id -ne 'Docker.DockerDesktop' -or !$DetectRestart) { throw 'Unexpected direct installer' }
        return 'RestartRequired'
    }
    if ((Install-Package 'Docker.DockerDesktop' -DetectRestart) -ne 'RestartRequired') {
        throw 'Missing WinGet did not use the direct installer'
    }
    $docker = Join-Path $env:ProgramFiles 'Docker/Docker/Docker Desktop.exe'
    New-Item -ItemType Directory -Force -Path (Split-Path $docker -Parent) | Out-Null
    New-Item -ItemType File -Path $docker | Out-Null
    function Resolve-WinGet { throw 'Installed Docker should not require WinGet' }
    Install-Package 'Docker.DockerDesktop'
    Write-Output 'INSTALLER WINGET PASS (clean fixture and Cyrillic profile path)'
} finally {
    $env:LOCALAPPDATA = $before
    $env:ProgramFiles = $beforePrograms
    Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
