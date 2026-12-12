param(
  [string]$AppHome = $(if ($env:HERDR_APP_HOME) { $env:HERDR_APP_HOME } else { Join-Path $HOME ".config\herdr-app" })
)

$ErrorActionPreference = "Stop"
$srcRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$modsDst = Join-Path $AppHome "mods"
$layoutsDst = Join-Path $AppHome "layouts"
$themesDst = Join-Path $AppHome "themes"

New-Item -ItemType Directory -Force -Path $modsDst, $layoutsDst, $themesDst | Out-Null

foreach ($dir in Get-ChildItem (Join-Path $srcRoot "mods") -Directory) {
  $target = Join-Path $modsDst $dir.Name
  New-Item -ItemType Directory -Force -Path $target | Out-Null
  Get-ChildItem $dir.FullName -Force | ForEach-Object {
    Copy-Item $_.FullName -Destination (Join-Path $target $_.Name) -Recurse -Force
  }
  Write-Host "Installed mod: $($dir.Name)"
}

foreach ($f in Get-ChildItem (Join-Path $srcRoot "layouts") -Filter "*.json" -File) {
  Copy-Item $f.FullName -Destination (Join-Path $layoutsDst $f.Name) -Force
  Write-Host "Installed layout: $($f.Name)"
}

if (Test-Path (Join-Path $srcRoot "themes")) {
  foreach ($f in Get-ChildItem (Join-Path $srcRoot "themes") -Filter "*.json" -File) {
    Copy-Item $f.FullName -Destination (Join-Path $themesDst $f.Name) -Force
    Write-Host "Installed theme: $($f.Name)"
  }
}

$keysPath = Join-Path $AppHome "keys.json"
$recPath = Join-Path $srcRoot "keys.recommended.json"
if (Test-Path $recPath) {
  $rec = Get-Content $recPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if (Test-Path $keysPath) {
    Copy-Item $keysPath "$keysPath.bak" -Force
    $cur = Get-Content $keysPath -Raw -Encoding UTF8 | ConvertFrom-Json
  } else {
    $cur = [PSCustomObject]@{}
  }
  if (-not ($cur.PSObject.Properties.Name -contains "global") -or $null -eq $cur.global) {
    $cur | Add-Member -NotePropertyName "global" -NotePropertyValue ([PSCustomObject]@{}) -Force
  }
  foreach ($prop in $rec.global.PSObject.Properties) {
    $cur.global | Add-Member -NotePropertyName $prop.Name -NotePropertyValue $prop.Value -Force
  }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($keysPath, ($cur | ConvertTo-Json -Depth 10), $utf8NoBom)
  Write-Host "Merged keybindings into: $keysPath (backup: $keysPath.bak)"
}

$herdrExe = Join-Path $env:LOCALAPPDATA "Programs\herdr-app\herdr-app.exe"
if (Test-Path $herdrExe) {
  Write-Host "Switching Herdr layout to main-custom..."
  Start-Process -FilePath $herdrExe -ArgumentList @("do", "layout.switch", '{\"name\":\"main-custom\"}') -NoNewWindow -Wait | Out-Null
}
Write-Host "Done."
