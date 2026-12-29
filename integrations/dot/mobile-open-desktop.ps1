# Only request navigation in the already-running signed-in owner's Store app.
# Thread input, project paths and executable names never come from this helper.
param([Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')][string]$ThreadId)
$ErrorActionPreference = 'Stop'
$family = 'OpenAI.Codex_2p2nqsd0c76g0'
$package = Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PackageFamilyName -ceq $family }
if (@($package).Count -ne 1) { exit 2 }
$app = Join-Path $package.InstallLocation 'app\ChatGPT.exe'
$session = (Get-Process -Id $PID).SessionId
if (!(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session -and $_.Path -eq $app })) { exit 2 }
# A navigation can change the visible tab. Defer while the user is working.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OrchestraInput {
  [StructLayout(LayoutKind.Sequential)] struct InputInfo { public uint size, time; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref InputInfo info);
  public static bool Idle() {
    var info = new InputInfo { size=(uint)Marshal.SizeOf(typeof(InputInfo)) };
    return GetLastInputInfo(ref info) && unchecked((uint)Environment.TickCount - info.time) >= 30000;
  }
}
'@
if (![OrchestraInput]::Idle()) { exit 4 }
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$options = [Windows.System.LauncherOptions,Windows.System,ContentType=WindowsRuntime]::new()
$options.TargetApplicationPackageFamilyName = $family
$uri = [uri]("codex://threads/" + [Guid]::ParseExact($ThreadId,'D').ToString('D'))
Write-Output 'READY'
if ([Console]::ReadLine() -cne 'OPEN' -or ![OrchestraInput]::Idle()) { exit 4 }
$operation = [Windows.System.Launcher,Windows.System,ContentType=WindowsRuntime]::LaunchUriAsync($uri,$options)
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'
}
$task = $asTask.MakeGenericMethod([bool]).Invoke($null,@($operation))
if (!$task.Wait(5000) -or !$task.Result) { exit 3 }
Write-Output 'REQUESTED'
