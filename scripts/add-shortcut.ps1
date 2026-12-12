# For a development copy (run from source): adds "Claude Switcher" to the
# Start menu, and with -Startup to the programs that start with Windows (in
# the tray only). The installer does this for installed copies.
# Run it again after moving the project folder.
param([string]$Folder = [Environment]::GetFolderPath('Programs'), [switch]$Startup)
$root = Split-Path -Parent $PSScriptRoot             # ...\switcher
$exe = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $exe)) { throw "Electron not found at $exe. Run npm install in $root first." }
$shell = New-Object -ComObject WScript.Shell
function New-Link([string]$path, [string]$extra) {
  $l = $shell.CreateShortcut($path)
  $l.TargetPath = $exe
  $l.Arguments = ('"{0}" {1}' -f $root, $extra).Trim()
  $l.WorkingDirectory = $root
  $l.IconLocation = (Join-Path $root 'assets\icon.ico') + ',0'
  $l.Description = 'Claude Switcher'
  $l.Save()
  "Created $path"
}
New-Link (Join-Path $Folder 'Claude Switcher.lnk') ''
if ($Startup) { New-Link (Join-Path ([Environment]::GetFolderPath('Startup')) 'Claude Switcher.lnk') '--hidden' }
