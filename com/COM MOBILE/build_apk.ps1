$ErrorActionPreference = 'Stop'

$MobileDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ComRoot = Split-Path -Parent $MobileDir
$UiDir = Join-Path $ComRoot 'ui'
$BuildDir = Join-Path $MobileDir 'build'

$SdkDir = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$BuildTools = Join-Path $SdkDir 'build-tools\35.0.1'
$PlatformJar = Join-Path $SdkDir 'platforms\android-35\android.jar'
$JdkRoot = 'C:\Users\MKT\.gradle\jdks\temurin-21\jdk-21.0.13.1+2'
$JdkBin = Join-Path $JdkRoot 'bin'
$env:JAVA_HOME = $JdkRoot
$env:PATH = "$JdkBin;$env:PATH"

$Aapt2 = Join-Path $BuildTools 'aapt2.exe'
$D8 = Join-Path $BuildTools 'd8.bat'
$Zipalign = Join-Path $BuildTools 'zipalign.exe'
$Apksigner = Join-Path $BuildTools 'apksigner.bat'
$Javac = Join-Path $JdkBin 'javac.exe'
$Keytool = Join-Path $JdkBin 'keytool.exe'

foreach ($tool in @($Aapt2, $D8, $Zipalign, $Apksigner, $PlatformJar, $Javac, $Keytool)) {
  if (-not (Test-Path $tool)) {
    throw "Required Android/Java tool missing: $tool"
  }
}

if (Test-Path $BuildDir) { Remove-Item $BuildDir -Recurse -Force }
New-Item -ItemType Directory -Force $BuildDir,(Join-Path $BuildDir 'compiled'),(Join-Path $BuildDir 'gen'),(Join-Path $BuildDir 'classes'),(Join-Path $BuildDir 'dex') | Out-Null

# 1. Reuse preserved release signing keystore (generate only if missing)
$Keystore = Join-Path $MobileDir 'com-release.keystore'
$KsPass = 'ilongostan-com-2026'
if (-not (Test-Path $Keystore)) {
  & $Keytool -genkeypair -v -keystore $Keystore -storepass $KsPass -keypass $KsPass -alias comkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=ILONGOSTAN COM,O=ILONGOSTAN LODGE,L=Dodoma,C=TZ"
  if ($LASTEXITCODE -ne 0) { throw "keytool failed" }
}

# 2. Compile resources via aapt2
& $Aapt2 compile --dir (Join-Path $MobileDir 'res') -o (Join-Path $BuildDir 'res.zip')
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

# 3. Link base APK + bundle com/ui assets + generate R.java
$UnalignedApk = Join-Path $BuildDir 'app-unaligned.apk'
& $Aapt2 link `
  -o $UnalignedApk `
  --manifest (Join-Path $MobileDir 'AndroidManifest.xml') `
  -I $PlatformJar `
  -A $UiDir `
  --java (Join-Path $BuildDir 'gen') `
  (Join-Path $BuildDir 'res.zip')
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

# 4. Compile Java sources (Java 8 compatibility for Android DEX)
$JavaFiles = @(Get-ChildItem (Join-Path $BuildDir 'gen'), (Join-Path $MobileDir 'src') -Filter '*.java' -Recurse | ForEach-Object { $_.FullName })
& $Javac --release 8 -classpath $PlatformJar -d (Join-Path $BuildDir 'classes') @JavaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

# 5. Convert .class files to classes.dex via d8
$ClassFiles = @(Get-ChildItem (Join-Path $BuildDir 'classes') -Filter '*.class' -Recurse | ForEach-Object { $_.FullName })
& $D8 --lib $PlatformJar --min-api 24 --output (Join-Path $BuildDir 'dex') @ClassFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

# 6. Inject classes.dex cleanly into the APK zip
$DexZip = Join-Path $BuildDir 'apk-with-dex.zip'
Copy-Item $UnalignedApk $DexZip -Force
$PyInject = @"
import zipfile, sys
with zipfile.ZipFile(sys.argv[1], 'a', compression=zipfile.ZIP_DEFLATED) as zf:
    zf.write(sys.argv[2], 'classes.dex')
"@
python -c $PyInject $DexZip (Join-Path $BuildDir 'dex\classes.dex')
if ($LASTEXITCODE -ne 0) { throw "dex injection failed" }

# 7. Align & Sign into com\COM MOBILE\COM.apk
$AlignedApk = Join-Path $BuildDir 'app-aligned.apk'
& $Zipalign -f 4 $DexZip $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

$FinalApk = Join-Path $MobileDir 'COM.apk'
$IdsigFile = "$FinalApk.idsig"
if (Test-Path $FinalApk) { Remove-Item $FinalApk -Force }
if (Test-Path $IdsigFile) { Remove-Item $IdsigFile -Force }

& $Apksigner sign --ks $Keystore --ks-pass "pass:$KsPass" --ks-key-alias comkey --key-pass "pass:$KsPass" --out $FinalApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw "apksigner failed" }

& $Apksigner verify --verbose $FinalApk
if ($LASTEXITCODE -ne 0) { throw "apksigner verify failed" }

if (Test-Path $IdsigFile) { Remove-Item $IdsigFile -Force }

Write-Output "APK_BUILT_OK :: $FinalApk :: $((Get-Item $FinalApk).Length) bytes"
