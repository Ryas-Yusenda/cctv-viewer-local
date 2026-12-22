$ErrorActionPreference = 'Stop'

$values = @{}
$environmentFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.env'
if (Test-Path -LiteralPath $environmentFile) {
    foreach ($line in Get-Content -LiteralPath $environmentFile) {
        if ($line -match '^\s*(TLS_CERT_PATH|TLS_KEY_PATH)\s*=\s*(.*?)\s*$') {
            $values[$matches[1]] = $matches[2].Trim().Trim('"').Trim("'")
        }
    }
}

$certificate = if ($env:TLS_CERT_PATH) { $env:TLS_CERT_PATH } else { $values['TLS_CERT_PATH'] }
$privateKey = if ($env:TLS_KEY_PATH) { $env:TLS_KEY_PATH } else { $values['TLS_KEY_PATH'] }
if ([bool]$certificate -ne [bool]$privateKey) {
    throw 'TLS_CERT_PATH and TLS_KEY_PATH must be configured together.'
}

if ($certificate) { Write-Output 'https' } else { Write-Output 'http' }
