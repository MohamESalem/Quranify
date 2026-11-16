# Build a clean Chrome Web Store zip from an ALLOWLIST of runtime files only —
# dev files (tests, README, store copy, this script, dist/) never ship.
# Usage:  pwsh -File pack.ps1              (runs the Node tests first when Node is installed)
#         pwsh -File pack.ps1 -SkipTests
# Output: dist/quranify-v<version>.zip
param([switch]$SkipTests)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

if (-not $SkipTests -and (Get-Command node -ErrorAction SilentlyContinue)) {
  foreach ($t in 'test/smoke.js', 'test/boot.js') {
    & node (Join-Path $root $t) | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "Tests failed ($t) - not packing." }
  }
}

$version = (Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json).version
$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'stage'
$zip = Join-Path $dist "quranify-v$version.zip"

# Everything the extension needs at runtime — and nothing else.
$include = @(
  'manifest.json',
  'popup.html', 'popup.js', 'theme-boot.js',
  'background.js', 'catalog.js',
  'offscreen.html', 'offscreen.js',
  'telawat-db.js', 'i18n.js',
  'fonts', 'icons', 'vendor', '_locales'
)

if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force $stage | Out-Null
foreach ($item in $include) {
  $src = Join-Path $root $item
  if (-not (Test-Path $src)) { throw "Missing expected file/folder: $item" }
  if (Test-Path $src -PathType Container) { Copy-Item $src (Join-Path $stage $item) -Recurse }
  else { Copy-Item $src $stage }
}

if (Test-Path $zip) { Remove-Item $zip -Force }
# ZipFile writes forward-slash entry names under both Windows PowerShell and pwsh
# (older Compress-Archive builds wrote backslashes, which some tools reject).
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Remove-Item $stage -Recurse -Force

$size = '{0:N0} KB' -f ((Get-Item $zip).Length / 1KB)
Write-Host "Packed v$version -> $zip ($size)"
