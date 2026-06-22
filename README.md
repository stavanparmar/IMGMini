# IMGMini (Cross-Platform Image Optimizer)

A starter app for JPEGmini-style compression with one codebase for:
- Windows and macOS (Electron desktop)
- Android and iOS (Capacitor native shells)
- Web (Vite)

## What this starter does
- Pick single or multiple images (batch mode)
- Pick full folders recursively (folder picker or drag-and-drop)
- Compress to JPEG with two engines:
	- Desktop Electron: native `sharp` (libvips + mozjpeg)
	- Web/mobile: browser-side fallback (`browser-image-compression`)
- Compare original vs compressed size
- Show estimated visual quality (PSNR)
- Preview before/after
- Download each optimized file
- Download full batch as one ZIP
- Compare original/compressed with synchronized pan + zoom per image
- Split-slider compare mode (drag reveal between original and compressed)
- Choose export presets and formats (JPEG/WebP/AVIF)
- Auto Perceptual Mode (native desktop) that searches for the lowest acceptable quality tile-by-tile
- Resettable cumulative "Total Space Saved" counter
- Metadata policy controls (Preserve All, EXIF-only, or Strip All)
- Output destination options (ZIP download or desktop export-to-folder)

## Prerequisites
- Node.js 20+
- npm 10+

For mobile builds:
- Android Studio for Android
- Xcode + macOS for iOS

For desktop packaging in production later:
- You can add electron-builder or tauri packaging after MVP validation.

## Run locally (web)
```bash
npm install
npm run dev
```

## Run desktop (Electron)
```bash
npm install
npm run electron:dev
```

## Build web assets
```bash
npm run build
```

## Add Android/iOS targets with Capacitor
```bash
npm run build
npx cap add android
npx cap add ios
npm run cap:sync
npm run cap:open:android
npm run cap:open:ios
```

## Suggested next upgrades to approach JPEGmini quality
1. Add a Rust or C++ native optimization core (MozJPEG, libvips, AVIF/WebP pipelines).
2. Add batch compression and folder import.
3. Add quality auto-tuning based on perceptual score (SSIM/Butteraugli).
4. Add paid license logic and export presets.

## Notes
- Desktop quality path now uses native `sharp` for better results.
- Web and Capacitor mobile use browser fallback for portability.
- AVIF/WebP/JPEG are available on desktop via `sharp`; browser fallback format support depends on runtime codec support.
- Desktop native output metadata behavior is configurable via metadata policy controls.
- iOS compilation requires macOS.
