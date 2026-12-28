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
# Chinese strings as Unicode code points for Windows PowerShell 5.1 on any locale.
$product = -join [char[]](0x8bcd,0x5143,0x5de5,0x574a)
$school = -join [char[]](0x4e2d,0x56fd,0x79d1,0x5b66,0x6280,0x672f,0x5927,0x5b66)
$desktop = Join-Path $root ($product + '.exe')
foreach ($file in @($desktop, $node, (Join-Path $bin 'dsh.cmd'))) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        throw 'Incomplete installation. Select the installed TokenWorks folder.'
    }
}
$signature = Get-AuthenticodeSignature -LiteralPath $desktop
$nodeSignature = Get-AuthenticodeSignature -LiteralPath $node
if ($signature.Status -ne 'Valid' -or
    $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne $school -or
    $nodeSignature.Status -ne 'Valid' -or
    $nodeSignature.SignerCertificate.GetNameInfo('SimpleName', $false) -ne 'OpenJS Foundation') {
    throw 'Cannot verify the desktop publisher or Node signature. Check the official installer.'
}
$version = (Get-Item -LiteralPath $desktop).VersionInfo.ProductVersion
# Pin the two executables from the signed Windows x64 installers before
# starting Node. runtime.mjs also binds the archive to this desktop build.
$desktopHashes = @{
    '0.3.3.1106' = '62b7f0202bc7bf0118d4fdf0c9b0e3f43504b74eb3bdc34f02182eab35737e3e'
    '0.3.4.1210' = 'dfba156e8b2d80a55b4556dc76d806544362b16da27aa1c00c68a5012af57f00'
}
if (-not $desktopHashes.ContainsKey($version) -or (Get-Item -LiteralPath $node).VersionInfo.ProductVersion -ne '24.24.0') {
    throw 'Unsupported build. See README for the supported Windows x64 builds.'
}
if ((Get-FileHash -LiteralPath $desktop -Algorithm SHA256).Hash -ne $desktopHashes[$version] -or
    (Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ne '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e') {
    throw 'Executable hash mismatch. Check the official installer.'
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
$info.EnvironmentVariables['USTC_ORCA_BUILD'] = $version
$info.EnvironmentVariables['USTC_ORCA_STATE'] = $state
$info.EnvironmentVariables['DSH_HOME'] = $state
foreach ($key in @('NODE_OPTIONS','NODE_PATH','NODE_COMPILE_CACHE','ELECTRON_RUN_AS_NODE','USTC_ORCA_PROBE','TOKENWORKS_DESKTOP_BRIDGE_FD')) {
    $info.EnvironmentVariables.Remove($key)
}

if ($Mode -eq 'Orca' -and (Get-Process -Name 'Orca' -ErrorAction SilentlyContinue)) {
    throw 'Save your work and fully quit Orca, including the tray, before this mode.'
}
if ($Mode -ne 'Check') {
    $null = [IO.Directory]::CreateDirectory($state)
}
if ((Test-Path -LiteralPath $state) -and
    ((Get-Item -LiteralPath $state).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use a private local data directory without a junction.'
}
$info.Arguments = 'runtime.mjs ' + $Mode.ToLowerInvariant()
$info.EnvironmentVariables['UV_THREADPOOL_SIZE'] = '12'
$prepare = [System.Diagnostics.Process]::Start($info)
$info.EnvironmentVariables.Remove('UV_THREADPOOL_SIZE')
if ($env:UV_THREADPOOL_SIZE) { $info.EnvironmentVariables['UV_THREADPOOL_SIZE'] = $env:UV_THREADPOOL_SIZE }
$prepare.WaitForExit()
if ($prepare.ExitCode -ne 0) { throw 'Cannot verify the DSH archive or local copy. See README.' }

if ($Mode -eq 'Check') {
    Write-Host "Verified TokenWorks $version. Running offline tests."
    $info.Arguments = '--test test.mjs'
} elseif ($Mode -eq 'Orca') {
    if (Get-Process -Name 'Orca' -ErrorAction SilentlyContinue) { throw 'Orca is already running.' }
    $info.Arguments = ''
    $info.FileName = (Get-Item -LiteralPath $OrcaExe).FullName
    if ([IO.Path]::GetFileName($info.FileName) -ne 'Orca.exe') { throw 'Expected Orca.exe.' }
    $info.WorkingDirectory = Split-Path -Parent $info.FileName
} else {
    $info.EnvironmentVariables['USTC_ORCA_PROBE'] = '1'
    $info.Arguments = 'check.mjs ' + $Mode.ToLowerInvariant()
}

$child = [System.Diagnostics.Process]::Start($info)
if ($Mode -ne 'Orca') {
    $child.WaitForExit()
    if ($child.ExitCode -ne 0) { throw "USTC $Mode failed ($($child.ExitCode)). See README." }
}
