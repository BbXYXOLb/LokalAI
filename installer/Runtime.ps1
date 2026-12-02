function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $Executable" }
}

function Install-Node([string]$Stage, [string]$Downloads) {
    $version = '24.22.3'
    $name = "node-v$version-win-x64.zip"
    $url = "https://nodejs.org/dist/v$version"
    $archive = Join-Path $Downloads $name
    Invoke-WebRequest -UseBasicParsing "$url/$name" -OutFile $archive
    $sums = (Invoke-WebRequest -UseBasicParsing "$url/SHASUMS256.txt").Content
    $pattern = "(?m)^([a-f0-9]{64})\s+" + [regex]::Escape($name) + "\s*$"
    $match = [regex]::Match([string]$sums, $pattern)
    if (!$match.Success -or (Get-FileHash $archive -Algorithm SHA256).Hash -ne $match.Groups[1].Value) {
        throw 'Node.js SHA-256 verification failed.'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $Downloads
    $runtime = Join-Path $Stage 'runtime'
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    Move-Item (Join-Path $Downloads "node-v$version-win-x64") (Join-Path $runtime 'node')
}

function Install-AppDependencies([string]$Stage, [switch]$SkipBrowser) {
    $bin = Join-Path $Stage 'runtime\node'
    $node = Join-Path $bin 'node.exe'
    $npm = Join-Path $bin 'node_modules\npm\bin\npm-cli.js'
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $npm -PathType Leaf)) {
        throw 'Bundled Node.js or npm is missing.'
    }

    $previousPath = $env:Path
    $previousBrowsers = $env:PLAYWRIGHT_BROWSERS_PATH
    $env:Path = "$bin;$previousPath"
    try {
        Push-Location $Stage
        try {
            Invoke-Checked $node @($npm, 'ci', '--no-audit', '--no-fund')
            if (!$SkipBrowser) {
                Invoke-Checked $node @('node_modules/electron/install.js')
                $env:PLAYWRIGHT_BROWSERS_PATH = '0'
                Invoke-Checked $node @('node_modules/playwright/cli.js', 'install', 'chromium')
            }
        } finally { Pop-Location }
    } finally {
        $env:Path = $previousPath
        $env:PLAYWRIGHT_BROWSERS_PATH = $previousBrowsers
    }
}

function Remove-SetupDirectory([string]$Directory) {
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
        try {
            if (Test-Path -LiteralPath $Directory) {
                Remove-Item -LiteralPath $Directory -Recurse -Force -ErrorAction Stop
            }
            return
        } catch {
            if ($attempt -lt 4) {
                Start-Sleep -Milliseconds (250 * ($attempt + 1))
            } else {
                Write-Warning "Could not remove temporary directory '$Directory': $($_.Exception.Message)" -WarningAction Continue
            }
        }
    }
}
