[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$TokenWorksDir,
    [ValidateSet('Check','List','Test','Chat','Orca')][string]$Mode = 'Check',
    [string]$OrcaExe = (Join-Path $env:LOCALAPPDATA 'Programs\orca\Orca.exe'),
    [string]$DataRoot = $env:LOCALAPPDATA
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = (Get-Item -LiteralPath $TokenWorksDir).FullName
$bin = Join-Path $PSScriptRoot 'bin'
$node = Join-Path $root 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$runtime = Join-Path $root 'resources\app\dsh\node_modules\@deepseek-ai\dsh\package.json'
# Chinese strings as Unicode code points for Windows PowerShell 5.1 on any locale.
$product = -join [char[]](0x8bcd,0x5143,0x5de5,0x574a)
$school = -join [char[]](0x4e2d,0x56fd,0x79d1,0x5b66,0x6280,0x672f,0x5927,0x5b66)
$desktop = Join-Path $root ($product + '.exe')
foreach ($file in @($desktop, $node, $runtime, (Join-Path $bin 'dsh.cmd'))) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw 'Incomplete installation. Select the installed TokenWorks 0.3.3 folder.'
    }
}
$signature = Get-AuthenticodeSignature -LiteralPath $desktop
if ($signature.Status -ne 'Valid' -or
    $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne $school -or
    (Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') {
    throw 'Cannot verify the desktop publisher or Node signature. Check the official installer.'
}
$version = (Get-Item -LiteralPath $desktop).VersionInfo.ProductVersion
$dsh = (Get-Content -LiteralPath $runtime -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -notmatch '^0\.3\.3(\.|$)' -or $dsh -ne '0.3.0-rc.3') {
    throw 'Unsupported build. This bridge targets TokenWorks 0.3.3 with DSH 0.3.0-rc.3.'
}
if ($bin.Contains(';') -or @(Get-ChildItem -LiteralPath $bin -Force |
        Where-Object { $_.Name -ne 'dsh.cmd' }).Count -ne 0) {
    throw 'Use a clean bin directory and a path without semicolons.'
}
$state = Join-Path (Get-Item -LiteralPath $DataRoot).FullName 'USTC-TokenWorks-for-Orca'
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.UseShellExecute = $false
$info.FileName = $node
$info.WorkingDirectory = $PSScriptRoot
$info.EnvironmentVariables['PATH'] = $bin + ';' + $env:PATH
$info.EnvironmentVariables['USTC_ORCA_NODE'] = $node
$info.EnvironmentVariables['USTC_ORCA_STATE'] = $state
$info.EnvironmentVariables['DSH_HOME'] = $state
foreach ($key in @('NODE_OPTIONS','NODE_PATH','ELECTRON_RUN_AS_NODE','USTC_ORCA_PROBE','TOKENWORKS_DESKTOP_BRIDGE_FD')) {
    $info.EnvironmentVariables.Remove($key)
}

if ($Mode -eq 'Check') {
    Write-Host "Verified TokenWorks $version and DSH $dsh. Running offline tests."
    $info.Arguments = '--test test.mjs'
} elseif ($Mode -eq 'Orca') {
    if (Get-Process -Name 'Orca' -ErrorAction SilentlyContinue) {
        throw 'Save your work and fully quit Orca, including the tray, before this mode.'
    }
    $info.FileName = (Get-Item -LiteralPath $OrcaExe).FullName
    if ([IO.Path]::GetFileName($info.FileName) -ne 'Orca.exe') { throw 'Expected Orca.exe.' }
    $info.WorkingDirectory = Split-Path -Parent $info.FileName
} else {
    $info.EnvironmentVariables['USTC_ORCA_PROBE'] = '1'
    $info.Arguments = 'check.mjs ' + $Mode.ToLowerInvariant()
}

if ($Mode -ne 'Check') {
    $null = [IO.Directory]::CreateDirectory($state)
    if ((Get-Item -LiteralPath $state).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Use a private local data directory without a junction.'
    }
}
$child = [System.Diagnostics.Process]::Start($info)
if ($Mode -ne 'Orca') {
    $child.WaitForExit()
    if ($child.ExitCode -ne 0) { throw "USTC $Mode failed ($($child.ExitCode)). See README." }
}
