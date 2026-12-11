$ErrorActionPreference = 'Stop'

$SrcDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PcDir = Split-Path -Parent $SrcDir
$ComRoot = Split-Path -Parent $PcDir
$SourceUiDir = Join-Path $ComRoot 'ui'
$TargetUiDir = Join-Path $SrcDir 'ui'
$AssetsDir = Join-Path $ComRoot 'assets'
$DistDir = Join-Path $SrcDir 'dist'
$UnpackedDest = Join-Path $PcDir 'COM-Unpacked'
$ExeDest = Join-Path $PcDir 'COM.exe'
$CscExe = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path $CscExe)) {
  throw "Required .NET C# compiler missing at $CscExe"
}

Get-Process COM -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 500

Write-Host "=== 1. Syncing shared UI and COM icons into COM PC\src ==="
if (Test-Path $TargetUiDir) { Remove-Item $TargetUiDir -Recurse -Force }
Copy-Item $SourceUiDir $TargetUiDir -Recurse -Force
$IconIco = Join-Path $SrcDir 'icon.ico'
$IconPng = Join-Path $SrcDir 'icon.png'
Copy-Item (Join-Path $AssetsDir 'com.ico') $IconIco -Force
Copy-Item (Join-Path $AssetsDir 'com-512.png') $IconPng -Force

$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'

Push-Location $SrcDir
try {
  if (-not (Test-Path (Join-Path $SrcDir 'node_modules\electron'))) {
    Write-Host "=== 2. Installing Electron + electron-builder dependencies ==="
    npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE" }
  } else {
    Write-Host "=== 2. Electron + electron-builder already installed ==="
  }

  if (Test-Path $DistDir) { Remove-Item $DistDir -Recurse -Force }

  Write-Host "=== 3. Packaging COM-Unpacked via electron-builder (dir) ==="
  npx electron-builder --win dir
  if ($LASTEXITCODE -ne 0) {
    throw "electron-builder failed with exit code $LASTEXITCODE"
  }
} finally {
  Pop-Location
}

$BuiltUnpacked = Join-Path $DistDir 'win-unpacked'
if (-not (Test-Path (Join-Path $BuiltUnpacked 'COM.exe'))) {
  throw "Expected unpacked COM.exe not found at $BuiltUnpacked"
}

Write-Host "=== 4. Trimming unused locales & licenses and publishing COM-Unpacked\ ==="
$LocalesDir = Join-Path $BuiltUnpacked 'locales'
if (Test-Path $LocalesDir) {
  Get-ChildItem $LocalesDir -File | Where-Object { $_.Name -notin @('en-US.pak', 'en-GB.pak') } | Remove-Item -Force
}
$LicFile = Join-Path $BuiltUnpacked 'LICENSES.chromium.html'
if (Test-Path $LicFile) { Remove-Item $LicFile -Force }

if (Test-Path $UnpackedDest) { Remove-Item $UnpackedDest -Recurse -Force }
Copy-Item $BuiltUnpacked $UnpackedDest -Recurse -Force

Write-Host "=== 5. Building instant self-contained COM.exe launcher + overlay ==="
$StubExe = Join-Path $DistDir 'ComLauncherStub.exe'
$LauncherCs = Join-Path $SrcDir 'ComLauncher.cs'
& $CscExe /nologo /optimize+ /target:winexe /platform:x64 "/win32icon:$IconIco" /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll "/out:$StubExe" "$LauncherCs"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $StubExe)) {
  throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$RuntimeZip = Join-Path $DistDir 'com-runtime.zip'
if (Test-Path $RuntimeZip) { Remove-Item $RuntimeZip -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($UnpackedDest, $RuntimeZip, [System.IO.Compression.CompressionLevel]::Fastest, $false)

if (Test-Path $ExeDest) { Remove-Item $ExeDest -Force }
$outStream = [System.IO.File]::Create($ExeDest)
try {
  $stubStream = [System.IO.File]::OpenRead($StubExe)
  try { $stubStream.CopyTo($outStream, 131072) } finally { $stubStream.Dispose() }

  $zipOffset = [int64]$outStream.Position
  $zipStream = [System.IO.File]::OpenRead($RuntimeZip)
  try { $zipStream.CopyTo($outStream, 131072) } finally { $zipStream.Dispose() }

  $offsetBytes = [System.BitConverter]::GetBytes($zipOffset)
  $magicBytes = [System.Text.Encoding]::ASCII.GetBytes("ILOCOM2`0")
  $outStream.Write($offsetBytes, 0, 8)
  $outStream.Write($magicBytes, 0, 8)
} finally {
  $outStream.Dispose()
}

Remove-Item $RuntimeZip -Force -ErrorAction SilentlyContinue

function Invoke-Selftest([string]$ExePath, [string]$Label) {
  $tmpJson = Join-Path $env:TEMP ("com_selftest_" + [guid]::NewGuid().ToString('N') + ".json")
  try {
    $t0 = Get-Date
    $proc = Start-Process -FilePath $ExePath -ArgumentList '--selftest', "--selftest-out=$tmpJson" -Wait -PassThru
    $elapsed = [math]::Round(((Get-Date) - $t0).TotalSeconds, 2)
    if ($proc.ExitCode -ne 0) {
      throw "$Label selftest exited with code $($proc.ExitCode)"
    }
    if (-not (Test-Path $tmpJson)) {
      throw "$Label selftest did not write report file $tmpJson"
    }
    $reportRaw = Get-Content $tmpJson -Raw
    $report = $reportRaw | ConvertFrom-Json
    if (-not $report.ok) {
      throw "$Label selftest reported ok=false: $reportRaw"
    }
    Write-Host "$Label selftest PASSED in ${elapsed}s: $reportRaw"
  } finally {
    if (Test-Path $tmpJson) { Remove-Item $tmpJson -Force -ErrorAction SilentlyContinue }
  }
}

Write-Host "=== 6. Running --selftest on COM-Unpacked\COM.exe ==="
Invoke-Selftest (Join-Path $UnpackedDest 'COM.exe') 'COM-Unpacked'

Write-Host "=== 7. Running --selftest on COM PC\COM.exe (adjacent fast mode) ==="
Invoke-Selftest $ExeDest 'COM.exe (adjacent)'

Write-Host "=== 8. Running --selftest on isolated standalone copy of COM.exe ==="
$StandaloneTmp = Join-Path $env:TEMP ("com_standalone_" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $StandaloneTmp | Out-Null
try {
  $StandaloneExe = Join-Path $StandaloneTmp 'COM.exe'
  Copy-Item $ExeDest $StandaloneExe -Force
  Invoke-Selftest $StandaloneExe 'COM.exe (standalone 1st extract)'
  Invoke-Selftest $StandaloneExe 'COM.exe (standalone 2nd cached)'
} finally {
  Remove-Item $StandaloneTmp -Recurse -Force -ErrorAction SilentlyContinue
  $RtCache = Join-Path $env:LOCALAPPDATA 'ILONGOSTAN-COM-Runtime'
  if (Test-Path $RtCache) { Remove-Item $RtCache -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Output "COM_PC_BUILT_OK :: $ExeDest ($((Get-Item $ExeDest).Length) bytes) + $UnpackedDest"
