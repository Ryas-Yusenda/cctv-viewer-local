$ErrorActionPreference = 'Stop'

if ($env:PORT) {
    Write-Output $env:PORT
    exit 0
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$environmentFile = Join-Path $projectRoot '.env'
if (Test-Path -LiteralPath $environmentFile) {
    $match = Select-String -Path $environmentFile -Pattern '^\s*PORT\s*=\s*(\d+)\s*$' | Select-Object -First 1
    if ($match) {
        Write-Output $match.Matches[0].Groups[1].Value
        exit 0
    }
}

Write-Output '8000'
