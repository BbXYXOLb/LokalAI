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
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = (Get-Process -Id $PID).Path
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.Arguments = '-NoLogo -NoProfile -NonInteractive -File "' + (Join-Path $fixture 'Install.ps1') + '"'
    $child = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit(20000)) {
            $child.Kill()
            throw 'Elevation test subprocess timed out.'
        }
        $outText = $stdout.GetAwaiter().GetResult()
        $errText = $stderr.GetAwaiter().GetResult()
        if ($child.ExitCode -ne 5 -or $outText.Trim() -ne 'graphic message requested') {
            throw "Elevated setup returned $($child.ExitCode). Output: $outText Error: $errText"
        }
    } finally { $child.Dispose() }
    Write-Output 'INSTALLER PRIVILEGE GUARD PASS'
} finally {
    $env:OS = $oldOS
    $env:PROCESSOR_ARCHITECTURE = $oldArchitecture
    Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
