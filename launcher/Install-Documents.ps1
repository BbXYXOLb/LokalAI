[CmdletBinding()]
param([switch]$LibreOffice, [switch]$Tesseract, [switch]$PythonPdf, [switch]$Choose)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$app = Split-Path $PSScriptRoot -Parent
. (Join-Path $app 'installer\Runtime.ps1')

if ($Choose) {
    $LibreOffice = (Read-Host 'Install LibreOffice for Office files? [y/N]') -eq 'y'
    $Tesseract = (Read-Host 'Install Tesseract for OCR? [y/N]') -eq 'y'
    $PythonPdf = (Read-Host 'Install Python and PyMuPDF for PDF? [y/N]') -eq 'y'
}
$statePath = Join-Path $app 'data\document-tools.json'
function Save-DocumentTools([hashtable]$Changes) {
    $current = @{}
    if (Test-Path -LiteralPath $statePath) {
        $saved = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($property in $saved.PSObject.Properties) { $current[$property.Name] = $property.Value }
    }
    foreach ($key in $Changes.Keys) { $current[$key] = $Changes[$key] }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $statePath) | Out-Null
    $temp = $statePath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temp, ($current | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $statePath) { [IO.File]::Replace($temp, $statePath, $null) }
        else { [IO.File]::Move($temp, $statePath) }
    } finally { Remove-SetupDirectory $temp }
}
if ($LibreOffice) {
    Install-OptionalComponent 'LibreOffice' { Install-Package 'TheDocumentFoundation.LibreOffice' }
}
if ($Tesseract) {
    Install-OptionalComponent 'Tesseract OCR' {
        Install-Package 'UB-Mannheim.TesseractOCR'
        $exe = Join-Path $env:ProgramFiles 'Tesseract-OCR\tesseract.exe'
        if (!(Test-Path -LiteralPath $exe)) { $exe = (Get-Command tesseract.exe -ErrorAction Stop).Source }
        $ocr = Join-Path $app 'runtime\tessdata'
        New-Item -ItemType Directory -Path $ocr -Force | Out-Null
        Copy-Item (Join-Path (Split-Path -Parent $exe) 'tessdata\eng.traineddata') $ocr -Force
        Save-DocumentTools @{ tesseract = $exe; tessdataDir = 'runtime/tessdata' }
        Get-VerifiedDownload 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/rus.traineddata' (Join-Path $ocr 'rus.traineddata') 'e16e5e036cce1d9ec2b00063cf8b54472625b9e14d893a169e2b0dedeb4df225'
    }
}
if ($PythonPdf) {
    Install-OptionalComponent 'Python and PyMuPDF' {
        Install-Package 'Python.Python.3.12'
        $python = @(
            (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'),
            (Join-Path $env:ProgramFiles 'Python312\python.exe')
        ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
        if (!$python) { throw 'Python 3.12 was not found in its installation directories.' }
        $show = & $python -m pip show PyMuPDF 2>$null
        if ($LASTEXITCODE -ne 0 -or !($show -match '^Version: 1\.26\.6$')) {
            Invoke-Checked $python @('-m','pip','install','--disable-pip-version-check','PyMuPDF==1.26.6')
        }
        Invoke-Checked $python @('-c','import pymupdf')
        Save-DocumentTools @{ python = $python; pdfBackend = 'pymupdf' }
    }
}
