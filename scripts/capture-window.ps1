param(
  [string]$Title = 'Meeting Notetaker',
  [string]$Out = '.shots\window.png'
)

# Capture one window by handle, without stealing focus.
# PrintWindow with PW_RENDERFULLCONTENT (0x2) works for GPU-composited Electron
# windows on Windows 10/11, where a plain screen grab only sees what is on top.
Add-Type -AssemblyName System.Drawing

$sig = @'
using System;
using System.Runtime.InteropServices;
public class WinCap {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
}
'@
if (-not ([System.Management.Automation.PSTypeName]'WinCap').Type) { Add-Type -TypeDefinition $sig }

function ConvertTo-Png([string]$title, [string]$outPath) {
  $proc = Get-Process | Where-Object { $_.MainWindowTitle -eq $title } | Select-Object -First 1
  if (-not $proc) { throw "no window titled '$title'" }
  $hwnd = $proc.MainWindowHandle
  $rect = New-Object WinCap+RECT
  if (-not [WinCap]::GetWindowRect($hwnd, [ref]$rect)) { throw 'GetWindowRect failed' }
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -le 0 -or $h -le 0) { throw "bad window size ${w}x${h}" }

  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $gfx = [System.Drawing.Graphics]::FromImage($bmp)
  $hdc = $gfx.GetHdc()
  $ok = [WinCap]::PrintWindow($hwnd, $hdc, 2)
  $gfx.ReleaseHdc($hdc)
  $gfx.Dispose()
  $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  return "captured '$title' ${w}x${h} printWindowOk=$ok -> $outPath"
}

ConvertTo-Png $Title $Out
