param(
  [string]$GoBin = "go"
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$modSrc = Join-Path (Split-Path -Parent (Split-Path -Parent $root)) 'herdr\mods\herdr-share'
if (-not (Test-Path $modSrc)) {
  $modSrc = Join-Path $root 'mod\herdr-share'
}

$httpApi = Get-Content (Join-Path $root 'internal\proto\httpapi.go') -Raw
if ($httpApi -notmatch 'const Version = "([^"]+)"') {
  throw "Cannot parse proto.Version from internal/proto/httpapi.go"
}
$ver = $Matches[1]
Write-Host "Building herdr-share v$ver ..." -ForegroundColor Cyan

Push-Location $root
try {
  & $GoBin test ./...
  if ($LASTEXITCODE -ne 0) { throw "go test failed with exit code $LASTEXITCODE" }
  New-Item -ItemType Directory -Force 'dist' | Out-Null
  $targets = @(
    @{ goos='windows'; goarch='amd64'; out='dist\herdr-share-windows-amd64.exe' },
    @{ goos='linux';   goarch='amd64'; out='dist\herdr-share-linux-amd64' },
    @{ goos='linux';   goarch='arm64'; out='dist\herdr-share-linux-arm64' },
    @{ goos='darwin';  goarch='arm64'; out='dist\herdr-share-darwin-arm64' },
    @{ goos='darwin';  goarch='amd64'; out='dist\herdr-share-darwin-amd64' }
  )
  foreach ($t in $targets) {
    $env:CGO_ENABLED = '0'; $env:GOOS = $t.goos; $env:GOARCH = $t.goarch
    $tmpOut = "$($t.out).tmp"
    Remove-Item -Force -ErrorAction SilentlyContinue $tmpOut
    & $GoBin build -trimpath -ldflags '-s -w' -o $tmpOut ./cmd/herdr-share
    if ($LASTEXITCODE -ne 0) { throw "go build failed for $($t.goos)/$($t.goarch) (exit $LASTEXITCODE)" }
    Move-Item -Path $tmpOut -Destination $t.out -Force
    $rawAscii = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes((Join-Path $root $t.out)))
    if (-not $rawAscii.Contains($ver)) {
      throw "Verification failed: $($t.out) does not contain version string $ver"
    }
  }
  $stage = Join-Path $root ("bundle\" + [guid]::NewGuid().ToString())
  $bundle = Join-Path $stage 'herdr-share'
  New-Item -ItemType Directory -Force (Join-Path $bundle 'dist'), (Join-Path $bundle 'mod\herdr-share'), (Join-Path $bundle 'scripts') | Out-Null
  foreach ($t in $targets) {
    Copy-Item $t.out (Join-Path $bundle $t.out)
  }
  foreach ($name in @('mod.json', 'main.js')) {
    Copy-Item (Join-Path $modSrc $name) (Join-Path $bundle 'mod\herdr-share')
  }
  Copy-Item 'scripts\install-colleague.sh', 'scripts\install-colleague.ps1' (Join-Path $bundle 'scripts')
  Copy-Item (Join-Path $root 'README.md') (Join-Path $bundle 'README.md') -Force
  [System.IO.File]::WriteAllText((Join-Path $bundle 'VERSION.txt'), "v$ver`n", (New-Object System.Text.UTF8Encoding($false)))

  $zipOut = Join-Path $root "herdr-share-bundle-v$ver.zip"
  Remove-Item -Force -ErrorAction SilentlyContinue $zipOut
  tar.exe -a -cf $zipOut -C $stage 'herdr-share'
  if ($LASTEXITCODE -ne 0) { throw "Archive failed with exit code $LASTEXITCODE" }
  Remove-Item -LiteralPath $stage -Recurse -Force

  Get-Item $zipOut | Select-Object FullName, @{n='SizeMB';e={[math]::Round($_.Length/1MB,2)}}
} finally {
  Pop-Location
}
