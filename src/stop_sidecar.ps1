param([Parameter(Mandatory)][string]$SidecarDir, [switch]$InspectOnly)
$ErrorActionPreference = 'Stop'
$dir = [IO.Path]::GetFullPath($SidecarDir)
$scriptFile = Join-Path $dir 'server.cjs'
# v1.4 launched 'node server.cjs'. Query holders of this exact directory,
# not all processes named node and not the PID saved in a stale pointer.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class NekoDirLocks {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr sa, uint open, uint flags, IntPtr template);
  [StructLayout(LayoutKind.Sequential)] struct IoStatus { public IntPtr Status; public UIntPtr Information; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationFile(SafeFileHandle h, out IoStatus io, IntPtr buf, int size, int info);
  public static int[] Holders(string dir) {
    using (var h = CreateFile(dir, 0x80, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
      if (h.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      for (int n=4096; n<=1048576; n*=2) {
        IntPtr buf=Marshal.AllocHGlobal(n);
        try {
          IoStatus io; int status=NtQueryInformationFile(h,out io,buf,n,47);
          if (status==unchecked((int)0x80000005) || status==unchecked((int)0xc0000004)) continue;
          if (status!=0) throw new InvalidOperationException("Directory lock query: NTSTATUS " + status.ToString("X8"));
          int count=Marshal.ReadInt32(buf);
          if (count<0 || count>(n-IntPtr.Size)/IntPtr.Size) throw new InvalidOperationException("Invalid PID list");
          int[] result=new int[count];
          for(int i=0;i<count;i++) result[i]=(int)Marshal.ReadIntPtr(buf,(i+1)*IntPtr.Size).ToInt64();
          return result;
        } finally { Marshal.FreeHGlobal(buf); }
      }
    }
    throw new InvalidOperationException("Directory lock list too large");
  }
}
'@
$cmdPrefix = '^\s*(?:"[^"]*node\.exe"|[^"\s]*node(?:\.exe)?)\s+'
$rel = $cmdPrefix + '(?:"(?:\.\\)?server\.cjs"|(?:\.\\)?server\.cjs)\s*$'
$escaped = [regex]::Escape($scriptFile)
$abs = $cmdPrefix + '(?:"' + $escaped + '"|' + $escaped + ')\s*$'
$holders = @()
if ([IO.Directory]::Exists($dir)) { $holders = @([NekoDirLocks]::Holders($dir)) }
foreach ($row in (Get-CimInstance Win32_Process -Filter "Name='node.exe'")) {
  $cmd = ([string]$row.CommandLine).Replace('/', '\')
  $absolute = $cmd -match $abs
  if (!$absolute -and !($cmd -match $rel -and $holders -contains $row.ProcessId)) { continue }
  $proc = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
  if (!$proc) { continue }
  try {
    # Pin a process handle, then recheck identity before stopping it.
    $null = $proc.Handle
    $again = Get-CimInstance Win32_Process -Filter "ProcessId=$($row.ProcessId)"
    if (!$again -or $again.CreationDate -ne $row.CreationDate -or $again.CommandLine -cne $row.CommandLine -or $proc.HasExited) { continue }
    if (!$absolute -and !(@([NekoDirLocks]::Holders($dir)) -contains $proc.Id)) { continue }
    Write-Output "Verified plugin sidecar: PID $($proc.Id)"
    if (!$InspectOnly) { $proc.Kill(); if (!$proc.WaitForExit(5000)) { throw "Sidecar did not exit: $($proc.Id)" } }
  } finally { $proc.Dispose() }
}
