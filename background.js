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
 */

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
  reqId: 0,
  volume: 1,      // playback volume 0..1 — owned HERE (persisted), mirrored to the popup
  prevVolume: 1   // last non-zero volume, so unmute restores where the user was
};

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
    chrome.storage.local.set({ [BG_STORE_KEY]: { settings, surahList, playOrder, sleepEndOfSurah, volume: snapshot.volume, prevVolume: snapshot.prevVolume, surahNames, trackMeta } });
  }
}
// True once settings have been restored from storage on this cold start, OR the
// popup has pushed fresh settings (whichever happens first). Until then the in-memory
// settings above are just defaults — handleEnded() must NOT auto-advance off them, or
// a track ending right after a cold start (popup closed) would ignore the user's
// persisted repeat/shuffle/autoplay. See ensureHydrated().
let settingsHydrated = false;
function applyStoredSettings(s) {
  if (!s) return;
  if (s.settings) settings = { ...settings, ...s.settings };
  if (Array.isArray(s.surahList) && s.surahList.length) surahList = s.surahList.map(String);
  playOrder = Array.isArray(s.playOrder) && s.playOrder.length ? s.playOrder.map(String) : null;
  sleepEndOfSurah = !!s.sleepEndOfSurah;
  if (typeof s.volume === 'number' && isFinite(s.volume)) snapshot.volume = Math.max(0, Math.min(1, s.volume));
  if (typeof s.prevVolume === 'number' && isFinite(s.prevVolume) && s.prevVolume > 0) snapshot.prevVolume = Math.min(1, s.prevVolume);
  if (s.surahNames && typeof s.surahNames === 'object') surahNames = s.surahNames;
  if (s.trackMeta && typeof s.trackMeta === 'object') trackMeta = s.trackMeta;
}
// Resolves once the stored settings have been read on this cold start. The global
// volume-key handler awaits this so an early keypress adjusts the persisted volume.
let hydrating = null;
function rehydrateSettings() {
  if (!(chrome.storage && chrome.storage.local)) { settingsHydrated = true; return; }
  hydrating = new Promise((resolve) => {
    chrome.storage.local.get(BG_STORE_KEY, (res) => {
      // If the popup already pushed fresh settings while this read was in flight, those
      // are authoritative — don't clobber them with the older stored copy.
      if (!settingsHydrated) applyStoredSettings(res && res[BG_STORE_KEY]);
      settingsHydrated = true;
      hydrating = null;
      resolve();
    });
  });
}
rehydrateSettings();

// Arm/disarm the sleep timer. min: 0 = off, -1 = end of current surah, >0 = minutes.
function applySleep(min) {
  sleepEndOfSurah = (min === -1);
  if (chrome.alarms) chrome.alarms.clear(SLEEP_ALARM);
  if (min > 0 && chrome.alarms) {
    chrome.alarms.create(SLEEP_ALARM, { delayInMinutes: min });
  }
  persistSettings();
}
// When the minute-based sleep alarm fires: pause playback and clear the popup's
// persisted sleepMin so the UI shows "off" the next time it opens (the popup's own
// setTimeout used to do this; now the background owns the timer).
const POPUP_STORE_KEY = 'quranExtState';
function clearPopupSleepMin() {
  if (!(chrome.storage && chrome.storage.local)) return;
  chrome.storage.local.get(POPUP_STORE_KEY, (res) => {
    const s = res && res[POPUP_STORE_KEY];
    if (s && s.sleepMin) { s.sleepMin = 0; chrome.storage.local.set({ [POPUP_STORE_KEY]: s }); }
  });
}
if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== SLEEP_ALARM) return;
    sendToOffscreen({ cmd: 'pause' });
    clearPopupSleepMin();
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
if (chrome.runtime.onSuspend) chrome.runtime.onSuspend.addListener(() => flushListen());

// The order we actually walk: the shuffled permutation when shuffle is on (and we
// have one), otherwise the natural surah order.
function currentOrder() {
  return settings.shuffle && playOrder && playOrder.length ? playOrder : surahList;
}

// Favorites-playlist mode. When the user hits "Play all" on the Favorites screen,
// the popup sends an ordered list of {reciterId, surahNum} pairs. While a playlist
// is active, auto-advance/next/prev walk this list (varying BOTH reciter and surah)
// instead of the plain surah list. Cleared the moment the user starts any normal
// single-recitation playback, so we fall back to the default surah-list behaviour.
let playlist = null;       // [{reciterId, surahNum}] or null when not in playlist mode
let playlistIndex = -1;    // current position within `playlist`
function clearPlaylist() { playlist = null; playlistIndex = -1; }
function playlistItemAt(i) { return playlist && playlist.length ? playlist[((i % playlist.length) + playlist.length) % playlist.length] : null; }

// A local upload's id is a string "u_..." (built-in reciter ids are numbers). A
// lone upload has no surah list to walk, so surah-based next/prev/auto-advance
// don't apply to it.
function isLocalId(reciterId) { return typeof reciterId === 'string' && reciterId.indexOf('u_') === 0; }

// Stamp the snapshot with the latest source-change id. A command from the popup
// carries its own id; an internally-triggered change (auto-advance, playlist) has
// none, so we mint the next one past whatever we last saw.
let reqCounter = 0;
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

function startPlay(reciterId, surahNum, reqId, meta) {
  snapshot.reqId = nextReq(reqId);
  snapshot.reciterId = reciterId;
  snapshot.surahNum = String(surahNum);
  snapshot.status = 'loading';
  snapshot.elapsed = 0; snapshot.duration = 0; snapshot.curAyahKey = null;
  snapshot.isLive = false;
  trackMeta = meta || autoMeta(reciterId, surahNum);
  persistSettings();
  sendToOffscreen({ cmd: 'play', reciterId: snapshot.reciterId, surahNum: snapshot.surahNum, meta: trackMeta });
  broadcast();
}

// Start the continuous live Quran radio. It's a single endless source — no
// playlist, no surah list, no auto-advance — so we leave playlist mode and just
// hand the offscreen the radio command.
function startRadio(reqId, meta) {
  clearPlaylist();
  snapshot.reqId = nextReq(reqId);
  snapshot.status = 'loading';
  snapshot.elapsed = 0; snapshot.duration = 0; snapshot.curAyahKey = null;
  snapshot.isLive = true;
  // meta = the popup's localized station name; the offscreen falls back to its
  // own built-in station strings when this is null.
  trackMeta = meta || null;
  persistSettings();
  sendToOffscreen({ cmd: 'radio', meta: trackMeta });
  broadcast();
}

// Step `dir` places (+1 next, -1 prev) through the active order. When shuffle is
// on this walks the fixed shuffled permutation, so prev returns to the surah just
// played and next continues forward through the same arrangement. Wraps around.
function adjacentSurahNum(dir) {
  const order = currentOrder();
  if (!order.length) return snapshot.surahNum;
  const i = order.indexOf(String(snapshot.surahNum));
  if (i < 0) return order[0];
  return order[(i + dir + order.length) % order.length];
}
// Auto-advance on track end is just a forward step through the active order.
function nextSurahNum() { return adjacentSurahNum(1); }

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
function updateBadge() {
  if (!(chrome.action && chrome.action.setBadgeText)) return;
  const playing = snapshot.playing && snapshot.status !== 'error';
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
if (chrome.runtime.onStartup) chrome.runtime.onStartup.addListener(updateBadge);
if (chrome.runtime.onInstalled) chrome.runtime.onInstalled.addListener(updateBadge);

function handleEnded() {
  // If the track ended before settings were restored (a cold-started worker woken by
  // this very 'ended' event, with the popup closed), our repeat/shuffle/autoplay are
  // still defaults. Read storage first so auto-advance honours the user's choices,
  // then re-run the decision. (Live mode never auto-advances, so skip the wait there.)
  if (!settingsHydrated && !snapshot.isLive && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(BG_STORE_KEY, (res) => {
      if (!settingsHydrated) applyStoredSettings(res && res[BG_STORE_KEY]);
      settingsHydrated = true;
      handleEnded();
    });
    return;
  }
  // A live stream has no natural end; if it drops, just stop rather than jumping
  // into surah auto-advance.
  if (snapshot.isLive) { snapshot.playing = false; broadcast(); return; }
  // "Sleep at end of surah": the current track just finished, so stop here rather
  // than auto-advancing. Repeat-one would loop forever, so it's overridden too.
  if (sleepEndOfSurah) {
    sleepEndOfSurah = false; persistSettings();
    snapshot.playing = false; broadcast(); return;
  }
  if (settings.repeat === 'one') { sendToOffscreen({ cmd: 'restart' }); return; }
  if (settings.repeat === 'all' || settings.autoplay) {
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
  await ensureOffscreen();
  // Spread FIRST, then force the address — otherwise a forwarded popup command
  // (which carries to:'bg') overwrites to:'offscreen' and the offscreen ignores it.
  // Every command carries the persisted volume so a freshly created offscreen doc
  // (whose <audio> starts back at volume 1) is corrected with its first command.
  return chrome.runtime.sendMessage({ ...msg, to: 'offscreen', volume: snapshot.volume });
}

function broadcast() {
  snapshot.upNext = upNextMeta();   // keep the player's "Up next" chip honest
  updateBadge();
  chrome.runtime.sendMessage({ channel: 'playback', snapshot }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.to !== 'bg') return false;

  // Events coming back from the offscreen audio element.
  if (msg.evt) {
    trackListening(msg.snapshot);   // sum listened time for the streak log
    if (msg.evt === 'ended') { handleEnded(); return false; }
    snapshot = { ...snapshot, ...msg.snapshot };
    broadcast();
    return false;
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

  // Commands from the popup.
  switch (msg.cmd) {
    case 'getState':
      // On a cold-started worker the stored volume may still be loading — answer
      // after the rehydrate so the popup never boots showing the default volume.
      if (hydrating) { hydrating.then(() => { snapshot.upNext = upNextMeta(); sendResponse(snapshot); }); return true; }
      snapshot.upNext = upNextMeta();
      sendResponse(snapshot);
      return true;
    case 'settings':
      ingestSettings(msg);
      broadcast();   // repeat/shuffle/autoplay change what's "up next" — refresh the chip
      return false;
    case 'setSleep':
      applySleep(typeof msg.sleepMin === 'number' ? msg.sleepMin : 0);
      broadcast();   // "end of surah" suppresses the "up next" chip
      return false;
    case 'setVolume':
      setVolume(typeof msg.value === 'number' ? msg.value : 1);
      return false;
    case 'getListenLog': {
      // Merged view: persisted day counts + the not-yet-flushed remainder, so the
      // popup's "today" progress is current to the second.
      hydrateListenLog().then(() => {
        const days = { ...listenDays };
        Object.keys(listenUnsaved).forEach((k) => { days[k] = (days[k] || 0) + listenUnsaved[k] / 1000; });
        sendResponse({ days });
      });
      return true;
    }
    case 'play':
      ingestSettings(msg);
      clearPlaylist(); // a normal single recitation leaves playlist mode
      startPlay(msg.reciterId, msg.surahNum, msg.reqId, msg.meta);
      return false;
    case 'radio':
      startRadio(msg.reqId, msg.meta);
      return false;
    case 'playPlaylist':
      ingestSettings(msg);
      if (Array.isArray(msg.playlist) && msg.playlist.length) {
        playlist = msg.playlist.map((it) => ({ reciterId: it.reciterId, surahNum: String(it.surahNum), title: it.title, artist: it.artist }));
        playlistIndex = Math.min(Math.max(0, msg.index || 0), playlist.length - 1);
        const it = playlist[playlistIndex];
        startPlay(it.reciterId, it.surahNum, msg.reqId, it.title ? { title: it.title, artist: it.artist || '' } : undefined);
      }
      return false;
    case 'nextSurah':
      // The live radio has no next/previous — and stepping would silently swap the
      // stream for whatever recitation was active before it. Ignore.
      if (snapshot.isLive) return false;
      // Lone local upload (not in a playlist): no surah list to move through — ignore.
      if (isLocalId(snapshot.reciterId) && (!playlist || !playlist.length)) return false;
      if (!advancePlaylist(1)) startPlay(snapshot.reciterId, adjacentSurahNum(1), msg.reqId);
      return false;
    case 'prevSurah':
      if (snapshot.isLive) return false;
      if (isLocalId(snapshot.reciterId) && (!playlist || !playlist.length)) return false;
      if (!advancePlaylist(-1)) startPlay(snapshot.reciterId, adjacentSurahNum(-1), msg.reqId);
      return false;
    case 'toggle':
    case 'pause':
    case 'resume':
    case 'skip':
    case 'seek':
      sendToOffscreen(msg);
      return false;
    default:
      return false;
  }
});
