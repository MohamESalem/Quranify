# Quranify — Quran Player, Recitation & Radio

A Chrome extension (Manifest V3) for listening to Quran with 40+ reciters, live radio, verse translations, and uninterrupted background playback while browsing.

**Version:** 1.4.0

---

## Features

- **40+ Reciters** — stream recitations from Quran.com's audio library
- **Live Radio** — continuous Cairo Quran radio stream
- **Verse Sync** — highlights the current ayah in real time during playback
- **Verse Translations** — side-by-side translations in multiple languages
- **My Telawat** — upload your own MP3 recitations (stored in IndexedDB, no size limit)
- **Playlists** — create local playlists; Favorites is a built-in pinned list
- **Sleep Timer** — stop after N minutes or at the end of the current surah
- **Autoplay / Shuffle / Repeat** — continues playing after the popup closes
- **Dark & Light Themes** — toggle in settings
- **4 UI Languages** — English, Arabic, Urdu, French

---

## Architecture

```
popup.html / popup.js  ──(sendCmd)──▶  background.js  ──▶  offscreen.html / offscreen.js
        ▲                                    ▲                          │
        │                          (snapshot cache)                     │
        └──────(onMessage: 'playback')───────┴──(report: time/state)───┘
```

| Layer | File | Role |
|-------|------|------|
| UI | `popup.js` / `popup.html` | All screens, user interactions; never touches `<audio>` directly |
| Orchestrator | `background.js` | Owns playback state, settings, alarms, shuffle order |
| Audio | `offscreen.js` / `offscreen.html` | Hosts `<audio>`; survives popup close; auto-retries on network failure |
| Storage | `telawat-db.js` | IndexedDB wrapper for user-uploaded recitations |
| i18n | `i18n.js` | UI strings and reciter names in 4 languages |

Audio runs in an [offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen) so playback is uninterrupted when the popup closes.

---

## File Structure

```
manifest.json          Extension config (MV3, permissions, host rules)
background.js          Service worker — playback orchestration & alarms
popup.html             Popup shell (384×560 px)
popup.js               UI logic (~210 KB, all screens)
offscreen.html         Minimal host for the audio element
offscreen.js           Audio player (load, play, seek, retry, live streams)
telawat-db.js          IndexedDB helpers for uploaded audio blobs
i18n.js                Localisation strings (EN / AR / UR / FR)
fonts/                 Bundled WOFF2 fonts (Poppins, Noto Naskh Arabic, Amiri)
icons/                 Extension icons (16–128 px PNG)
vendor/                Ko-fi widget
```

---

## Permissions

| Permission | Why |
|------------|-----|
| `storage` | Settings, recents, playlists |
| `unlimitedStorage` | IndexedDB audio blobs for My Telawat |
| `offscreen` | Background audio playback |
| `alarms` | Sleep timer |

**External hosts:** `quran.com`, `quranicaudio.com`, `quran.yousefheiba.com`, `mp3quran.net`

---

## Development

No build system — plain ES6, no npm dependencies.

1. Clone / download the repo.
2. Open `chrome://extensions`, enable **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Edit any file and click the reload button on the extensions page to apply changes.

---

## License

Private / All rights reserved.
