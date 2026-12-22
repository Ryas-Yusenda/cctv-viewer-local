$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$iconDirectory = Join-Path $PSScriptRoot '..\build'
$iconPath = Join-Path $iconDirectory 'icon.ico'
New-Item -ItemType Directory -Force -Path $iconDirectory | Out-Null

$bitmap = New-Object System.Drawing.Bitmap 256, 256
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$graphics.Clear([System.Drawing.Color]::Transparent)

$background = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(121, 94, 76))
$foreground = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 250, 245))
$shadow = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(61, 46, 37))
$graphics.FillEllipse($background, 8, 8, 240, 240)
$graphics.FillRectangle($shadow, 78, 79, 112, 82)
$graphics.FillPolygon($foreground, [System.Drawing.Point[]]@(
  (New-Object System.Drawing.Point 57, 78),
  (New-Object System.Drawing.Point 173, 78),
  (New-Object System.Drawing.Point 195, 101),
  (New-Object System.Drawing.Point 174, 164),
  (New-Object System.Drawing.Point 57, 164)
))
$graphics.FillEllipse($background, 145, 95, 49, 49)
$graphics.FillEllipse($foreground, 155, 105, 29, 29)
$graphics.FillEllipse($shadow, 162, 112, 15, 15)
$graphics.FillRectangle($foreground, 105, 159, 18, 42)
$graphics.FillRectangle($foreground, 81, 194, 66, 15)

$pngStream = New-Object System.IO.MemoryStream
$bitmap.Save($pngStream, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $pngStream.ToArray()
$iconStream = New-Object System.IO.MemoryStream
$writer = New-Object System.IO.BinaryWriter $iconStream
$writer.Write([UInt16]0)
$writer.Write([UInt16]1)
$writer.Write([UInt16]1)
$writer.Write([Byte]0)
$writer.Write([Byte]0)
$writer.Write([Byte]0)
$writer.Write([Byte]0)
$writer.Write([UInt16]1)
$writer.Write([UInt16]32)
$writer.Write([UInt32]$pngBytes.Length)
$writer.Write([UInt32]22)
$writer.Write($pngBytes)
[System.IO.File]::WriteAllBytes($iconPath, $iconStream.ToArray())

$writer.Dispose()
$iconStream.Dispose()
$pngStream.Dispose()
$graphics.Dispose()
$bitmap.Dispose()
$background.Dispose()
$foreground.Dispose()
$shadow.Dispose()
Write-Host "Created $iconPath"
