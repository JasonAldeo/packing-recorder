# Builds ScannerBridge.exe with the .NET Framework compiler that ships with Windows.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $root 'ScannerBridge.cs'
$assemblyInfo = Join-Path $root 'AssemblyInfo.cs'
$icon = Join-Path (Split-Path -Parent $root) 'icon.ico'
$exe = Join-Path $root 'ScannerBridge.exe'

if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }

$needBuild = -not (Test-Path $exe)
if (-not $needBuild) {
    $needBuild = (Get-Item $source).LastWriteTime -gt (Get-Item $exe).LastWriteTime -or
                 (Get-Item $assemblyInfo).LastWriteTime -gt (Get-Item $exe).LastWriteTime
}

if (-not $needBuild) {
    Write-Host "ScannerBridge.exe is up to date"
    exit 0
}

$cscArgs = @('/nologo', '/target:exe', '/platform:x64', "/out:$exe", $source, $assemblyInfo)
if (Test-Path $icon) { $cscArgs += "/win32icon:$icon" }

& $csc $cscArgs
if ($LASTEXITCODE -ne 0) { throw "ScannerBridge build failed ($LASTEXITCODE)" }
Write-Host "Built $exe"
