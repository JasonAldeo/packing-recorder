# Builds and runs the scanner probe with the .NET Framework compiler that ships
# with Windows. No Visual Studio / npm packages required.
#
#   powershell -ExecutionPolicy Bypass -File .\run.ps1
#   powershell -ExecutionPolicy Bypass -File .\run.ps1 --seconds=5

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $root 'ScannerProbe.cs'
$exe = Join-Path $root 'ScannerProbe.exe'

if (-not (Test-Path $csc)) {
    throw "csc.exe not found at $csc"
}

$needBuild = -not (Test-Path $exe)
if (-not $needBuild) {
    $needBuild = (Get-Item $source).LastWriteTime -gt (Get-Item $exe).LastWriteTime
}

if ($needBuild) {
    Write-Host 'Compiling ScannerProbe.exe ...'
    & $csc /nologo /target:exe /platform:x64 "/out:$exe" $source
    if ($LASTEXITCODE -ne 0) { throw "Compilation failed ($LASTEXITCODE)" }
}

Push-Location $root
try {
    & $exe @args
} finally {
    Pop-Location
}
