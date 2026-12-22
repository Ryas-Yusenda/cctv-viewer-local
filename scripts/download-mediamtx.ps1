$ErrorActionPreference = 'Stop'
$releaseTag = 'v1.23.0'
$archiveName = "mediamtx_${releaseTag}_windows_amd64.zip"
$expectedSha256 = '4bd2a2d5347c9644faa1479aacfb6bd7d376870f4b27a60de829ac8d3c5a1534'
$downloadUrl = "https://github.com/bluenviron/mediamtx/releases/download/$releaseTag/$archiveName"
$installDirectory = Join-Path $PSScriptRoot '..\mediamtx'
$scratch = Join-Path $env:TEMP ("local-cctv-mediamtx-" + [guid]::NewGuid().ToString('N'))
$archive = Join-Path $scratch 'mediamtx.zip'

try {
    New-Item -ItemType Directory -Force -Path $scratch, $installDirectory | Out-Null
    Write-Host "Downloading pinned MediaMTX release $releaseTag..."
    Invoke-WebRequest -Uri $downloadUrl -OutFile $archive -Headers @{ 'User-Agent' = 'Local-CCTV-Installer' }
    $actualSha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha256 -ne $expectedSha256) {
        throw 'MediaMTX archive SHA-256 verification failed; the executable was not installed.'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $scratch -Force
    $binary = Get-ChildItem -LiteralPath $scratch -Filter 'mediamtx.exe' -Recurse -File | Select-Object -First 1
    if (-not $binary) {
        throw 'The downloaded release archive did not contain mediamtx.exe.'
    }
    Copy-Item -LiteralPath $binary.FullName -Destination (Join-Path $installDirectory 'mediamtx.exe') -Force
    Write-Host "Installed MediaMTX to $installDirectory"
}
finally {
    if (Test-Path -LiteralPath $scratch) {
        Remove-Item -LiteralPath $scratch -Recurse -Force
    }
}
