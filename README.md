# Quranify — Quran Player, Recitation & Radio

A Chrome extension (Manifest V3) for listening to the Quran: 70+ reciters (120 recitations, including Makkah & Madinah Taraweeh archives), live Cairo Quran radio, verse translations, and background playback that keeps going while you browse.

**Version:** 2.4.2

---

## Features

- **70+ reciters / 120 recitations**: streamed from Quran.com's audio library (plus a few hand-picked CDN sets). Surahs a reciter has no audio for are greyed out in the pickers and skipped by next/previous/auto-advance.
- **Live radio**: the continuous Cairo Quran radio stream, with a seamless hand-off to a fresh connection before the relay's ~2-minute cut.
- **Resume where you left off**: pause for as long as you like; play picks up at the same spot, even after Chrome has closed the audio document.
- **Verse card with translations**: highlights the current ayah for the reciters that have timing data (15 of them), in Arabic plus English/Urdu/French translations.
- **My Telawat**: upload your own MP3 recitations (stored in IndexedDB).
- **Playlists & Favorites**: Favorites is a built-in pinned list.
- **Sleep timer**: stop after N minutes or at the end of the current surah.
- **Autoplay / shuffle / repeat**: continues after the popup closes.
- **Listening streak**, a Friday Al-Kahf card, and a quiet rate-us card for engaged listeners.
- **Global shortcuts and OS media controls**: volume keys, hardware play/pause/next/previous.
- **Dark & light themes**, 5 accent colours, and 4 UI languages (English, Arabic, Urdu, French).

---

## Architecture

```
popup.html / popup.js  ──(sendCmd)──▶  background.js  ──▶  offscreen.html / offscreen.js
        ▲                                    ▲                          │
        │                       (snapshot + persisted track)            │
        └──────(onMessage: 'playback')───────┴──(report: time/state)───┘
```

| Layer | File | Role |
|-------|------|------|
| UI | `popup.js` / `popup.html` | All screens and interactions; never touches `<audio>` directly |
| Orchestrator | `background.js` | Owns playback state, settings, the sleep alarm, shuffle order, and the persisted current track |
| Audio | `offscreen.js` / `offscreen.html` | Hosts `<audio>`; survives popup close; retries network blips; reloads the track when Chrome recreated the document |
| Catalogue | `catalog.js` | Which surahs each reciter has no audio for (shared by popup and background) |
| Storage | `telawat-db.js` | IndexedDB wrapper for uploaded recitations |
| i18n | `i18n.js`, `_locales/` | UI strings in 4 languages; store name/description per locale |
| Boot | `theme-boot.js` | Paints the last theme colour before first paint (no dark flash on the light theme) |

Audio runs in an [offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen) so playback continues when the popup closes. Chrome closes an `AUDIO_PLAYBACK` offscreen document after 30 s without audio, and the service worker after ~30 s idle. That is why `background.js` persists the current track and attaches it as `source` to resume, seek and skip commands.

---

## File structure

```
manifest.json          Extension config (MV3, permissions, CSP, commands)
background.js          Service worker: playback orchestration, alarms, persisted track
popup.html             Popup shell (384×600 px) + CSS
popup.js               UI logic (~290 KB, all screens)
theme-boot.js          Pre-paint theme background
offscreen.html/.js     Audio player (load, play, seek, retry, live-radio hand-off)
catalog.js             Surah-availability table (generated, see below)
telawat-db.js          IndexedDB helpers for uploaded audio blobs
i18n.js                Localisation strings (EN / AR / UR / FR)
_locales/              Store name/description per language
fonts/                 Bundled WOFF2 fonts (Poppins, Noto Sans Arabic, Amiri)
icons/                 Extension icons (16–128 px PNG)
vendor/                Ko-fi widget (local copy)
test/                  Node tests + catalogue checker (not shipped)
pack.ps1               Builds the store zip (not shipped)
store-listings.md      Web Store listing copy per language (not shipped)
```

---

## Permissions

| Permission | Why |
|------------|-----|
| `storage` | Settings, recents, playlists, the current track |
| `unlimitedStorage` | IndexedDB audio blobs for My Telawat |
| `offscreen` | Background audio playback |
| `alarms` | Sleep timer |

**External hosts (CSP):** `api.quran.com`, `*.quranicaudio.com`, `quran.yousefheiba.com` (radio relay), `*.mp3quran.net`.

---

## Development

No build step: plain JavaScript, no npm dependencies.

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select this folder.
2. After editing, click the extension's **reload** button. Reopening the popup alone does *not* restart the background service worker.

### Tests (Node 18+)

```
node test/smoke.js         background + offscreen logic (VM, stubbed chrome/audio/fetch)
node test/boot.js          boots popup.js in a DOM shim; every screen × 4 languages × 2 themes
node test/catalog-check.js checks Quran.com for new/closed surah gaps (network)
```

Run `node test/catalog-check.js --write` to regenerate `catalog.js` when Quran.com's catalogue changes. Add `--overrides` to also probe every hand-built URL in `offscreen.js`.

### Packaging

```
pwsh -File pack.ps1        runs the tests, then writes dist/quranify-v<version>.zip
```

The zip is built from an allowlist of runtime files only, so tests, docs and the packaging script never ship.

---

## License

Private / All rights reserved.
