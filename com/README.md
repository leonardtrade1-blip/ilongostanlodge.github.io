# ILONGOSTAN `COM` — Website Control Panel & Technical Hub (Leonard)

`com/` houses the grouped cross-platform full-screen administrative control programs for **Leonard** (`@leonard`) to manage `https://ilongostan.com`.

## Directory Structure

```text
com/
├── COM PC/
│   ├── COM.exe               # Standalone single-file portable full-screen Windows desktop program
│   ├── COM-Unpacked/         # Unpacked full-screen Windows desktop program (COM.exe + DLLs + resources/app)
│   ├── src/                  # Electron main, preload, package.json & build_pc.ps1
│   └── README.md
├── COM MOBILE/
│   ├── COM.apk               # Signed full-screen Android mobile app (package: com.ilongostan.com v2.0.0)
│   ├── AndroidManifest.xml
│   ├── src/                  # Full-screen immersive Java WebView host + async HTTP/probe bridge
│   ├── res/                  # Adaptive launcher icons, dark immersive styles & network security config
│   └── build_apk.ps1         # JDK 21 + Android SDK 35 builder -> COM MOBILE/COM.apk
├── ui/
│   ├── index.html            # Shared Leonard Owner Command Center markup
│   ├── com.css               # Full-screen obsidian & gold styling (desktop frameless + mobile edge-to-edge)
│   ├── com.js                # Control logic across all modes & sections
│   └── fonts/                # Offline self-hosted Cinzel, Playfair Display, and Inter WOFF2 webfonts
├── assets/
│   ├── generate_icons.py
│   ├── com.ico
│   └── com-512.png
└── CREDENTIALS.txt           # Local-only Owner credentials for Leonard (gitignored)
```

## Owner Account & Capabilities

- **Owner Account:** `Leonard` (`@leonard`, full access to all modes and all 6 sections)
- **Sections:** Overview, Future & Safety, Performance, Tech Ops, Bookings, Account & Security

## Building from Source

- **COM PC (Portable `.exe` + Unpacked):** `powershell -ExecutionPolicy Bypass -File "com\COM PC\src\build_pc.ps1"`
- **COM MOBILE (`COM.apk`):** `powershell -ExecutionPolicy Bypass -File "com\COM MOBILE\build_apk.ps1"`
