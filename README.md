<p align="center">
  <a href="https://poke-3d-city.vercel.app">
    <img src="./apps/web/public/assets/team-style/logo.webp" alt="POKE-3D-CITY" width="460" />
  </a>
</p>

<p align="center">
  <a href="https://poke-3d-city.vercel.app">
    <img src="./assets/showcase.webp" alt="POKE-3D-CITY 3D gameplay showcase across Valencia, Asturias, Taichung, and San Francisco" width="800" />
  </a>
</p>

<p align="center">
  <strong><a href="https://poke-3d-city.vercel.app">▶ Play Live at poke-3d-city.vercel.app</a></strong>
</p>

# POKE-3D-CITY

A browser-based 3D cities showcase built on a stripped Pokémon HeartGold WebAssembly core and a modern Three.js WebGPU renderer. Explore four playable 3D regions across desktop and mobile with 6 classic selectable characters, regional soundtracks, interactive NPCs, and bilingual (EN/ES) dialogue.

## Features

- **4 Explorable 3D Cities:**
  - **Valencia** (Spain)
  - **Asturias** (6 interconnected zones: Oviedo, Covadonga, Picos de Europa, Pozu Sotón, Galería 7, and El Musel)
  - **Taichung** (Taiwan, with explorable interiors)
  - **San Francisco** (USA)
- **6 Classic Selectable Characters:** Instant live avatar switching with zero reloads.
- **Mobile & Desktop First:** Full-screen WebGPU 3D canvas, 1-finger camera orbit, 2-finger pinch zoom, tap-to-walk and keyboard controls, an interactive 4-step controls tutorial, and EN/ES localization auto-detected from browser language.
- **Original Regional Soundtracks:** 4 seamless looping Pokémon DS-style compressed AAC themes tailored per region (Valencian *fallera*, moody rainy Asturias, Chinese/Taiwanese Taichung, and techie San Francisco).
- **Ultra-Slim Footprint:** Stripped single-thread bare-bones WebAssembly core (`583 KiB` Brotli), binary-packed 3D models (`.hgm`) and maps (`.hgm-map`), with a ~2.2 MB fresh mobile load.

## Quick Start & Static Build

### Requirements

- Node.js 20 or newer

### Local Development

Install web dependencies and start the local server:

```bash
npm --prefix apps/web install && npm start
```

Open `http://127.0.0.1:8811/` in a modern desktop or mobile browser. To customize the bind address or port:

```bash
PORT=9000 HOST=0.0.0.0 npm start
```

### Static Production Build

Build a self-contained static bundle into `dist/` for Vercel or any static host that supports cross-origin isolation:

```bash
npm run build
```

> **Cross-origin isolation required:** The WebAssembly core uses `SharedArrayBuffer`, so static hosts must serve `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers (preconfigured in [`vercel.json`](vercel.json) alongside immutable caching and binary MIME types).

## Controls

### Mobile & Touch

- **Move:** Tap anywhere on the ground to walk or run there
- **Talk / Interact:** Tap NPCs, signs, or doors, and tap to advance dialogue
- **Camera Orbit:** Drag with 1 finger
- **Zoom:** Pinch with 2 fingers
- **Center Camera:** Tap the **Center Camera** icon in the top-right HUD
- **Cities, Character & Settings:** Use the floating top HUD bar

### Desktop (Keyboard & Mouse)

- **Move:** `WASD`, Arrow keys, or left-click on the ground
- **Talk / Interact:** `Space`, `Enter`, or `X` (`Shift` or `Z` to run / cancel)
- **Camera Orbit:** Right-click and drag
- **Zoom:** Mouse wheel, trackpad pinch, or `+` / `-`
- **Center Camera:** `C`, `0`, or the top-right **Center Camera** icon
- **Customize:** Rebind keys or replay the 4-step controls guide anytime in **Settings**

## Repository Layout

- `apps/web/`: Standalone local Node HTTP server (`serve.mjs`), `esbuild` bundler and content-hashed asset pipeline (`ui-build.mjs`, `static-release.mjs`), static build script (`build-static.mjs`), and browser application (`public/`).
- `runtime/native/`: Prebuilt WebAssembly core (`build/`) and Brotli-compressed world and 3D asset bundles (`data/`). See [`runtime/README.md`](runtime/README.md).
- `vercel.json`: Static build configuration, MIME types, cache rules, and COOP/COEP headers for Vercel deployment.

## Reference Repositories & Credits

| Project | Role | License |
| --- | --- | --- |
| [`pret/pokeheartgold`](https://github.com/pret/pokeheartgold) | Pokémon HeartGold decompilation, stripped and compiled to WebAssembly | — |
| [`melonDS-emu/melonDS`](https://github.com/melonDS-emu/melonDS) | Vendored 2D/3D GPU and SPU HAL subset | `GPL-3.0-or-later` |
| [`TASEmulators/desmume`](https://github.com/TASEmulators/desmume) | ARM7 BIOS pitch and volume lookup tables | `GPL-2.0-or-later` |
| [`emscripten-core/emscripten`](https://github.com/emscripten-core/emscripten) | C/C++ to WebAssembly toolchain | — |
| [`mrdoob/three.js`](https://github.com/mrdoob/three.js) | WebGPU 3D rendering engine (`three/webgpu`) | `MIT` |
| [`evanw/esbuild`](https://github.com/evanw/esbuild) | JS/CSS bundler and content-hashed asset pipeline | `MIT` |
| [`i18next/i18next`](https://github.com/i18next/i18next) | EN/ES localization | `MIT` |
| **Pixelify Sans & IBM Plex Mono** | Bundled UI fonts (see [`apps/web/public/ui/fonts/README.md`](apps/web/public/ui/fonts/README.md)) | `SIL OFL 1.1` |
