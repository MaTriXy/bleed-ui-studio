#requires -Version 5.1
# Run from the unpacked folder to register Bleed for this user only.
# Run again with -Unregister before moving or deleting the folder.
[CmdletBinding(SupportsShouldProcess)]
param([switch]$Unregister)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $PSScriptRoot 'Bleed.exe'
if (!$Unregister -and !(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "Missing $exe" }
$command = '"{0}" --open "%1"' -f $exe
$action = if ($Unregister) { 'Unregister' } else { 'Register' }
if (!$PSCmdlet.ShouldProcess("HKCU\Software\Classes (.bleed and bleed://) for $exe", $action)) { return }

$classes = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Classes')
try {
    $doc = 'Bleed.Document'
    $handlers = @{$doc = 'Bleed document'; 'bleed' = 'URL:Bleed Protocol'}
    foreach ($id in $handlers.Keys) {
        $key = $classes.OpenSubKey($id)
        if (!$key) { continue }
        $key.Dispose()
        $open = $classes.OpenSubKey("$id\shell\open\command")
        $owner = if ($open) { $open.GetValue(''); $open.Dispose() }
        if ($Unregister) {
            if ($owner -ne $command) { continue }
            $classes.DeleteSubKeyTree($id, $false)
            if ($id -eq $doc) {
                $ext = $classes.OpenSubKey('.bleed', $true)
                if ($ext) {
                    if ($ext.GetValue('') -eq $doc) { $ext.DeleteValue('', $false) }
                    $ext.Dispose()
                }
                $choices = $classes.OpenSubKey('.bleed\OpenWithProgids', $true)
                if ($choices) { $choices.DeleteValue($doc, $false); $choices.Dispose() }
            }
        } elseif ($owner -ne $command) {
            throw "The $id handler is already registered by another application or location."
        }
    }
    if (!$Unregister) {
        foreach ($id in $handlers.Keys) {
            $key = $classes.CreateSubKey($id)
            $key.SetValue('', $handlers[$id])
            if ($id -eq 'bleed') { $key.SetValue('URL Protocol', '') }
            $key.Dispose()
            $icon = $classes.CreateSubKey("$id\DefaultIcon")
            $icon.SetValue('', ('"{0}",0' -f $exe))
            $icon.Dispose()
            $open = $classes.CreateSubKey("$id\shell\open\command")
            $open.SetValue('', $command)
            $open.Dispose()
        }
        $ext = $classes.CreateSubKey('.bleed')
        if (!$ext.GetValue('')) { $ext.SetValue('', $doc) }
        $ext.Dispose()
        $choices = $classes.CreateSubKey('.bleed\OpenWithProgids')
        $choices.SetValue($doc, [byte[]]@(), [Microsoft.Win32.RegistryValueKind]::None)
        $choices.Dispose()
    }
} finally {
    $classes.Dispose()
}
