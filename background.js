/* Service worker: owns the single source of audio truth.
 *
 * The actual <audio> element lives in an offscreen document (offscreen.html), which
 * keeps playing after the popup closes. The popup never touches audio directly — it
 * sends commands here ({type:'cmd', ...}) and reads the latest playback snapshot.
 * The offscreen doc reports playback events back here ({type:'evt', ...}); we cache
 * the latest snapshot and rebroadcast it so any open popup updates in place.
 *
 * Message channels:
 *   popup  -> bg : {to:'bg', cmd, ...}            (play/toggle/seek/skip/...)
 *   popup  -> bg : {to:'bg', cmd:'getState'}      -> resolves with the snapshot
 *   off    -> bg : {to:'bg', evt, snapshot}       (time/duration/play/pause/ended)
 *   bg     -> *  : {channel:'playback', snapshot} (broadcast; popup listens)
 *
 * Two Chrome lifetimes shape this file. The worker is killed ~30 s after its last
 * event, and the AUDIO_PLAYBACK offscreen document is closed after 30 s without
 * audio — so after any longer pause BOTH are gone. The current track (reciter,
 * surah, position, playlist) is therefore persisted, restored on a cold start, and
 * attached as `source` to resume/toggle/seek/skip so a fresh offscreen document can
 * reload it at the saved position instead of ignoring the command. */

// Shared surah-availability table (QuranCatalog) — also loaded by the popup.
try { importScripts('catalog.js'); } catch (_) { /* tests / unavailable: everything counts as available */ }
function surahAvailable(reciterId, surahNum) {
  const cat = typeof self !== 'undefined' && self.QuranCatalog;
  return !cat || cat.surahAvailable(reciterId, surahNum);
}

const OFFSCREEN_URL = 'offscreen.html';

// Latest playback snapshot (mirrors the offscreen <audio>).
let snapshot = {
  reciterId: 7, surahNum: '1',
  playing: false, elapsed: 0, duration: 0,
  curAyahKey: null, // verse_key of the currently-sounding ayah, e.g. "112:1"
  status: 'idle',   // idle | loading | ready | error
  isLive: false,    // true while the continuous live radio stream is playing
  // Monotonic id of the source-change command that produced this snapshot. The
  // popup stamps each play/radio/nav command with an incrementing id and ignores
  // any snapshot carrying an older one — so a late in-flight 'time' report from the
  // PREVIOUS source (e.g. the radio's frequent timeupdate) can't flip the UI back.
  // Persisted with the track, so a restarted worker never restarts the count at 0.
  reqId: 0,
  volume: 1,      // playback volume 0..1 — owned HERE (persisted), mirrored to the popup
  prevVolume: 1,  // last non-zero volume, so unmute restores where the user was
  hasTrack: false,  // a source has been started (or restored) — resume has something to reload
  restored: false,  // snapshot came from storage on a cold start, not from live audio
  errorKind: null,  // 'missing' (file not on the server) | 'network' — set with status 'error'
  sleepMin: undefined, // sleep timer choice: 0 off, -1 end of surah, >0 minutes (undefined = unknown)
  stationId: null,  // the live radio station (catalog.js STATIONS id) — set with isLive
  resumedAt: 0      // >0: this track was started at a remembered position (seconds), not 0:00
};

// Favorites-playlist mode. When the user hits "Play all" on a list, the popup
// sends an ordered list of {reciterId, surahNum} pairs. While a playlist is
// active, auto-advance/next/prev walk this list (varying BOTH reciter and surah)
// instead of the plain surah list. Cleared the moment the user starts any normal
// single-recitation playback, so we fall back to the default surah-list behaviour.
// (Declared up here because the cold-start rehydrate below restores them.)
let playlist = null;       // [{reciterId, surahNum}] or null when not in playlist mode
let playlistIndex = -1;    // current position within `playlist`
// How many consecutive broken entries we've skipped in playlist mode — reset as
// soon as a source actually plays, capped so an all-broken playlist can't spin.
let playlistErrorSkips = 0;
// Which of the popup's lists the playlist came from (FAVORITES_ID or a playlist
// id), so the player can say "Playing from playlist: Morning". Null outside
// playlist mode; mirrored on the snapshot as listId.
let playlistListId = null;
// Highest source-change id minted so far (see nextReq).
let reqCounter = 0;

// The background is the single owner of the volume (the popup and the offscreen
// <audio> both follow it): it must outlive the popup, apply to a freshly recreated
// offscreen document, and be reachable from the global keyboard commands below.
function setVolume(v) {
  v = Math.max(0, Math.min(1, Math.round(v * 100) / 100));
  if (v > 0) snapshot.prevVolume = v;
  snapshot.volume = v;
  persistSettings();
  // Only push to an offscreen doc that already exists — changing the volume while
  // nothing is playing must not spin up an audio document just to set a property
  // (sendToOffscreen would create one). A new doc gets the volume with its first
  // command anyway (see sendToOffscreen).
  hasOffscreen().then((yes) => { if (yes) sendToOffscreen({ cmd: 'setVolume' }); });
  broadcast();
}
function nudgeVolume(delta) { setVolume(snapshot.volume + delta); }
function toggleMute() { setVolume(snapshot.volume > 0 ? 0 : (snapshot.prevVolume || 1)); }

// Global keyboard shortcuts (chrome.commands): work while any Chrome window has
// focus, popup open or not. Volume keys default to Alt+Shift+Up/Down/M; next/
// previous track ship UNBOUND (assignable at chrome://extensions/shortcuts).
// They must NOT default to the hardware media keys (⏭ / ⏮): a chrome.commands
// media-key binding makes Chrome hand those keys to the extension exclusively
// and disable its own hardware-media-key handling, which breaks play/pause and
// next/prev for every media session in the browser — other sites AND our own
// player. Hardware media keys instead reach us through the offscreen document's
// MediaSession action handlers, which Chrome routes to whichever session is
// actually active (see offscreen.js applyMediaActions).
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    // A cold-started worker may receive the key before the storage rehydrate below
    // finishes — wait for it so we act on the user's real volume/shuffle/playlist
    // settings, not the defaults.
    if (hydrating) { try { await hydrating; } catch (_) {} }
    if (command === 'volume-up') nudgeVolume(0.1);
    else if (command === 'volume-down') nudgeVolume(-0.1);
    else if (command === 'toggle-mute') toggleMute();
    else if (command === 'next-track' || command === 'prev-track') {
      // Only within an existing recitation session: a stray media key must never
      // START audio out of nowhere. The live radio has no next/previous, and a
      // lone local upload (outside a playlist) has no list to move through.
      if (snapshot.isLive) return;
      if (!snapshot.playing && snapshot.status !== 'ready' && snapshot.status !== 'loading') return;
      if (isLocalId(snapshot.reciterId) && (!playlist || !playlist.length)) return;
      const dir = command === 'next-track' ? 1 : -1;
      // Same walk as the popup's next/prev buttons: playlist mode first, else the
      // surah order (the shuffled permutation when shuffle is on).
      if (!advancePlaylist(dir)) startPlay(snapshot.reciterId, adjacentSurahNum(dir));
    }
  });
}

// Playback settings + surah list, pushed from the popup so the background can
// auto-advance/repeat/shuffle even while the popup is closed.
let settings = { autoplay: true, repeat: 'off', shuffle: false };

// Sleep timer. Lives in the background (not the popup) so it keeps running after
// the popup closes — a setTimeout in the popup would be cancelled the moment the
// popup is dismissed, letting audio play past the set time. Two modes:
//   minutes  > 0 : a chrome.alarms alarm fires at that time and we pause.
//   endOfSurah   : no alarm; handleEnded() stops at the current track's end
//                  instead of auto-advancing.
// snapshot.sleepMin is the single source of truth for the popup's sleep pill: it
// is cleared here when the timer fires, so the popup never shows a dead timer.
const SLEEP_ALARM = 'quranSleepTimer';
let sleepEndOfSurah = false;
let surahList = ['1']; // ordered list of chapter numbers (natural order)
// Localized surah display names ("سورة الفاتحة"), keyed by chapter number and
// pushed by the popup. Used to label the OS media controls when the BACKGROUND
// changes the track (auto-advance, hardware media keys) with the popup closed.
let surahNames = {};
// {title, artist} display strings of the current source, forwarded to the
// offscreen doc's MediaSession with every source command. Persisted so a
// cold-started worker can still label a media-key-initiated track change.
let trackMeta = null;
// A stable shuffled permutation of surahList, computed once by the popup when
// shuffle is turned on and pushed here. We walk THIS order for next/prev/auto-
// advance while shuffle is on, so going back returns to the surah just played
// (a fixed arrangement) rather than re-rolling a fresh random pick each time.
let playOrder = null;

// MV3 service workers get killed when idle and restarted on the next event, which
// wipes the in-memory settings above (reverting shuffle/repeat to defaults) right
// when handleEnded() needs them — with the popup closed, nothing re-pushes. So we
// mirror them to chrome.storage and rehydrate on every cold start.
const BG_STORE_KEY = 'quranExtBgSettings';
function persistSettings() {
  if (chrome.storage && chrome.storage.local) {
    chrome.storage.local.set({ [BG_STORE_KEY]: { settings, surahList, playOrder, sleepEndOfSurah, sleepMin: snapshot.sleepMin, volume: snapshot.volume, prevVolume: snapshot.prevVolume, surahNames, trackMeta } });
  }
}
// The current track lives under its own key: its position changes every few
// seconds while playing, and rewriting the settings blob (surah names, play order)
// that often would be wasteful.
const TRACK_KEY = 'quranExtBgTrack';
const TRACK_PERSIST_MS = 15000;   // position write cadence while playing
let trackPersistedAt = 0;
function persistTrack(force) {
  if (hydrating) return;   // the snapshot still holds defaults; the stored track is on its way
  const now = Date.now();
  if (!force && now - trackPersistedAt < TRACK_PERSIST_MS) return;
  trackPersistedAt = now;
  if (!(chrome.storage && chrome.storage.local)) return;
  rememberPosition();
  persistPositions();
  chrome.storage.local.set({ [TRACK_KEY]: {
    hasTrack: !!snapshot.hasTrack,
    reciterId: snapshot.reciterId, surahNum: snapshot.surahNum, isLive: !!snapshot.isLive,
    stationId: snapshot.stationId || null,
    elapsed: snapshot.isLive ? 0 : (snapshot.elapsed || 0),
    duration: snapshot.isLive ? 0 : (snapshot.duration || 0),
    reqId: snapshot.reqId || 0,
    playlist, playlistIndex, listId: playlistListId,
    savedAt: now
  } });
}

/* ----------------------------------------------------------------------------
 * Remembered positions for long recitations. The persisted track above covers
 * only the CURRENT track, so leaving Al-Baqarah 40 minutes in (for the radio, or
 * another surah) used to lose the spot. Here every long track keeps its own last
 * position, and picking it again (a deliberate pick in the popup, not next/prev
 * or auto-advance) starts there; the popup offers "Start over". Short tracks
 * always start at 0:00 — resuming a 3-minute surah would only be confusing.
 * -------------------------------------------------------------------------- */
const POS_KEY = 'quranExtPositions';
const POS_MIN_DURATION = 600;           // tracks of 10 min or more
const POS_MIN_ELAPSED = 60;             // …at least a minute in
const POS_END_MARGIN = 60;              // the last minute counts as finished
const POS_MAX = 30;                     // most recent entries kept
const POS_KEEP_MS = 60 * 86400000;      // and none older than 60 days
const POS_REWIND = 3;                   // resume a few seconds early, for context
let positions = {};                     // 'reciterId:surahNum' -> {at, dur, t}
let positionsDirty = false;
let positionsHydrated = false;
function posKey(reciterId, surahNum) { return String(reciterId) + ':' + String(surahNum); }
// Record (or clear) the current track's position from the live snapshot.
function rememberPosition() {
  if (!snapshot.hasTrack || snapshot.isLive) return;
  const dur = snapshot.duration || 0, at = snapshot.elapsed || 0;
  if (!(dur >= POS_MIN_DURATION)) return;
  const k = posKey(snapshot.reciterId, snapshot.surahNum);
  if (at >= POS_MIN_ELAPSED && at <= dur - POS_END_MARGIN) {
    positions[k] = { at: Math.round(at), dur: Math.round(dur), t: Date.now() };
  } else if (positions[k]) {
    delete positions[k];   // finished (or barely started): next time starts at 0:00
  } else return;
  positionsDirty = true;
}
function persistPositions() {
  // Before the stored map is read, a write would replace it with only the
  // entries this worker has seen — wait for the merge in applyStoredPositions.
  if (!positionsDirty || !positionsHydrated || !(chrome.storage && chrome.storage.local)) return;
  positionsDirty = false;
  const now = Date.now();
  const keep = {};
  Object.keys(positions)
    .filter((k) => positions[k] && now - positions[k].t <= POS_KEEP_MS)
    .sort((a, b) => positions[b].t - positions[a].t)
    .slice(0, POS_MAX)
    .forEach((k) => { keep[k] = positions[k]; });
  positions = keep;
  chrome.storage.local.set({ [POS_KEY]: positions });
}
function applyStoredPositions(stored) {
  if (stored && typeof stored === 'object') {
    Object.keys(stored).forEach((k) => {
      const p = stored[k];
      if (!(k in positions) && p && isFinite(p.at) && isFinite(p.t)) positions[k] = p;
    });
  }
  positionsHydrated = true;
  persistPositions();
}
// Where a deliberate pick of this track should start (0 = the beginning).
function resumePointFor(reciterId, surahNum) {
  const p = positions[posKey(reciterId, surahNum)];
  if (!p || Date.now() - p.t > POS_KEEP_MS) return 0;
  return Math.max(0, p.at - POS_REWIND);
}
function forgetPosition(reciterId, surahNum) {
  const k = posKey(reciterId, surahNum);
  if (positions[k]) { delete positions[k]; positionsDirty = true; persistPositions(); }
}
// True once settings have been restored from storage on this cold start, OR the
// popup has pushed fresh settings (whichever happens first). Until then the in-memory
// settings above are just defaults — handleEnded() must NOT auto-advance off them, or
// a track ending right after a cold start (popup closed) would ignore the user's
// persisted repeat/shuffle/autoplay.
let settingsHydrated = false;
function applyStoredSettings(s) {
  if (!s) return;
  if (s.settings) settings = { ...settings, ...s.settings };
  if (Array.isArray(s.surahList) && s.surahList.length) surahList = s.surahList.map(String);
  playOrder = Array.isArray(s.playOrder) && s.playOrder.length ? s.playOrder.map(String) : null;
  sleepEndOfSurah = !!s.sleepEndOfSurah;
  if (typeof s.sleepMin === 'number') snapshot.sleepMin = s.sleepMin;
  if (typeof s.volume === 'number' && isFinite(s.volume)) snapshot.volume = Math.max(0, Math.min(1, s.volume));
  if (typeof s.prevVolume === 'number' && isFinite(s.prevVolume) && s.prevVolume > 0) snapshot.prevVolume = Math.min(1, s.prevVolume);
  if (s.surahNames && typeof s.surahNames === 'object') surahNames = s.surahNames;
  if (s.trackMeta && typeof s.trackMeta === 'object') trackMeta = s.trackMeta;
}
// Did anything change the source, or did live audio report, since this worker
// started? Decides how much of the stored track may be restored (see below).
let sourceChangedSinceBoot = false;
let audioReportedSinceBoot = false;
// When the current source started loading (see getState's stuck-loading check).
let loadingSince = 0;
function applyStoredTrack(t) {
  if (!t || !t.hasTrack || sourceChangedSinceBoot) return;   // a newer source wins
  snapshot.reciterId = t.reciterId;
  snapshot.surahNum = String(t.surahNum);
  snapshot.isLive = !!t.isLive;
  snapshot.stationId = t.stationId || null;
  snapshot.hasTrack = true;
  if (typeof t.reqId === 'number' && t.reqId > (snapshot.reqId || 0)) snapshot.reqId = t.reqId;
  reqCounter = Math.max(reqCounter, snapshot.reqId || 0);
  playlist = Array.isArray(t.playlist) && t.playlist.length ? t.playlist : null;
  playlistIndex = playlist ? Math.min(Math.max(0, t.playlistIndex | 0), playlist.length - 1) : -1;
  playlistListId = playlist && typeof t.listId === 'string' ? t.listId : null;
  // If the (still-open) offscreen doc already reported, its live status/position
  // are fresher than storage — keep those and only restore the track's identity.
  if (audioReportedSinceBoot) return;
  snapshot.elapsed = t.elapsed || 0;
  snapshot.duration = t.duration || 0;
  snapshot.curAyahKey = null;
  snapshot.playing = false;
  snapshot.status = 'ready';   // paused at the saved spot; resume reloads it
  snapshot.restored = true;
}
// Resolves once the stored settings + track have been read on this cold start.
// Commands wait for it so they act on the user's real state, not the defaults.
let hydrating = null;
function rehydrate() {
  if (!(chrome.storage && chrome.storage.local)) { settingsHydrated = true; positionsHydrated = true; return; }
  hydrating = new Promise((resolve) => {
    chrome.storage.local.get([BG_STORE_KEY, TRACK_KEY, POS_KEY], (res) => {
      // If the popup already pushed fresh settings while this read was in flight, those
      // are authoritative — don't clobber them with the older stored copy.
      if (!settingsHydrated) applyStoredSettings(res && res[BG_STORE_KEY]);
      settingsHydrated = true;
      applyStoredTrack(res && res[TRACK_KEY]);
      applyStoredPositions(res && res[POS_KEY]);
      hydrating = null;
      resolve();
    });
  });
}
rehydrate();

// Arm/disarm the sleep timer. min: 0 = off, -1 = end of current surah, >0 = minutes.
function applySleep(min) {
  sleepEndOfSurah = (min === -1);
  snapshot.sleepMin = min;
  if (chrome.alarms) chrome.alarms.clear(SLEEP_ALARM);
  if (min > 0 && chrome.alarms) {
    chrome.alarms.create(SLEEP_ALARM, { delayInMinutes: min });
  }
  persistSettings();
}
// When the minute-based sleep alarm fires: pause playback and clear the timer, then
// broadcast so an open popup's pill flips to "off" (and a closed one picks it up
// from getState next time). Never spin up an audio document just to pause it.
if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== SLEEP_ALARM) return;
    if (hydrating) { try { await hydrating; } catch (_) {} }
    sleepEndOfSurah = false;
    snapshot.sleepMin = 0;
    persistSettings();
    if (await hasOffscreen()) sendToOffscreen({ cmd: 'pause' });
    broadcast();
  });
}

/* ----------------------------------------------------------------------------
 * Listening log — fuels the popup's streak feature. Seconds actually listened,
 * bucketed per LOCAL day ('YYYY-MM-DD'), stored in chrome.storage.local so it
 * survives browser restarts, laptop sleep/shutdown and extension UPDATES (local
 * extension storage is only cleared on uninstall). Tracking lives HERE because
 * audio keeps playing with the popup closed: the offscreen doc reports 'time'
 * several times a second while sound is actually flowing, and we sum the small
 * wall-clock gaps between those reports (a big gap means playback wasn't really
 * running — worker asleep, stream stalled — and is not counted). Writes are
 * throttled (one write per ~15s of listening) and flushed on pause/ended/
 * suspend, so a hard kill of the worker loses a few seconds at most.
 * -------------------------------------------------------------------------- */
const LISTEN_KEY = 'quranExtListenLog';
const LISTEN_FLUSH_MS = 15000;  // persist after this much unwritten listening
const LISTEN_KEEP_DAYS = 450;   // bound the log to ~15 months of history
let listenDays = {};            // hydrated stored counts: {'2026-07-03': seconds}
let listenUnsaved = {};         // ms listened since the last persist, per day
let listenPendingMs = 0;        // total unsaved ms (flush trigger)
let listenLastTick = 0;         // wall-clock ms of the previous playing report
let listenHydrated = false;
let listenHydrating = null;
function listenDayKey() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function hydrateListenLog() {
  if (listenHydrated) return Promise.resolve();
  if (listenHydrating) return listenHydrating;
  if (!(chrome.storage && chrome.storage.local)) { listenHydrated = true; return Promise.resolve(); }
  listenHydrating = new Promise((resolve) => {
    chrome.storage.local.get(LISTEN_KEY, (res) => {
      const stored = res && res[LISTEN_KEY] && res[LISTEN_KEY].days;
      if (stored) Object.keys(stored).forEach((k) => { if (typeof stored[k] === 'number' && isFinite(stored[k])) listenDays[k] = stored[k]; });
      listenHydrated = true; listenHydrating = null; resolve();
    });
  });
  return listenHydrating;
}
hydrateListenLog();
function addListen(ms) {
  const k = listenDayKey();
  listenUnsaved[k] = (listenUnsaved[k] || 0) + ms;
  listenPendingMs += ms;
  if (listenPendingMs >= LISTEN_FLUSH_MS) flushListen();
}
function flushListen() {
  if (!listenPendingMs) return;
  if (!(chrome.storage && chrome.storage.local)) { listenUnsaved = {}; listenPendingMs = 0; return; }
  hydrateListenLog().then(() => {
    Object.keys(listenUnsaved).forEach((k) => { listenDays[k] = (listenDays[k] || 0) + listenUnsaved[k] / 1000; });
    listenUnsaved = {}; listenPendingMs = 0;
    const keys = Object.keys(listenDays).sort();
    while (keys.length > LISTEN_KEEP_DAYS) delete listenDays[keys.shift()];
    chrome.storage.local.set({ [LISTEN_KEY]: { days: listenDays } });
  });
}
// Called on every offscreen report. Sums wall-clock deltas between successive
// playing reports; anything over 5s apart is treated as "wasn't really playing".
function trackListening(snap) {
  const now = Date.now();
  if (snap && snap.playing) {
    if (listenLastTick && now - listenLastTick < 5000) addListen(now - listenLastTick);
    listenLastTick = now;
  } else {
    listenLastTick = 0;
    flushListen();
  }
}
// Best-effort flush right before the worker is torn down.
if (chrome.runtime.onSuspend) chrome.runtime.onSuspend.addListener(() => { flushListen(); persistTrack(true); });

// The order we actually walk: the shuffled permutation when shuffle is on (and we
// have one), otherwise the natural surah order.
function currentOrder() {
  return settings.shuffle && playOrder && playOrder.length ? playOrder : surahList;
}

function clearPlaylist() { playlist = null; playlistIndex = -1; playlistErrorSkips = 0; playlistListId = null; }
function playlistItemAt(i) { return playlist && playlist.length ? playlist[((i % playlist.length) + playlist.length) % playlist.length] : null; }
function normalizePlaylist(list) {
  return list.map((it) => ({ reciterId: it.reciterId, surahNum: String(it.surahNum), title: it.title, artist: it.artist }));
}

// A local upload's id is a string "u_..." (built-in reciter ids are numbers). A
// lone upload has no surah list to walk, so surah-based next/prev/auto-advance
// don't apply to it.
function isLocalId(reciterId) { return typeof reciterId === 'string' && reciterId.indexOf('u_') === 0; }

// Stamp the snapshot with the latest source-change id. A command from the popup
// carries its own id; an internally-triggered change (auto-advance, playlist) has
// none, so we mint the next one past whatever we last saw.
function nextReq(fromPopup) {
  reqCounter = Math.max(reqCounter, snapshot.reqId || 0);
  if (typeof fromPopup === 'number') reqCounter = Math.max(reqCounter, fromPopup);
  else reqCounter += 1;
  return reqCounter;
}

// Display strings for a background-initiated source change (auto-advance, media
// keys): the popup isn't open to supply localized names, so use the surah-name
// map it pushed earlier and keep the reciter line from the last explicit play.
function autoMeta(reciterId, surahNum) {
  return {
    title: surahNames[String(surahNum)] || ('Surah ' + surahNum),
    artist: (trackMeta && trackMeta.artist) || ''
  };
}

// `resume`: a deliberate pick in the popup, which starts a long track at its
// remembered position. Next/prev, auto-advance and playlist steps pass false and
// always start at 0:00 — walking on through the Quran shouldn't skip ahead.
function startPlay(reciterId, surahNum, reqId, meta, resume) {
  rememberPosition();   // the track we're leaving, at its latest position
  sourceChangedSinceBoot = true;
  snapshot.reqId = nextReq(reqId);
  snapshot.reciterId = reciterId;
  snapshot.surahNum = String(surahNum);
  snapshot.status = 'loading';
  const resumeAt = resume ? resumePointFor(reciterId, surahNum) : 0;
  snapshot.elapsed = resumeAt; snapshot.duration = 0; snapshot.curAyahKey = null;
  snapshot.resumedAt = resumeAt;
  snapshot.isLive = false;
  snapshot.hasTrack = true; snapshot.restored = false; snapshot.errorKind = null;
  trackMeta = meta || autoMeta(reciterId, surahNum);
  persistSettings();
  persistTrack(true);
  loadingSince = Date.now();
  sendToOffscreen({ cmd: 'play', reciterId: snapshot.reciterId, surahNum: snapshot.surahNum, meta: trackMeta, resumeAt, reqId: snapshot.reqId });
  broadcast();
}

// Start a live radio station. It's a single endless source — no playlist, no
// surah list, no auto-advance — so we leave playlist mode and just hand the
// offscreen the radio command.
function startRadio(reqId, meta, stationId) {
  rememberPosition();
  sourceChangedSinceBoot = true;
  clearPlaylist();
  snapshot.reqId = nextReq(reqId);
  snapshot.status = 'loading';
  snapshot.elapsed = 0; snapshot.duration = 0; snapshot.curAyahKey = null;
  snapshot.resumedAt = 0;
  snapshot.isLive = true;
  const cat = typeof self !== 'undefined' && self.QuranCatalog;
  snapshot.stationId = cat ? cat.stationById(stationId).id : (stationId || 'cairo');
  snapshot.hasTrack = true; snapshot.restored = false; snapshot.errorKind = null;
  // meta = the popup's localized station name; the offscreen falls back to its
  // own built-in station strings when this is null.
  trackMeta = meta || null;
  persistSettings();
  persistTrack(true);
  loadingSince = Date.now();
  sendToOffscreen({ cmd: 'radio', stationId: snapshot.stationId, meta: trackMeta, reqId: snapshot.reqId });
  broadcast();
}

// What a fresh offscreen document should reload when a resume/seek finds it empty:
// the current track at its last known position. Null before anything ever played,
// so a stray command can never start audio out of nowhere.
function currentSource() {
  if (!snapshot.hasTrack) return null;
  if (snapshot.isLive) return { isLive: true, stationId: snapshot.stationId, meta: trackMeta, reqId: snapshot.reqId };
  return { reciterId: snapshot.reciterId, surahNum: snapshot.surahNum, elapsed: snapshot.elapsed || 0, duration: snapshot.duration || 0, meta: trackMeta, reqId: snapshot.reqId };
}

// Step `dir` places (+1 next, -1 prev) through the active order from `base` (the
// current track by default). When shuffle is on this walks the fixed shuffled
// permutation, so prev returns to the surah just played and next continues forward
// through the same arrangement. Wraps around, and steps over surahs this reciter
// has no audio for (QuranCatalog) instead of stopping on a guaranteed error.
function adjacentSurahNum(dir, base) {
  const reciterId = base ? base.reciterId : snapshot.reciterId;
  const cur = String(base ? base.surahNum : snapshot.surahNum);
  const order = currentOrder();
  if (!order.length) return cur;
  const n = order.length;
  let i = order.indexOf(cur);
  if (i < 0) { i = -1; dir = 1; }           // not in the order: start from its top
  for (let step = 1; step <= n; step++) {
    const cand = order[(((i + dir * step) % n) + n) % n];
    if (surahAvailable(reciterId, cand)) return cand;
  }
  return cur;
}
// Auto-advance on track end is just a forward step through the active order.
function nextSurahNum() { return adjacentSurahNum(1); }
// Would auto-advance have to wrap back to the top? (Autoplay walks to the end and
// stops; only Repeat All loops.) Manual next/prev still wrap.
function atEndForAutoplay() {
  if (settings.repeat === 'all') return false;
  if (playlist && playlist.length) return playlistIndex >= playlist.length - 1;
  const order = currentOrder();
  const n = order.length;
  const i = order.indexOf(String(snapshot.surahNum));
  if (!n || i < 0) return false;
  for (let j = i + 1; j < n; j++) if (surahAvailable(snapshot.reciterId, order[j])) return false;
  return true;
}

// Advance/retreat within the favorites playlist. Returns true if it handled the
// move (we're in playlist mode), false to let the caller fall back to surah-list nav.
function advancePlaylist(dir) {
  if (!playlist || !playlist.length) return false;
  // The popup hands us the playlist already in the desired order (shuffled once at
  // "Play all" time when shuffle is on), so here we always just step through it —
  // forward and back land on the same neighbours, like the surah-list nav above.
  playlistIndex = ((playlistIndex + dir) % playlist.length + playlist.length) % playlist.length;
  const it = playlist[playlistIndex];
  // Playlist items carry their own display strings (built by the popup), so the
  // OS media controls stay correct even when reciter AND surah change per step.
  startPlay(it.reciterId, it.surahNum, undefined, it.title ? { title: it.title, artist: it.artist || '' } : undefined);
  return true;
}

// What will play after the current track ends — surfaced on the popup's player
// as the "Up next" chip. Mirrors handleEnded()'s decision tree exactly, so the
// chip never promises something auto-advance won't do: nothing for live radio,
// a pending end-of-surah sleep, repeat-one, or when autoplay/repeat-all is off;
// the next playlist item in playlist mode; else the next surah in the active
// order (the shuffled permutation when shuffle is on). Titles come from the
// popup-pushed localized surah names (or the playlist items' own strings).
function upNextMeta() {
  if (snapshot.isLive || snapshot.status === 'error') return null;
  if (sleepEndOfSurah) return null;
  if (settings.repeat === 'one') return null;
  if (!(settings.repeat === 'all' || settings.autoplay)) return null;
  if (atEndForAutoplay()) return null;
  if (playlist && playlist.length) {
    const it = playlistItemAt(playlistIndex + 1);
    return it ? { title: it.title || ('Surah ' + it.surahNum) } : null;
  }
  if (isLocalId(snapshot.reciterId)) return null;   // lone upload: nothing follows
  const n = adjacentSurahNum(1);
  return { title: surahNames[String(n)] || ('Surah ' + n) };
}

// Toolbar badge: a small mark on the extension icon while audio is actually
// playing (▶ on the brand green; a red ● for the live radio), cleared when
// paused/stopped — so playback state is visible without opening the popup.
// broadcast() runs ~4×/s while playing, so only touch the browser when the badge
// state actually changes (it used to cost three API calls per broadcast).
let badgeKey = null;
function updateBadge(force) {
  if (!(chrome.action && chrome.action.setBadgeText)) return;
  const playing = snapshot.playing && snapshot.status !== 'error';
  const key = playing ? (snapshot.isLive ? 'live' : 'play') : 'off';
  if (key === badgeKey && !force) return;
  badgeKey = key;
  try {
    chrome.action.setBadgeText({ text: playing ? (snapshot.isLive ? '●' : '▶') : '' });
    if (playing) {
      chrome.action.setBadgeBackgroundColor({ color: snapshot.isLive ? '#c0473c' : '#2f8f5e' });
      if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ color: '#ffffff' });
    }
  } catch (_) {}
}
// The badge text persists across browser restarts, but playback doesn't —
// refresh it from the (fresh, not-playing) snapshot so a stale ▶ never survives
// a relaunch or an update.
async function dropStaleSleepTimer(restart) {
  if (hydrating) { try { await hydrating; } catch (_) {} }
  if (!snapshot.sleepMin) return;
  let alarm = null;
  try { alarm = chrome.alarms ? await chrome.alarms.get(SLEEP_ALARM) : null; } catch (_) {}
  if (snapshot.sleepMin > 0 && alarm) return;
  if (snapshot.sleepMin === -1 && !restart) return;   // end-of-surah has no alarm; an update keeps it
  snapshot.sleepMin = 0; sleepEndOfSurah = false;
  persistSettings();
}
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(() => { updateBadge(true); dropStaleSleepTimer(true); });
if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(() => { updateBadge(true); dropStaleSleepTimer(false); });

function handleEnded() {
  // If the track ended before the stored settings were read (a cold-started worker
  // woken by this very 'ended' event, with the popup closed), our repeat/shuffle/
  // autoplay are still defaults — wait for the rehydrate, then re-run the decision.
  if (hydrating && !snapshot.isLive) { hydrating.then(handleEnded); return; }
  // A live stream has no natural end; if it drops, just stop rather than jumping
  // into surah auto-advance.
  if (snapshot.isLive) { snapshot.playing = false; broadcast(); return; }
  // "Sleep at end of surah": the current track just finished, so stop here rather
  // than auto-advancing. Repeat-one would loop forever, so it's overridden too.
  // The timer is spent — clear it so the popup's pill flips back to "off".
  if (sleepEndOfSurah) {
    sleepEndOfSurah = false; snapshot.sleepMin = 0; persistSettings();
    snapshot.playing = false; broadcast(); return;
  }
  if (settings.repeat === 'one') { sendToOffscreen({ cmd: 'restart' }); return; }
  if (settings.repeat === 'all' || settings.autoplay) {
    if (atEndForAutoplay()) { snapshot.playing = false; broadcast(); return; }
    if (advancePlaylist(1)) return;
    // A lone local upload has no surah list to advance through — stop at its end
    // instead of jumping to a surah of some built-in reciter.
    if (isLocalId(snapshot.reciterId)) { snapshot.playing = false; broadcast(); return; }
    startPlay(snapshot.reciterId, nextSurahNum());
    return;
  }
  snapshot.playing = false; broadcast();
}

async function hasOffscreen() {
  if (chrome.offscreen && chrome.offscreen.hasDocument) {
    try { return await chrome.offscreen.hasDocument(); } catch (_) {}
  }
  // Fallback: inspect existing contexts.
  if (chrome.runtime.getContexts) {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return ctx.length > 0;
  }
  return false;
}

let creating = null;
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (creating) { await creating; return; }
  creating = chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['AUDIO_PLAYBACK'],
    justification: 'Play Quran recitation audio that continues while the popup is closed.'
  });
  try { await creating; } finally { creating = null; }
}

async function sendToOffscreen(msg) {
  try { await ensureOffscreen(); }
  catch (e) { if (!/single offscreen/i.test(String(e && e.message))) console.warn('offscreen create failed:', e); }
  // Spread FIRST, then force the address — otherwise a forwarded popup command
  // (which carries to:'bg') overwrites to:'offscreen' and the offscreen ignores it.
  // Every command carries the persisted volume so a freshly created offscreen doc
  // (whose <audio> starts back at volume 1) is corrected with its first command.
  try {
    return await chrome.runtime.sendMessage({ ...msg, to: 'offscreen', volume: snapshot.volume });
  } catch (e) {
    // Only a missing receiver is a real failure (no listener answers, by design).
    if (/Receiving end does not exist/i.test(String(e && e.message)) && (msg.cmd === 'play' || msg.cmd === 'radio') && snapshot.status === 'loading') {
      snapshot.status = 'error'; snapshot.errorKind = 'network'; snapshot.playing = false;
      broadcast();
    }
  }
}

function broadcast() {
  snapshot.upNext = upNextMeta();   // keep the player's "Up next" chip honest
  snapshot.listId = playlist && playlist.length ? playlistListId : null;
  updateBadge();
  chrome.runtime.sendMessage({ channel: 'playback', snapshot }).catch(() => {});
}

// Absorb the settings/order any popup command may carry, then mirror to storage
// so a later cold-started worker still knows shuffle/repeat and the play order.
function ingestSettings(m) {
  if (m.settings) settings = { ...settings, ...m.settings };
  if (Array.isArray(m.surahList) && m.surahList.length) surahList = m.surahList.map(String);
  if (m.surahNames && typeof m.surahNames === 'object') surahNames = m.surahNames;
  if ('playOrder' in m) playOrder = Array.isArray(m.playOrder) && m.playOrder.length ? m.playOrder.map(String) : null;
  // Popup-pushed settings are the freshest source of truth — mark hydrated so a
  // still-pending rehydrate read won't overwrite them with an older stored copy.
  settingsHydrated = true;
  persistSettings();
}

// Events coming back from the offscreen audio element.
function handleEvent(msg) {
  // A report from the source we've already replaced (its pause/ended/error raced
  // the switch) must not be filed under the new track.
  if (typeof msg.reqId === 'number' && typeof snapshot.reqId === 'number' && msg.reqId < snapshot.reqId) return;
  audioReportedSinceBoot = true;
  trackListening(msg.snapshot);   // sum listened time for the streak log
  if (msg.evt === 'ended') { snapshot.elapsed = snapshot.duration || snapshot.elapsed; persistTrack(true); handleEnded(); return; }
  // 'playing' = audio really flows ('play' fires on the bare request, so an
  // all-broken playlist used to reset the budget and skip forever).
  if (msg.evt === 'playing') playlistErrorSkips = 0;
  // A broken playlist entry (deleted upload, missing file) shouldn't strand the
  // whole session: skip to the next entry, bounded so an all-broken playlist can't
  // spin forever. Non-playlist errors surface to the UI as before.
  if (msg.evt === 'error' && playlist && playlist.length > 1 && playlistErrorSkips < playlist.length - 1) {
    playlistErrorSkips += 1;
    advancePlaylist(1);
    return;
  }
  snapshot = { ...snapshot, ...msg.snapshot, restored: false };
  // Remember the position for resume: throttled while playing, immediately on a
  // pause/stop/error so quitting right after pausing still keeps the spot.
  persistTrack(msg.evt === 'pause' || msg.evt === 'error' || msg.evt === 'stop');
  broadcast();
}

function handleCommand(msg, sendResponse) {
  switch (msg.cmd) {
    case 'getState':
      snapshot.upNext = upNextMeta();
      snapshot.listId = playlist && playlist.length ? playlistListId : null;
      if (snapshot.status === 'loading' && !creating && Date.now() - loadingSince > 8000) {
        hasOffscreen().then((yes) => {
          if (!yes && snapshot.status === 'loading') { snapshot.status = snapshot.hasTrack ? 'ready' : 'idle'; snapshot.playing = false; snapshot.restored = true; }
          sendResponse(snapshot);
        }).catch(() => sendResponse(snapshot));
        return;
      }
      sendResponse(snapshot);
      return;
    case 'settings':
      ingestSettings(msg);
      broadcast();   // repeat/shuffle/autoplay change what's "up next" — refresh the chip
      return;
    case 'setSleep':
      applySleep(typeof msg.sleepMin === 'number' ? msg.sleepMin : 0);
      broadcast();   // "end of surah" suppresses the "up next" chip
      return;
    case 'setVolume':
      setVolume(typeof msg.value === 'number' ? msg.value : 1);
      return;
    case 'getListenLog':
      // Merged view: persisted day counts + the not-yet-flushed remainder, so the
      // popup's "today" progress is current to the second.
      hydrateListenLog().then(() => {
        const days = { ...listenDays };
        Object.keys(listenUnsaved).forEach((k) => { days[k] = (days[k] || 0) + listenUnsaved[k] / 1000; });
        sendResponse({ days });
      });
      return;
    case 'play':
      ingestSettings(msg);
      clearPlaylist(); // a normal single recitation leaves playlist mode
      startPlay(msg.reciterId, msg.surahNum, msg.reqId, msg.meta, true);
      return;
    case 'radio':
      startRadio(msg.reqId, msg.meta, msg.stationId);
      return;
    case 'playPlaylist':
      ingestSettings(msg);
      if (Array.isArray(msg.playlist) && msg.playlist.length) {
        playlist = normalizePlaylist(msg.playlist);
        playlistErrorSkips = 0;
        playlistListId = typeof msg.listId === 'string' ? msg.listId : null;
        playlistIndex = Math.min(Math.max(0, msg.index || 0), playlist.length - 1);
        const it = playlist[playlistIndex];
        startPlay(it.reciterId, it.surahNum, msg.reqId, it.title ? { title: it.title, artist: it.artist || '' } : undefined, true);
      }
      return;
    case 'adoptPlaylist':
      // "Play all" on a list whose entry is ALREADY the playing track: enter
      // playlist mode at that entry without restarting the audio, so the list
      // (not the next surah) continues when this track ends.
      ingestSettings(msg);
      if (Array.isArray(msg.playlist) && msg.playlist.length) {
        playlist = normalizePlaylist(msg.playlist);
        playlistErrorSkips = 0;
        playlistListId = typeof msg.listId === 'string' ? msg.listId : null;
        playlistIndex = Math.min(Math.max(0, msg.index || 0), playlist.length - 1);
        persistTrack(true);
        broadcast();
      }
      return;
    case 'dropUpload': {
      // An upload was deleted: purge it from the active playlist, and if it is the
      // current source, unload it completely (not just pause — a paused element
      // would happily resume the deleted recording).
      const id = msg.uploadId;
      Object.keys(positions).forEach((k) => { if (k.indexOf(id + ':') === 0) { delete positions[k]; positionsDirty = true; } });
      persistPositions();
      if (playlist) {
        const keep = [];
        let newIndex = -1;
        playlist.forEach((it, i) => {
          if (it.reciterId === id) return;
          if (i <= playlistIndex) newIndex = keep.length;   // last survivor at/before the cursor
          keep.push(it);
        });
        if (keep.length) { playlist = keep; playlistIndex = newIndex; } else clearPlaylist();
      }
      if (snapshot.reciterId === id) {
        clearPlaylist();
        snapshot.status = 'idle'; snapshot.playing = false;
        snapshot.elapsed = 0; snapshot.duration = 0; snapshot.curAyahKey = null;
        snapshot.hasTrack = false; snapshot.restored = false;
        sourceChangedSinceBoot = true;
        hasOffscreen().then((yes) => { if (yes) sendToOffscreen({ cmd: 'stop' }); });
      }
      persistTrack(true);
      broadcast();
      return;
    }
    case 'nextSurah':
    case 'prevSurah': {
      // The popup sends the reciter/surah it is SHOWING, so a step is always taken
      // from what the user sees (a restarted worker's defaults never leak in). The
      // OS media widget sends none — then the background's own track is the base.
      const dir = msg.cmd === 'nextSurah' ? 1 : -1;
      const fromPopup = msg.reciterId != null && msg.surahNum != null;
      // The live radio has no next/previous — and stepping would silently swap the
      // stream for whatever recitation was active before it. Ignore.
      if (!fromPopup && snapshot.isLive) return;
      const base = fromPopup ? { reciterId: msg.reciterId, surahNum: String(msg.surahNum) } : { reciterId: snapshot.reciterId, surahNum: snapshot.surahNum };
      // Lone local upload (not in a playlist): no surah list to move through — ignore.
      if (isLocalId(base.reciterId) && (!playlist || !playlist.length)) return;
      if (!advancePlaylist(dir)) startPlay(base.reciterId, adjacentSurahNum(dir, base), msg.reqId);
      return;
    }
    case 'startOver':
      // "Start over" on the popup's resumed-at toast: back to 0:00, and forget the
      // remembered spot so the next pick starts from the top too.
      if (!snapshot.hasTrack || snapshot.isLive) return;
      forgetPosition(snapshot.reciterId, snapshot.surahNum);
      snapshot.resumedAt = 0; snapshot.elapsed = 0;
      if (snapshot.status === 'loading') sendToOffscreen({ cmd: 'play', reciterId: snapshot.reciterId, surahNum: snapshot.surahNum, meta: trackMeta, resumeAt: 0, reqId: snapshot.reqId });
      else sendToOffscreen({ cmd: 'restart', source: { ...currentSource(), elapsed: 0 } });
      broadcast();
      return;
    case 'toggle':
    case 'pause':
    case 'resume':
    case 'skip':
    case 'seek':
      // Attach the current track so a fresh offscreen doc (the old one was closed
      // after 30 s of silence) can reload it at the saved spot instead of no-op'ing.
      sendToOffscreen({ ...msg, source: currentSource() });
      return;
    default:
      return;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== 'bg') return false;
  if (msg.evt) { handleEvent(msg); return false; }
  // Commands wait for the cold-start rehydrate, so they act on the user's real
  // settings and track rather than the defaults above.
  const async = msg.cmd === 'getState' || msg.cmd === 'getListenLog';
  if (hydrating) { hydrating.then(() => handleCommand(msg, sendResponse)); return async; }
  handleCommand(msg, sendResponse);
  return async;
});
