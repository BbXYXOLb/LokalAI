[CmdletBinding(SupportsShouldProcess)]
param([switch]$Apply)

$ErrorActionPreference = 'Stop'
$repository = 'BbXYXOLb/LokalAI'
$gh = Get-Command gh -CommandType Application | Select-Object -First 1
$app = Split-Path $PSScriptRoot -Parent
$localVersion = [version](Get-Content (Join-Path $app 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$metadata = & $gh.Source api --hostname github.com "repos/$repository/releases/latest"
if ($LASTEXITCODE -ne 0) { throw 'GitHub release metadata is unavailable. For a private repository authenticate gh with read access.' }
$release = $metadata | ConvertFrom-Json
if ($release.draft -or $release.prerelease -or $release.tag_name -notmatch '^v(\d+\.\d+\.\d+)$') {
    throw 'The latest release is not a stable version.'
}
$releaseVersion = [version]$Matches[1]
if ($releaseVersion -le $localVersion) {
    Write-Output "LokalAI $localVersion is current."
    return
}
$name = 'LokalAI-Setup-win-x64.exe'
$asset = @($release.assets | Where-Object name -eq $name)
if ($asset.Count -ne 1 -or $asset[0].digest -notmatch '^sha256:([a-fA-F0-9]{64})$') {
    throw 'The GitHub API did not provide a unique installer and SHA-256 digest.'
}
$expected = $Matches[1]
Write-Output "LokalAI $releaseVersion is available. Release: $($release.html_url)"
if (!$Apply -or !$PSCmdlet.ShouldProcess("LokalAI $releaseVersion", 'Download, verify and start installer')) { return }
if ($env:OS -ne 'Windows_NT') { throw 'Applying the update requires Windows.' }
$installed = Join-Path $env:LOCALAPPDATA 'LokalAI\app'
if ((Get-Item -LiteralPath $app).FullName -ne $installed) { throw 'Apply updates from the managed LokalAI installation.' }
if (Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
    $_.ExecutablePath -eq (Join-Path $app 'node_modules\electron\dist\electron.exe')
}) { throw 'Exit LokalAI from the tray before applying the update.' }
$download = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-update-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $download | Out-Null
try {
    & $gh.Source release download $release.tag_name --repo "github.com/$repository" --pattern $name --dir $download
    if ($LASTEXITCODE -ne 0) { throw 'GitHub installer download failed.' }
    $file = Join-Path $download $name
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) {
        throw 'Installer SHA-256 does not match the GitHub asset digest.'
    }
    $process = Start-Process -FilePath $file -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Installer failed ($($process.ExitCode))." }
} finally {
    Remove-Item -LiteralPath $download -Recurse -Force
}
