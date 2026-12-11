# ILONGOSTAN `COM PC` — Full-Screen Windows Control Hub (Leonard)

Standalone frameless full-screen Windows desktop program for **Leonard** (`@leonard`) to manage `https://ilongostan.com`.

## Contents

- `COM.exe` — Single-file portable Windows executable (double-click to launch directly in full screen).
- `COM-Unpacked\` — Complete unpacked Windows desktop program (`COM.exe`, Chromium/Electron runtime DLLs, and `resources\app\`).
- `src\` — Electron source (`main.js`, `preload.js`, `package.json`, `build_pc.ps1`).

## Keyboard Shortcuts

- `F11` — Toggle Full Screen / Windowed mode
- `Ctrl + R` or `F5` — Refresh live telemetry
- `Alt + 1` .. `Alt + 6` — Switch across Overview, Future & Safety, Performance, Tech Ops, Bookings, and Account & Security

## Rebuilding from Source

```powershell
powershell -ExecutionPolicy Bypass -File "com\COM PC\src\build_pc.ps1"
```
