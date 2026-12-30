#requires -Version 5.1
# Downloads and SHA-256-verifies the pinned Dawn (WebGPU) and DirectX Shader
# Compiler (DXC) releases for Windows x86_64, and stages real files (no symlinks)
# into apps/desktop/bleed/third_party/{dawn,dxc}.
[CmdletBinding()]
param(
    [string]$CacheDir = '',
    [string]$DestDir = '',
    [string]$DxcDestDir = '',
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

# Pinned matched, Microsoft-signed DXC compiler + DXIL validator (supports SM 6.0..6.10;
# Dawn v20261208.191541 probes up to SM 6.9 without Agility SDK). Avoids Windows SDK
# Redist\D3D\x64, where older 101.6.x dxil.dll can survive beside newer 1.8.x dxcompiler.dll.
$DxcTag        = 'v1.10.2611'
$DxcArchive    = 'dxc_2026_11_26.zip'
$DxcUrl        = "https://github.com/microsoft/DirectXShaderCompiler/releases/download/$DxcTag/$DxcArchive"
$DxcSha256     = 'c3a3a2ae487b80907671eb2b141749a875fe316f50de228d1bf20eb96374f113'
$DxcDllSha256  = '518cca724267f5d89e1ab5610b70cdcb29311ed65bb9f20ce956f451e7245238'
$DxilDllSha256 = '5f85c590a2580c261c8969d1667b8ffeb9bd4bb4e983e067ec880ae4e7039b85'

if ([string]::IsNullOrWhiteSpace($CacheDir)) {
    $CacheDir = if ($env:BLEED_DEPS_CACHE) { $env:BLEED_DEPS_CACHE } else { Join-Path $Root '.blood\deps-cache' }
}
if ([string]::IsNullOrWhiteSpace($DestDir)) {
    $DestDir = Join-Path $Root 'apps\desktop\bleed\third_party\dawn'
}
if ([string]::IsNullOrWhiteSpace($DxcDestDir)) {
    $DxcDestDir = Join-Path (Split-Path -Parent $DestDir) 'dxc'
}

function Assert-Sha256 {
    param([string]$Path, [string]$Expected)
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $Expected.ToLowerInvariant()) {
        throw "fetch-desktop-deps: SHA-256 mismatch for $Path (expected $Expected, got $actual)"
    }
}

function Get-VerifiedArchive {
    param([string]$Url, [string]$OutPath, [string]$ExpectedSha256)
    if (Test-Path -LiteralPath $OutPath -PathType Leaf) {
        try { Assert-Sha256 -Path $OutPath -Expected $ExpectedSha256; return }
        catch { Remove-Item -LiteralPath $OutPath -Force }
    }
    $part = "$OutPath.part"
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
    Write-Host "downloading $Url"
    $curl = Join-Path $env:WINDIR 'System32\curl.exe'
    if (Test-Path -LiteralPath $curl -PathType Leaf) {
        & $curl -fsSL --retry 3 --retry-delay 2 -o $part $Url
        if ($LASTEXITCODE -ne 0) {
            if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
            throw "fetch-desktop-deps: curl failed ($LASTEXITCODE) for $Url"
        }
    } else {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing
    }
    try { Assert-Sha256 -Path $part -Expected $ExpectedSha256 }
    catch { Remove-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue; throw }
    Move-Item -LiteralPath $part -Destination $OutPath -Force
}

# Optional direct peer transport. Use the relay when the library is absent.
if ($env:BLEED_DESKTOP_RTC -eq '1') {
    $rtcRev = 'af4d275e6a61ba3da7ed83dec8d2edb63f51a2bc'
    $rtcSrc = Join-Path $CacheDir "libdatachannel-$rtcRev"
    $rtcBuild = Join-Path $rtcSrc 'build'
    $rtcDir = Split-Path -Parent $DestDir
    New-Item -ItemType Directory -Force -Path $CacheDir, $rtcDir | Out-Null
    if (!(Test-Path -LiteralPath (Join-Path $rtcSrc '.git') -PathType Container)) {
        & git -c core.autocrlf=false clone --quiet --depth 1 --branch v0.25.0 https://github.com/paullouisageneau/libdatachannel.git $rtcSrc
        if ($LASTEXITCODE) { throw 'fetch-desktop-deps: libdatachannel clone failed' }
    }
    $got = & git -C $rtcSrc rev-parse HEAD
    if ($LASTEXITCODE -or $got -ne $rtcRev) { throw 'fetch-desktop-deps: unexpected libdatachannel revision' }
    & git -C $rtcSrc submodule update --init --depth 1 -- deps/plog deps/libjuice deps/usrsctp
    if ($LASTEXITCODE) { throw 'fetch-desktop-deps: libdatachannel dependencies failed' }
    & cmake -S $rtcSrc -B $rtcBuild -A x64 "-DCMAKE_RUNTIME_OUTPUT_DIRECTORY_RELEASE=$rtcBuild\bin" `
        -DBUILD_SHARED_LIBS=ON -DOPENSSL_USE_STATIC_LIBS=ON -DNO_MEDIA=ON -DNO_WEBSOCKET=ON -DNO_TESTS=ON -DNO_EXAMPLES=ON
    if ($LASTEXITCODE) { throw 'fetch-desktop-deps: libdatachannel configuration failed' }
    & cmake --build $rtcBuild --config Release --target datachannel --parallel 4
    if ($LASTEXITCODE) { throw 'fetch-desktop-deps: libdatachannel build failed' }
    Copy-Item -LiteralPath (Join-Path $rtcBuild 'bin\datachannel.dll') -Destination $rtcDir -Force
}

New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null

# 1. Dawn (WebGPU)
$Stamp = "${DawnTag}:windows-x86_64:${DawnSha256}"
$StampFile = Join-Path $DestDir '.stamp'
$MarkerLib = Join-Path $DestDir 'lib\webgpu_dawn.lib'
$MarkerHdr = Join-Path $DestDir 'include\webgpu\webgpu.h'
$dawnReady = (-not $Force) -and
    (Test-Path -LiteralPath $MarkerLib -PathType Leaf) -and
    (Test-Path -LiteralPath $MarkerHdr -PathType Leaf) -and
    (Test-Path -LiteralPath $StampFile -PathType Leaf) -and
    (([System.IO.File]::ReadAllText($StampFile, $Utf8NoBom)).Trim() -eq $Stamp)

if ($dawnReady) {
    Write-Host "dawn already staged: $DestDir ($DawnTag, windows-x86_64)"
} else {
    $TarPath = Join-Path $CacheDir $DawnArchive
    Get-VerifiedArchive -Url $DawnUrl -OutPath $TarPath -ExpectedSha256 $DawnSha256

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
}

# 2. DirectX Shader Compiler (matched dxcompiler.dll + dxil.dll)
$DxcStamp = "${DxcTag}:windows-x86_64:${DxcSha256}:${DxcDllSha256}:${DxilDllSha256}"
$DxcStampFile = Join-Path $DxcDestDir '.stamp'
$DxcDll = Join-Path $DxcDestDir 'dxcompiler.dll'
$DxilDll = Join-Path $DxcDestDir 'dxil.dll'
$dxcReady = (-not $Force) -and
    (Test-Path -LiteralPath $DxcDll -PathType Leaf) -and
    (Test-Path -LiteralPath $DxilDll -PathType Leaf) -and
    (Test-Path -LiteralPath $DxcStampFile -PathType Leaf) -and
    (([System.IO.File]::ReadAllText($DxcStampFile, $Utf8NoBom)).Trim() -eq $DxcStamp)

if ($dxcReady) {
    Assert-Sha256 -Path $DxcDll -Expected $DxcDllSha256
    Assert-Sha256 -Path $DxilDll -Expected $DxilDllSha256
    Write-Host "dxc already staged: $DxcDestDir ($DxcTag, windows-x86_64)"
} else {
    $ZipPath = Join-Path $CacheDir $DxcArchive
    Get-VerifiedArchive -Url $DxcUrl -OutPath $ZipPath -ExpectedSha256 $DxcSha256

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $TmpDxc = Join-Path $env:TEMP ('bleed-dxc-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $TmpDxc | Out-Null
    try {
        $wanted = @{
            'bin/x64/dxcompiler.dll' = 'dxcompiler.dll'
            'bin/x64/dxil.dll'       = 'dxil.dll'
            'LICENSE-LLVM.txt'       = 'LICENSE-LLVM.txt'
            'LICENSE-MS.txt'         = 'LICENSE-MS.txt'
        }
        $found = @{}
        $zip = [IO.Compression.ZipFile]::OpenRead($ZipPath)
        try {
            foreach ($entry in $zip.Entries) {
                # Official DXC ZIPs store backslash-separated entry names.
                $norm = $entry.FullName.Replace('\', '/')
                if ($wanted.ContainsKey($norm)) {
                    $outFile = Join-Path $TmpDxc $wanted[$norm]
                    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $outFile, $true)
                    $found[$norm] = $true
                }
            }
        } finally {
            $zip.Dispose()
        }
        foreach ($req in $wanted.Keys) {
            if (-not $found.ContainsKey($req)) {
                throw "fetch-desktop-deps: $req missing from $DxcArchive"
            }
        }
        Assert-Sha256 -Path (Join-Path $TmpDxc 'dxcompiler.dll') -Expected $DxcDllSha256
        Assert-Sha256 -Path (Join-Path $TmpDxc 'dxil.dll') -Expected $DxilDllSha256
        if (Test-Path -LiteralPath $DxcDestDir) { Remove-Item -LiteralPath $DxcDestDir -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $DxcDestDir | Out-Null
        foreach ($name in $wanted.Values) {
            Copy-Item -LiteralPath (Join-Path $TmpDxc $name) -Destination (Join-Path $DxcDestDir $name) -Force
        }
        [System.IO.File]::WriteAllText($DxcStampFile, "$DxcStamp`n", $Utf8NoBom)
        Write-Host "staged $DxcDestDir ($DxcTag, windows-x86_64, sha256=$DxcSha256)"
    } finally {
        if (Test-Path -LiteralPath $TmpDxc) { Remove-Item -LiteralPath $TmpDxc -Recurse -Force -ErrorAction SilentlyContinue }
    }
}