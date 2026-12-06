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
$oldLocalAppData = $env:LOCALAPPDATA
$oldPath = $env:Path
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $marker = Join-Path $fixture 'setup-resume.json'
    Save-SetupProgress $marker @{ Model = 'none'; Tesseract = $true }
    Save-SetupProgress $marker @{ Model = 'none'; Tesseract = $true; RestartBoot = 'boot-test' }
    $saved = Read-SetupProgress $marker
    Assert-Equal $saved.RestartBoot 'boot-test' 'boot marker persisted'
    Assert-Equal $saved.Tesseract $true 'user choices persisted'
    Assert-Equal $saved.Model 'none' 'model choice persisted'

    # Use a Cyrillic per-user installation with no Docker entry in PATH.
    $name = -join (0x0416, 0x0435, 0x043D, 0x044F | ForEach-Object { [char]$_ })
    $env:LOCALAPPDATA = Join-Path $fixture "$name profile"
    $env:ProgramFiles = Join-Path $fixture 'No system Docker'
    $env:Path = ''
    $userRoot = Join-Path $env:LOCALAPPDATA 'Programs/DockerDesktop'
    function New-DockerFixture([string]$Directory) {
        $bin = Join-Path $Directory 'resources/bin'
        New-Item -ItemType Directory -Force -Path $bin | Out-Null
        New-Item -ItemType File -Path (Join-Path $bin 'docker.exe'), (Join-Path $Directory 'Docker Desktop.exe') | Out-Null
    }
    function Get-DockerRegistryRoots { $script:registeredDockerRoot }
    $script:registeredDockerRoot = $null
    $script:runningDockerPath = $null
    function Get-Process { if ($script:runningDockerPath) { @{ Path = $script:runningDockerPath } } }
    New-DockerFixture $userRoot
    Assert-Equal (Find-Docker) (Join-Path $userRoot 'resources/bin/docker.exe') 'user installation CLI'
    Assert-Equal (Find-DockerDesktop) (Join-Path $userRoot 'Docker Desktop.exe') 'user installation desktop'
    Set-DockerExecutable
    Set-DockerExecutable
    $child = [Diagnostics.ProcessStartInfo]::new()
    Assert-Equal $child.EnvironmentVariables['Path'] (Join-Path $userRoot 'resources/bin') 'child inherits one Docker PATH entry'

    $script:registeredDockerRoot = Join-Path $fixture "$name registered"
    New-DockerFixture $script:registeredDockerRoot
    Assert-Equal (Find-Docker) (Join-Path $script:registeredDockerRoot 'resources/bin/docker.exe') 'registered custom directory'
    $running = Join-Path $fixture "$name running"
    New-DockerFixture $running
    $script:runningDockerPath = Join-Path $running 'Docker Desktop.exe'
    Assert-Equal (Find-Docker) (Join-Path $running 'resources/bin/docker.exe') 'running installation preferred'
    function Invoke-DockerSetupProbe { return @{ Ok = $false; Error = 'Docker CLI, код 1. Access is denied on the named pipe.' } }
    Assert-Equal (Test-Docker) $false 'unsuccessful CLI status'
    Assert-Equal $script:DockerDiagnostic 'Docker CLI, код 1. Access is denied on the named pipe.' 'preserve CLI diagnostics'
    function Invoke-DockerSetupProbe { return @{ Ok = $true; Output = 'linux' } }
    function Install-Package { throw 'A running Docker installation must not be reinstalled' }
    Assert-Equal (Start-Docker) 'Ready' 'running user installation reused'

    $env:LOCALAPPDATA = $oldLocalAppData
    $env:Path = $oldPath
    $script:registeredDockerRoot = $null
    $script:runningDockerPath = $null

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
    $env:LOCALAPPDATA = $oldLocalAppData
    $env:Path = $oldPath
    Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
