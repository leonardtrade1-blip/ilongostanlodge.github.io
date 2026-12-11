# ILONGOSTAN `COM MOBILE` — Full-Screen Android Control App (Leonard)

Signed, zipaligned, immersive full-screen Android application (`com.ilongostan.com`, v2.0.0) for **Leonard** (`@leonard`) to manage `https://ilongostan.com`.

## Contents

- `COM.apk` — Signed Android release package (install directly on Android 7.0+ / API 24–35).
- `AndroidManifest.xml`, `res/`, `src/` — Full-screen immersive Android WebView shell with virtual HTTPS origin (`https://com.ilongostan.local/`), display cutout safe-area CSS bridging, and non-blocking parallel native HTTP & route-probing bridge.
- `build_apk.ps1` — Builds and verifies `COM MOBILE\COM.apk` using JDK 21 + Android SDK 35.

## Rebuilding from Source

```powershell
powershell -ExecutionPolicy Bypass -File "com\COM MOBILE\build_apk.ps1"
```
