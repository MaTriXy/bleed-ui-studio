#requires -Version 5.1
# Downloads and SHA-256-verifies the pinned Dawn (WebGPU) release for Windows
# x86_64, and stages real files (no symlinks) into
# apps/desktop/bleed/third_party/dawn.
[CmdletBinding()]
param(
    [string]$CacheDir = '',
    [string]$DestDir = '',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$Root = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$DawnTag     = 'v20261208.191541'
$DawnRev     = '7e347c06066e20a4a670bb428a65c675ea0bcf5f'
$DawnPrefix  = "Dawn-$DawnRev-windows-latest-Release"
$DawnArchive = "$DawnPrefix.tar.gz"
$DawnUrl     = "https://github.com/google/dawn/releases/download/$DawnTag/$DawnArchive"
$DawnSha256  = '4dc413e1dc4ec614b9425577a15ce03ced7e1efc06e8a46497475ad60aba9f94'

if ([string]::IsNullOrWhiteSpace($CacheDir)) {
    $CacheDir = if ($env:BLEED_DEPS_CACHE) { $env:BLEED_DEPS_CACHE } else { Join-Path $Root '.blood\deps-cache' }
}
if ([string]::IsNullOrWhiteSpace($DestDir)) {
    $DestDir = Join-Path $Root 'apps\desktop\bleed\third_party\dawn'
}

function Assert-Sha256 {
    param([string]$Path, [string]$Expected)
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $Expected.ToLowerInvariant()) {
        throw "fetch-desktop-deps: SHA-256 mismatch for $Path (expected $Expected, got $actual)"
    }
}

$Stamp = "${DawnTag}:windows-x86_64:${DawnSha256}"
$StampFile = Join-Path $DestDir '.stamp'
$MarkerLib = Join-Path $DestDir 'lib\webgpu_dawn.lib'
$MarkerHdr = Join-Path $DestDir 'include\webgpu\webgpu.h'
if (-not $Force -and (Test-Path -LiteralPath $MarkerLib -PathType Leaf) -and
    (Test-Path -LiteralPath $MarkerHdr -PathType Leaf) -and
    (Test-Path -LiteralPath $StampFile -PathType Leaf)) {
    $got = ([System.IO.File]::ReadAllText($StampFile, $Utf8NoBom)).Trim()
    if ($got -eq $Stamp) {
        Write-Host "dawn already staged: $DestDir ($DawnTag, windows-x86_64)"
        exit 0
    }
}

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$TarPath = Join-Path $CacheDir $DawnArchive
if (Test-Path -LiteralPath $TarPath -PathType Leaf) {
    try { Assert-Sha256 -Path $TarPath -Expected $DawnSha256 }
    catch { Remove-Item -LiteralPath $TarPath -Force }
}
if (-not (Test-Path -LiteralPath $TarPath -PathType Leaf)) {
    $Part = "$TarPath.part"
    if (Test-Path -LiteralPath $Part) { Remove-Item -LiteralPath $Part -Force }
    Write-Host "downloading $DawnUrl"
    $curl = Join-Path $env:WINDIR 'System32\curl.exe'
    if (Test-Path -LiteralPath $curl -PathType Leaf) {
        & $curl -fsSL --retry 3 --retry-delay 2 -o $Part $DawnUrl
        if ($LASTEXITCODE -ne 0) {
            if (Test-Path -LiteralPath $Part) { Remove-Item -LiteralPath $Part -Force }
            throw "fetch-desktop-deps: curl failed ($LASTEXITCODE)"
        }
    } else {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $DawnUrl -OutFile $Part -UseBasicParsing
    }
    try { Assert-Sha256 -Path $Part -Expected $DawnSha256 }
    catch { Remove-Item -LiteralPath $Part -Force -ErrorAction SilentlyContinue; throw }
    Move-Item -LiteralPath $Part -Destination $TarPath -Force
}

$TarExe = Join-Path $env:WINDIR 'System32\tar.exe'
if (-not (Test-Path -LiteralPath $TarExe -PathType Leaf)) {
    throw "fetch-desktop-deps: missing $TarExe"
}
$Tmp = Join-Path $env:TEMP ('bleed-dawn-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
try {
    & $TarExe -xzf $TarPath -C $Tmp `
        "$DawnPrefix/include/dawn" `
        "$DawnPrefix/include/webgpu" `
        "$DawnPrefix/lib/webgpu_dawn.lib" `
        "$DawnPrefix/lib/cmake"
    if ($LASTEXITCODE -ne 0) { throw "fetch-desktop-deps: tar failed ($LASTEXITCODE)" }
    $Src = Join-Path $Tmp $DawnPrefix
    if (-not (Test-Path -LiteralPath (Join-Path $Src 'lib\webgpu_dawn.lib') -PathType Leaf)) {
        throw "fetch-desktop-deps: webgpu_dawn.lib missing from $DawnArchive"
    }
    if (Test-Path -LiteralPath $DestDir) { Remove-Item -LiteralPath $DestDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $DestDir | Out-Null
    Copy-Item -LiteralPath (Join-Path $Src 'include') -Destination (Join-Path $DestDir 'include') -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $Src 'lib') -Destination (Join-Path $DestDir 'lib') -Recurse -Force
    [System.IO.File]::WriteAllText($StampFile, "$Stamp`n", $Utf8NoBom)
    Write-Host "staged $DestDir ($DawnTag, windows-x86_64, sha256=$DawnSha256)"
} finally {
    if (Test-Path -LiteralPath $Tmp) { Remove-Item -LiteralPath $Tmp -Recurse -Force -ErrorAction SilentlyContinue }
}