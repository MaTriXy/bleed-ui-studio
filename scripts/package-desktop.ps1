#requires -Version 5.1
# Package the editor and CLI as a portable x64 ZIP. No installer or registration runs.
[CmdletBinding()]
param(
    [Alias('-skip-build')][switch]$SkipBuild,
    [string]$OutDir = '',
    [string]$CrtDir = '',
    [string]$DxcDir = '',
    [string]$DistDir = ''
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess) { throw 'Expected 64-bit Windows' }
$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'target\desktop'
$meta = Join-Path $root 'apps\desktop\packaging'
if (!$OutDir) { $OutDir = $bin }
if (!$SkipBuild) { & (Join-Path $PSScriptRoot 'build-desktop.ps1') -Release -WithCli }

# Use redistributable files from the x64 C++ toolchain and SDK only.
if (!$CrtDir -and $env:VCToolsRedistDir) {
    $CrtDir = Get-ChildItem "$env:VCToolsRedistDir\x64\Microsoft.VC*.CRT" -Directory |
        Select-Object -First 1 -ExpandProperty FullName
}
if (!$CrtDir) {
    $vswhere = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft*\Installer\vswhere.exe" |
        Select-Object -First 1 -ExpandProperty FullName
    if ($vswhere) {
        $CrtDir = & $vswhere -products '*' -find 'VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT\vcruntime140.dll' |
            Sort-Object { [version]($_.Split('\')[-4]) } -Descending | Select-Object -First 1 | Split-Path -Parent
    }
}
if (!$CrtDir) { throw 'Specify -CrtDir with the x64 Microsoft.VC*.CRT redistributable directory.' }
if (!$DxcDir) {
    $redist = "${env:ProgramFiles(x86)}\Windows Kits\10\Redist"
    $DxcDir = Get-ChildItem "$redist\*\D3D\x64\dxcompiler.dll", "$redist\D3D\x64\dxcompiler.dll" -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty DirectoryName
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$work = Join-Path $OutDir ('.bleed-package-' + [Guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'Bleed'
$cli = Join-Path $stage 'cli'
New-Item -ItemType Directory -Path $cli -Force | Out-Null
try {
    Copy-Item -LiteralPath (Join-Path $bin 'Bleed.exe') -Destination $stage
    Copy-Item -LiteralPath (Join-Path $bin 'cli\bleed.exe') -Destination $cli
    Copy-Item -LiteralPath (Join-Path $root 'LICENSE'), (Join-Path $meta 'windows\register-bleed.ps1') -Destination $stage
    foreach ($rel in Get-Content -LiteralPath (Join-Path $meta 'public-assets.txt')) {
        $dest = Join-Path $stage "public\$rel"
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        Copy-Item -LiteralPath (Join-Path $root "web\public\$rel") -Destination $dest
    }
    # Stage slim web dist/ into cli\dist when supplied (or already built in dist\).
    # Note: Windows browser-mode rendering remains unavailable until spawn_io inherits CRT fds 3/4.
    $distSrc = if ($DistDir) { $DistDir } else { Join-Path $root 'dist' }
    $hasDist = (Test-Path -LiteralPath (Join-Path $distSrc 'app.html')) -and (Test-Path -LiteralPath (Join-Path $distSrc 'editor.wasm'))
    if ($DistDir -and !$hasDist) { throw "Missing app.html or editor.wasm in -DistDir '$DistDir'" }
    if ($hasDist) {
        $cliDist = Join-Path $cli 'dist'
        foreach ($sub in 'css','host','fonts') { New-Item -ItemType Directory -Force -Path (Join-Path $cliDist $sub) | Out-Null }
        Copy-Item -LiteralPath (Join-Path $distSrc 'app.html'), (Join-Path $distSrc 'editor.wasm') -Destination $cliDist
        Copy-Item -LiteralPath (Join-Path $distSrc 'css\tokens.css'), (Join-Path $distSrc 'css\app.css') -Destination (Join-Path $cliDist 'css')
        Get-ChildItem -LiteralPath (Join-Path $distSrc 'host') -Filter '*.js' -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $cliDist 'host') }
        $mlJs = Join-Path $distSrc 'js\bd-ml.js'
        if (Test-Path -LiteralPath $mlJs) { New-Item -ItemType Directory -Force -Path (Join-Path $cliDist 'js') | Out-Null; Copy-Item -LiteralPath $mlJs -Destination (Join-Path $cliDist 'js') }
        foreach ($wf in 'InterVariable.woff2','InterVariable-Italic.woff2') {
            $wp = Join-Path $distSrc "fonts\$wf"
            if (Test-Path -LiteralPath $wp) { Copy-Item -LiteralPath $wp -Destination (Join-Path $cliDist 'fonts') }
        }
    }
    foreach ($dll in 'vcruntime140.dll','vcruntime140_1.dll','msvcp140.dll','msvcp140_atomic_wait.dll') {
        Copy-Item -LiteralPath (Join-Path $CrtDir $dll) -Destination $stage
    }
    Copy-Item -LiteralPath (Join-Path $CrtDir 'vcruntime140.dll') -Destination $cli
    if ($DxcDir) {
        foreach ($dll in 'dxcompiler.dll','dxil.dll') {
            Copy-Item -LiteralPath (Join-Path $DxcDir $dll) -Destination $stage
        }
    } else {
        Write-Warning 'No SDK DXC redistributables found. Bleed will use the system shader compiler.'
    }

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $name = 'Bleed-windows-x86_64.zip'
    $zip = Join-Path $work $name
    # Write forward-slash entry names (PowerShell 5.1 CreateFromDirectory emits backslashes).
    $prefix = $stage.TrimEnd('\', '/') + '\'
    $archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($item in Get-ChildItem -LiteralPath $stage -Recurse -File) {
            $entry = $item.FullName.Substring($prefix.Length).Replace('\', '/')
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $item.FullName, $entry, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    } finally {
        $archive.Dispose()
    }
    Move-Item -LiteralPath $zip -Destination (Join-Path $OutDir $name) -Force
    Write-Host "packaged $OutDir\$name"
} finally {
    Remove-Item -LiteralPath $work -Recurse -Force
}
