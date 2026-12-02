$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
. (Join-Path $root 'installer/Runtime.ps1')
. (Join-Path $root 'installer/Docker-Setup.ps1')

function Assert-Equal($Actual, $Expected, [string]$Label) {
    if ($Actual -ne $Expected) { throw "${Label}: expected <$Expected>, got <$Actual>" }
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-docker-' + [guid]::NewGuid().ToString('N'))
$oldProgramFiles = $env:ProgramFiles
$oldSystemRoot = $env:SystemRoot
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $marker = Join-Path $fixture 'setup-resume.json'
    Save-SetupProgress $marker @{ Model = 'none'; Tesseract = $true }
    Save-SetupProgress $marker @{ Model = 'none'; Tesseract = $true; RestartBoot = 'boot-test' }
    $saved = Read-SetupProgress $marker
    Assert-Equal $saved.RestartBoot 'boot-test' 'boot marker persisted'
    Assert-Equal $saved.Tesseract $true 'user choices persisted'
    Assert-Equal $saved.Model 'none' 'model choice persisted'

    $script:checks = 0
    $script:readyOn = 4
    $script:choices = 0
    $script:retry = $true
    function Set-DockerExecutable {}
    function Test-Docker { $script:checks++; return $script:checks -ge $script:readyOn }
    function Show-DockerSetupChoice { $script:choices++; return $script:retry }
    Assert-Equal (Wait-DockerEngine -Attempts 2 -DelaySeconds 0) $true 'retry returns only after successful probe'
    Assert-Equal $script:choices 1 'operator retry'
    $script:readyOn = 100
    $script:retry = $false
    Assert-Equal (Wait-DockerEngine -Attempts 1 -DelaySeconds 0) $false 'continue later'

    $env:ProgramFiles = $fixture
    $env:SystemRoot = $fixture
    New-Item -ItemType Directory -Path (Join-Path $fixture 'System32') | Out-Null
    New-Item -ItemType File -Path (Join-Path $fixture 'System32/wsl.exe') | Out-Null
    $script:installs = 0
    $script:launches = 0
    $script:waitResult = $true
    $script:installResult = 'Installed'
    function Get-SetupBootId { return 'boot-test' }
    function Test-SetupWsl { return $true }
    function Get-Process { return $null }
    function Start-Process { $script:launches++ }
    function Wait-DockerEngine { return $script:waitResult }
    function Install-Package {
        $script:installs++
        if ($script:installResult -eq 'RestartRequired') { return 'RestartRequired' }
        $desktop = Join-Path $fixture 'Docker/Docker/Docker Desktop.exe'
        New-Item -ItemType Directory -Force -Path (Split-Path $desktop) | Out-Null
        New-Item -ItemType File -Path $desktop | Out-Null
    }
    Assert-Equal (Start-Docker 'boot-test') 'RestartRequired' 'same boot does not run prerequisites'
    Assert-Equal $script:installs 0 'no reinstall during required reboot'
    $script:installResult = 'RestartRequired'
    Assert-Equal (Start-Docker 'older-boot') 'RestartRequired' 'Docker installation can request reboot'
    $script:installResult = 'Installed'
    $script:waitResult = $false
    Assert-Equal (Start-Docker 'older-boot') 'Deferred' 'installed Docker awaiting initial setup'
    $script:waitResult = $true
    Assert-Equal (Start-Docker) 'Ready' 'resume existing Docker'
    Assert-Equal $script:installs 2 'no repeated installer after defer'
    Assert-Equal $script:launches 2 'Desktop launched without assuming readiness'
} finally {
    $env:ProgramFiles = $oldProgramFiles
    $env:SystemRoot = $oldSystemRoot
    Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
