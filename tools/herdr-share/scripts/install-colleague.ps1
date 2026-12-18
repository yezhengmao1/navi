param(
  [string]$BinPath = ""
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $BinPath) {
  if (Test-Path (Join-Path $root 'dist\herdr-share-windows-amd64.exe')) {
    $BinPath = Join-Path $root 'dist\herdr-share-windows-amd64.exe'
  } else {
    throw "Cannot find herdr-share.exe; build it first or pass -BinPath"
  }
}
$modSrc = Join-Path $root 'mod\herdr-share'
if (-not (Test-Path $modSrc)) {
  $modSrc = Join-Path (Split-Path -Parent (Split-Path -Parent $root)) 'herdr\mods\herdr-share'
}
if (-not (Test-Path (Join-Path $modSrc 'mod.json'))) { throw 'Cannot find the Herdr Share mod' }
Write-Host "Installing herdr-share mux + JS Mod from $BinPath ..."
& $BinPath install-mux --mod-src $modSrc
if ($LASTEXITCODE -ne 0) { throw "Install failed with exit code $LASTEXITCODE" }
Write-Host ""
Write-Host "Done! Reopen herdr-app once, then press Ctrl+Shift+S or Ctrl+Shift+P -> 'Share / Join Space'."
