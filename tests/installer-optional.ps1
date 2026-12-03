$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\Runtime.ps1')
$choices = [Collections.Generic.Queue[string]]::new()
function Read-Host { $choices.Dequeue() }

foreach ($message in @('MSI 1602', 'UAC cancelled (1223)', 'Offline')) {
    $choices.Enqueue('s')
    Install-OptionalComponent 'Optional fixture' { throw $message }
}
$choices.Enqueue('r')
$script:attempts = 0
Install-OptionalComponent 'Retry fixture' {
    $script:attempts++
    if ($script:attempts -eq 1) { throw 'MSI 1602' }
}
if ($script:attempts -ne 2 -or $choices.Count -ne 0) { throw 'Retry/skip choices were not respected' }

$root = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-cache-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$cached = Join-Path $root 'runtime.zip'
$script:fetches = 0
function Invoke-WebRequest {
    param([string]$Uri, [string]$OutFile, [switch]$UseBasicParsing, [int]$TimeoutSec)
    $script:fetches++
    throw 'Offline fixture'
}
try {
    [IO.File]::WriteAllText($cached, 'verified')
    $hash = (Get-FileHash -LiteralPath $cached -Algorithm SHA256).Hash
    Get-VerifiedDownload 'https://example.invalid/runtime.zip' $cached $hash
    if ($script:fetches -ne 0) { throw 'Verified download was fetched again' }
    [IO.File]::WriteAllText($cached, 'corrupted')
    try {
        Get-VerifiedDownload 'https://example.invalid/runtime.zip' $cached $hash
        throw 'Corrupt artifact must not be used offline'
    } catch {
        if ($_.Exception.Message -ne 'Offline fixture') { throw }
    }
    if ($script:fetches -ne 1 -or (Get-ChildItem -LiteralPath $root -Filter '*.partial')) {
        throw 'Unexpected offline cache state'
    }
} finally { Remove-SetupDirectory $root }
Write-Output 'OPTIONAL COMPONENT AND OFFLINE CACHE PASS'
