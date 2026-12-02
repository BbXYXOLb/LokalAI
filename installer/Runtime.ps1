function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Command failed ($LASTEXITCODE): $Executable" }
}

function Get-VerifiedDownload([string]$Url, [string]$File, [string]$Sha256) {
    if ((Test-Path -LiteralPath $File -PathType Leaf) -and (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -eq $Sha256) {
        Write-Host ('Using verified download: ' + [IO.Path]::GetFileName($File))
        return
    }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $File) | Out-Null
    $partial = $File + '.' + [guid]::NewGuid().ToString('N') + '.partial'
    try {
        Invoke-WebRequest -UseBasicParsing $Url -OutFile $partial -TimeoutSec 180
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $Sha256) {
            throw ('SHA-256 verification failed: ' + [IO.Path]::GetFileName($File))
        }
        Move-Item -LiteralPath $partial -Destination $File -Force
    } finally {
        Remove-SetupDirectory $partial
    }
}

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user;$env:Path"
}

function Install-Package([string]$Id, [switch]$DetectRestart) {
    $ErrorActionPreference = 'Continue'
    & winget list --id $Id --exact --source winget --accept-source-agreements *> $null
    if ($LASTEXITCODE -eq 0) { Refresh-Path; return }
    Write-Host "Installing $Id via winget..."
    & winget install --id $Id --exact --source winget --accept-source-agreements --accept-package-agreements --disable-interactivity *> $null
    if ($DetectRestart -and $LASTEXITCODE -in @(1641, 3010, -1978334967, -1978334966, -1978334965)) {
        return 'RestartRequired'
    }
    if ($LASTEXITCODE -ne 0) {
        throw "$Id : winget exit code $LASTEXITCODE (use winget --logs for installer details)"
    }
    Refresh-Path
}

function Install-Node([string]$Stage, [string]$Downloads, [string]$Cache = $Downloads) {
    $version = '24.22.3'
    $name = "node-v$version-win-x64.zip"
    $archive = Join-Path $Cache $name
    Get-VerifiedDownload "https://nodejs.org/dist/v$version/$name" $archive 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
    Expand-Archive -LiteralPath $archive -DestinationPath $Downloads
    $runtime = Join-Path $Stage 'runtime'
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    Move-Item (Join-Path $Downloads "node-v$version-win-x64") (Join-Path $runtime 'node')
}

function Install-AppDependencies([string]$Stage, [switch]$SkipBrowser, [string]$Cache) {
    $bin = Join-Path $Stage 'runtime\node'
    $node = Join-Path $bin 'node.exe'
    $npm = Join-Path $bin 'node_modules\npm\bin\npm-cli.js'
    if (!(Test-Path -LiteralPath $node -PathType Leaf) -or !(Test-Path -LiteralPath $npm -PathType Leaf)) {
        throw 'Bundled Node.js or npm is missing.'
    }

    $previousPath = $env:Path
    $previousNpmCache = $env:npm_config_cache
    if ($Cache) { $env:npm_config_cache = Join-Path $Cache 'npm' }
    $previousBrowsers = $env:PLAYWRIGHT_BROWSERS_PATH
    $env:Path = "$bin;$previousPath"
    try {
        Push-Location $Stage
        try {
            Invoke-Checked $node @($npm, 'ci', '--no-audit', '--no-fund', '--prefer-offline')
            if (!$SkipBrowser) {
                Invoke-Checked $node @('node_modules/electron/install.js')
                $env:PLAYWRIGHT_BROWSERS_PATH = if ($Cache) { Join-Path $Cache 'playwright' } else { '0' }
                Invoke-Checked $node @('node_modules/playwright/cli.js', 'install', 'chromium')
            }
        } finally { Pop-Location }
    } finally {
        $env:Path = $previousPath
        $env:npm_config_cache = $previousNpmCache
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

function Install-OptionalComponent([string]$Name, [scriptblock]$Install) {
    for (;;) {
        try {
            & $Install
            return
        } catch {
            Write-Warning "$Name was not fully installed. $($_.Exception.Message)" -WarningAction Continue
            try { $choice = Read-Host '[R]etry or [S]kip (default)' } catch { $choice = 's' }
            if ($choice -ne 'r') { return }
        }
    }
}
