$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$source = Split-Path $PSScriptRoot -Parent
. (Join-Path $source 'installer\Runtime.ps1')
$previousPath = $env:Path
$previousCache = $env:npm_config_cache
$previousElectronSkip = $env:ELECTRON_SKIP_BINARY_DOWNLOAD
$temp = Join-Path ([IO.Path]::GetTempPath()) ('lokalai-setup-check-' + [guid]::NewGuid().ToString('N'))
$stage = Join-Path $temp ('Project ' + [char]0x0416)
$downloads = Join-Path $temp 'download'
try {
    New-Item -ItemType Directory -Path $stage, $downloads | Out-Null
    $cleanPath = "$env:SystemRoot\System32;$env:SystemRoot"
    $env:Path = $cleanPath
    $env:npm_config_cache = Join-Path $temp 'npm-cache'
    # This smoke test exercises npm and the locked native addons. A Node shim
    # will stand in for Electron when checking the final batch entry point.
    $env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
    if (Get-Command node.exe -ErrorAction SilentlyContinue) { throw 'Test PATH must not contain a system Node.js.' }
    Copy-Item (Join-Path $source 'package-lock.json') $stage
    $manifestPath = Join-Path $stage 'package.json'
    $manifest = Get-Content (Join-Path $source 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $manifest.scripts | Add-Member -NotePropertyName postinstall -NotePropertyValue 'node verify-native.cjs'
    $manifest.main = 'verify-native.cjs'
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
    $verify = @'
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const runtime = path.join(__dirname, 'runtime', 'node', 'node.exe');
assert.equal(path.relative(runtime, execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).trim()), '');
if (process.env.npm_lifecycle_event) {
  assert.equal(process.env.npm_lifecycle_event, 'postinstall');
  assert.equal(path.relative(runtime, process.execPath), '');
}
const input = Buffer.from([1, 2]);
const mask = Buffer.from([3, 5, 0, 0]);
const output = Buffer.alloc(input.length);
require('bufferutil').mask(input, mask, output, 0, input.length);
assert.deepEqual([...output], [2, 7]);
assert.equal(require('utf-8-validate')(Buffer.from('\u0416')), true);
assert.equal(require('utf-8-validate')(Buffer.from([255])), false);
const { Dpapi, isPlatformSupported } = require('@primno/dpapi');
assert.equal(isPlatformSupported, true);
const encoded = Dpapi.protectData(input, null, 'CurrentUser');
assert.deepEqual([...Dpapi.unprotectData(encoded, null, 'CurrentUser')], [...input]);
process.stdout.write('UTF-8: \u041f\u0440\u043e\u0432\u0435\u0440\u043a\u0430\n');
console.log('NATIVE ADDONS PASS');
'@
    [IO.File]::WriteAllText((Join-Path $stage 'verify-native.cjs'), $verify)
    Install-Node $stage $downloads
    Install-AppDependencies $stage -SkipBrowser
    if ($env:Path -ne $cleanPath -or (Get-Command node.exe -ErrorAction SilentlyContinue)) {
        throw 'Dependency phase did not restore the system-free PATH.'
    }
    $launcher = Join-Path $stage 'launcher'
    New-Item -ItemType Directory -Path $launcher | Out-Null
    Copy-Item (Join-Path $source 'launcher\LokalAI.bat') $launcher
    $dist = Join-Path $stage 'node_modules\electron\dist'
    New-Item -ItemType Directory -Path $dist -Force | Out-Null
    Copy-Item (Join-Path $stage 'runtime\node\node.exe') (Join-Path $dist 'electron.exe')
    $launch = Join-Path $launcher 'LokalAI.bat'
    Push-Location $stage
    try { $output = & $launch | Out-String }
    finally { Pop-Location }
    $expected = -join (0x041f, 0x0440, 0x043e, 0x0432, 0x0435, 0x0440, 0x043a, 0x0430 | ForEach-Object { [char]$_ })
    if ($LASTEXITCODE -ne 0 -or !$output.Contains('NATIVE ADDONS PASS') -or !$output.Contains("UTF-8: $expected")) {
        throw "Launcher or UTF-8 test failed: $output"
    }

    $locked = Join-Path $temp 'locked'
    New-Item -ItemType Directory -Path $locked | Out-Null
    $handle = [IO.File]::Open((Join-Path $locked 'held'), 'CreateNew', 'ReadWrite', 'None')
    try {
        try {
            try { throw 'original failure' }
            finally { Remove-SetupDirectory $locked }
        } catch {
            if ($_.Exception.Message -ne 'original failure') { throw }
        }
    } finally { $handle.Dispose() }
    Remove-SetupDirectory $locked
    if (Test-Path -LiteralPath $locked) { throw 'Temporary directory was not removed after unlocking.' }
    Write-Output 'BUNDLED NODE INSTALL AND LAUNCH PASS'
} finally {
    $env:Path = $previousPath
    $env:npm_config_cache = $previousCache
    $env:ELECTRON_SKIP_BINARY_DOWNLOAD = $previousElectronSkip
    Remove-SetupDirectory $temp
}
