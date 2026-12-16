# Hakimi pet · OS-level input helper for test/e2e/os-level.js (ASCII only, DPI-aware / physical pixels)
param(
  [Parameter(Mandatory=$true)][string]$Action,
  [int]$TargetPid = 0,
  [int]$X = 0,
  [int]$Y = 0,
  [int]$X2 = 0,
  [int]$Y2 = 0,
  [int]$Steps = 24,
  [int]$StepDelayMs = 16
)

Add-Type @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class HkOs {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_MOVE = 0x0001;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public static string FindRect(int pid) {
    string best = "";
    long bestArea = -1;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint wpid; GetWindowThreadProcessId(h, out wpid);
      if (pid > 0 && (int)wpid != pid) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left, hh = r.Bottom - r.Top;
      if (w <= 0 || hh <= 0) return true;
      long area = (long)w * hh;
      if (area > bestArea) {
        bestArea = area;
        best = (int)wpid + "," + r.Left + "," + r.Top + "," + w + "," + hh;
      }
      return true;
    }, IntPtr.Zero);
    return best;
  }
}
'@

[void][HkOs]::SetProcessDPIAware()

function Send-Key([byte]$vk, [bool]$down) {
  $scan = [HkOs]::MapVirtualKey([uint32]$vk, 0)
  $flags = if ($down) { 0 } else { [HkOs]::KEYEVENTF_KEYUP }
  [HkOs]::keybd_event($vk, [byte]$scan, [uint32]$flags, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 35
}

# SetCursorPos alone may not emit mouse-input events that Electron's forward:true hook sees.
# After positioning, inject tiny relative moves so real WM_MOUSEMOVE / forwarded mousemove events are generated.
function Nudge {
  [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_MOVE, 2, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 70
}

switch ($Action) {
  'cursor' {
    $p = New-Object HkOs+POINT
    [void][HkOs]::GetCursorPos([ref]$p)
    Write-Output ("CURSOR {0},{1}" -f $p.X, $p.Y)
  }
  'move' {
    [void][HkOs]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 60
    Nudge
    Write-Output ("MOVED {0},{1}" -f $X, $Y)
  }
  'click' {
    [void][HkOs]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 80
    Nudge
    [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    Write-Output ("CLICKED {0},{1}" -f $X, $Y)
  }
  'dblclick' {
    [void][HkOs]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 80
    Nudge
    for ($i = 0; $i -lt 2; $i++) {
      [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 35
      [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 90
    }
    Write-Output ("DBLCLICKED {0},{1}" -f $X, $Y)
  }
  'drag' {
    [void][HkOs]::SetCursorPos($X, $Y)
    Start-Sleep -Milliseconds 120
    Nudge
    Start-Sleep -Milliseconds 120
    [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 90
    for ($i = 1; $i -le $Steps; $i++) {
      $nx = [int]($X + ($X2 - $X) * $i / $Steps)
      $ny = [int]($Y + ($Y2 - $Y) * $i / $Steps)
      [void][HkOs]::SetCursorPos($nx, $ny)
      Start-Sleep -Milliseconds $StepDelayMs
    }
    Start-Sleep -Milliseconds 160
    [HkOs]::mouse_event([HkOs]::MOUSEEVENTF_LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    Write-Output ("DRAGGED {0},{1}->{2},{3}" -f $X, $Y, $X2, $Y2)
  }
  'panic' {
    Send-Key 0x11 $true
    Send-Key 0x10 $true
    Send-Key 0x51 $true
    Send-Key 0x51 $false
    Send-Key 0x10 $false
    Send-Key 0x11 $false
    Write-Output 'PANIC_SENT'
  }
  'rect' {
    $r = [HkOs]::FindRect($TargetPid)
    if ([string]::IsNullOrEmpty($r)) { Write-Output 'RECT none'; exit 1 }
    Write-Output ("RECT {0}" -f $r)
  }
  default { Write-Error "unknown action $Action"; exit 2 }
}
