$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-privileges-' + [guid]::NewGuid().ToString('N'))
$oldOS = $env:OS
$oldArchitecture = $env:PROCESSOR_ARCHITECTURE
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    Copy-Item (Join-Path $root 'installer/Install.ps1') $fixture
    @'
function Test-LokalAISetupElevated { return $true }
function Show-LokalAISetupNormalUserMessage { Write-Output 'graphic message requested' }
'@ | Set-Content (Join-Path $fixture 'Setup-Privileges.ps1') -Encoding UTF8
    # Deliberately omit Runtime.ps1. The installer must stop before loading it.
    $env:OS = 'Windows_NT'
    $env:PROCESSOR_ARCHITECTURE = 'AMD64'
    $hostPath = (Get-Process -Id $PID).Path
    $result = & $hostPath -NoProfile -File (Join-Path $fixture 'Install.ps1')
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 5 -or (@($result) -join "`n").Trim() -ne 'graphic message requested') {
        throw "Elevated setup returned $exitCode. Output: $($result -join '; ')"
    }
} finally {
    $env:OS = $oldOS
    $env:PROCESSOR_ARCHITECTURE = $oldArchitecture
    Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
