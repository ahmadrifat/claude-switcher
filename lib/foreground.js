// Brings a window to the front on Windows when the usual way (focus()) is
// refused because another app holds the foreground, e.g. VS Code just after
// the user clicked "Open Claude Switcher" there. It briefly attaches to the
// foreground window's input, then restores and raises ours: the documented way
// an app is let through. Done in a hidden PowerShell, as Electron has no
// direct way to call these functions. The window handle goes in an environment
// variable, never through a command string.
const { spawn } = require('child_process');

const SCRIPT = `
Add-Type @'
using System; using System.Runtime.InteropServices;
public class CsFg {
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
 [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
 [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool on);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
'@
$h = [IntPtr][Int64]$env:CS_HWND
$ft = [CsFg]::GetWindowThreadProcessId([CsFg]::GetForegroundWindow(), [IntPtr]::Zero)
$me = [CsFg]::GetCurrentThreadId()
$att = $ft -ne 0 -and $ft -ne $me -and [CsFg]::AttachThreadInput($me, $ft, $true)
if ([CsFg]::IsIconic($h)) { [void][CsFg]::ShowWindow($h, 9) } else { [void][CsFg]::ShowWindow($h, 5) }
[void][CsFg]::BringWindowToTop($h)
[void][CsFg]::SetForegroundWindow($h)
if ($att) { [void][CsFg]::AttachThreadInput($me, $ft, $false) }
`;

// handle: the Buffer from BrowserWindow.getNativeWindowHandle().
function handleToString(handle) {
  return handle.length >= 8 ? handle.readBigUInt64LE(0).toString() : String(handle.readUInt32LE(0));
}

function forceForeground(handle) {
  if (process.platform !== 'win32' || !handle || !handle.length) return;
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', SCRIPT], {
      env: { ...process.env, CS_HWND: handleToString(handle) }, stdio: 'ignore', windowsHide: true,
    });
    p.on('error', () => {});
  } catch { /* nothing else to try */ }
}

module.exports = { forceForeground, handleToString };
