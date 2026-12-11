param(
  [string]$Title = 'Meeting Notetaker',
  [int]$X = 0,
  [int]$Y = 0
)

# Click inside a named window at window-relative coordinates, so the preview can
# be driven without a human. Coordinates are CSS/screen pixels of the window's
# client area, measured from the capture the agent is looking at.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class Clicker {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@

$proc = Get-Process | Where-Object { $_.MainWindowTitle -eq $Title } | Select-Object -First 1
if (-not $proc) { throw "no window titled '$Title'" }
[Clicker]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 400

$rect = New-Object Clicker+RECT
[Clicker]::GetWindowRect($proc.MainWindowHandle, [ref]$rect) | Out-Null
$screenX = $rect.Left + $X
$screenY = $rect.Top + $Y
[Clicker]::SetCursorPos($screenX, $screenY) | Out-Null
Start-Sleep -Milliseconds 150
[Clicker]::mouse_event(0x0002, 0, 0, 0, [IntPtr]::Zero)  # left down
Start-Sleep -Milliseconds 60
[Clicker]::mouse_event(0x0004, 0, 0, 0, [IntPtr]::Zero)  # left up
Start-Sleep -Milliseconds 600
"clicked ($X,$Y) -> screen ($screenX,$screenY)"
