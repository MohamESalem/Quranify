/* Offscreen document: hosts the real audio element so playback survives the popup
 * closing. Receives commands from the background service worker and reports back the
 * playback snapshot (time, duration, play/pause, the currently-sounding ayah).
 *
 * Per-ayah segment timestamps come from the chapter_recitations endpoint and let us
 * tell the UI which verse is currently being recited.
 *
 * Chrome closes an AUDIO_PLAYBACK offscreen document after 30 s without audio, so a
 * paused session routinely comes back to a FRESH document with nothing loaded. The
 * background therefore attaches the source it last played (`msg.source`) to every
 * resume/toggle/seek/skip, and we reload that source — at the saved position — when
 * our element is empty instead of silently ignoring the command. */

// The active element. `let`, because the live radio hands off to a fresh element
// before the stream relay cuts each connection (see the handoff section below).
let audio = document.getElementById('player');
let timings = [];        // [{from, to, key}] in ms
let curAyahKey = null;
let status = 'idle';
// True while a continuous live radio stream is playing. A live stream has no real
// duration and can't be sought, so we report duration:0 and ignore seek/skip.
let isLive = false;
// The object URL of the currently-loaded local upload (if any). We must revoke the
// previous one before creating the next, or each played upload leaks memory until
// the offscreen doc is torn down.
let curObjectUrl = null;
// Resume support: where to jump once the new source's metadata is known (an element
// can't seek before it knows the duration). Token-guarded so a late loadedmetadata
// from a previous source can't apply it.
let pendingSeek = null;  // {token, at} in seconds
// True from assigning a remote src until audio actually flows. A NETWORK media error
// in that window is retried like a failed metadata fetch; later errors are reported.
let mediaStarting = false;

// Transient-failure auto-retry. A momentary network blip while loading a remote
// recitation shouldn't strand the user on a manual "Retry" — we re-attempt the
// SAME source a couple of times with backoff before reporting a real error.
// Each load gets a fresh token; a retry for an old token is ignored once the user
// has switched sources. Definite answers (HTTP 404 "audio file missing", an API
// record without audio) are reported at once — retrying them only adds delay.
let loadToken = 0;
let curReqId = null;   // background's request id for the active source (see report())
const MAX_RETRIES = 2;
let retryCount = 0;
let retryTimer = null;
let retryLast = null;   // () => void : how to re-attempt the current source
function cancelRetry() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } retryLast = null; }
// Why the last load failed, reported with the snapshot so the popup can say "not
// available from this reciter" for a missing file instead of blaming the network.
let errorKind = null;    // 'missing' | 'network' | null
function fail(kind) { mediaStarting = false; cancelHandoff(); status = 'error'; errorKind = kind || 'network'; report('error'); }
// Schedule a retry of the current source if attempts remain; otherwise report the
// error for real. `token` guards against retrying a source the user has left.
function scheduleRetryOrFail(token, err) {
  if (token !== loadToken) return;            // user switched sources — drop it
  if (err && err.permanent) { fail('missing'); return; }
  if (retryCount >= MAX_RETRIES || !retryLast) { fail('network'); return; }
  retryCount += 1;
  const delay = 800 * retryCount;             // 800ms, then 1600ms
  const attempt = retryLast;
  retryTimer = setTimeout(() => { if (token === loadToken) attempt(); }, delay);
}
function setObjectUrl(url) {
  if (curObjectUrl && curObjectUrl !== url) { try { URL.revokeObjectURL(curObjectUrl); } catch (_) {} }
  curObjectUrl = url;
}
// Does the active element hold something resume/seek can act on?
function hasLoadedSource() { return isLive || (!!audio.src && !audio.error); }

// Live radio: the active station from the shared catalogue (catalog.js). Every
// station is a continuous MP3 stream (no metadata, no segments). The fallback is
// only for a document where catalog.js failed to load.
const CATALOG = typeof QuranCatalog !== 'undefined' ? QuranCatalog : null;
const FALLBACK_STATION = { id: 'cairo', url: 'https://quran.yousefheiba.com/api/radio', handoffMs: 100000, names: { en: 'Holy Quran Radio, Cairo', ar: 'إذاعة القرآن الكريم من القاهرة' } };
function stationFor(id) { return CATALOG ? CATALOG.stationById(id || CATALOG.DEFAULT_STATION) : FALLBACK_STATION; }
let station = stationFor(null);
// Station display strings for the OS media controls, used when a radio command
// arrives without display strings (e.g. replayed after a service-worker restart).
// The popup normally passes its localized copy of the station name.
function stationFallbackMeta() {
  const n = station.names || {};
  return { title: n.ar || n.en || 'Quranify', artist: n.en || '' };
}

/* ----------------------------------------------------------------------------
 * OS media controls (MediaSession). Chrome routes the keyboard's hardware
 * play/pause key — and the Global Media Controls widget — through the media
 * session of this offscreen document. Without metadata the OS widget shows a
 * nameless "LIVE" entry (no station name), and without explicit action handlers
 * the default pause behaviour bypasses our live-stream reconnect bookkeeping.
 * So we always publish WHAT is playing (station name / reciter + surah / upload
 * name) and own every media action ourselves.
 * -------------------------------------------------------------------------- */
const hasMediaSession = typeof navigator !== 'undefined' && 'mediaSession' in navigator;
// {title, artist} display strings for the active source, localized by the popup
// and forwarded by the background with each source command.
let currentMeta = null;
// The app icon as artwork. MediaSession only accepts http(s)/data/blob image URLs
// (a chrome-extension:// URL is dropped with a console warning, leaving the OS
// widget without art), and the CSP's connect-src doesn't allow fetching our own
// files — so the icon is drawn onto a canvas once and handed over as a data URL.
let artworkUrl = null;
(function loadArtwork() {
  if (!hasMediaSession || typeof Image === 'undefined' || typeof document.createElement !== 'function') return;
  try {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 128;
        cv.getContext('2d').drawImage(img, 0, 0, 128, 128);
        artworkUrl = cv.toDataURL('image/png');
        if (audio.src) setMediaMetadata();   // something's already showing: add the art
      } catch (_) {}
    };
    img.src = chrome.runtime.getURL('icons/icon128.png');
  } catch (_) {}
})();
function setMediaMetadata() {
  if (!hasMediaSession) return;
  try {
    const m = currentMeta || (isLive ? stationFallbackMeta() : null) || { title: 'Quranify', artist: '' };
    navigator.mediaSession.metadata = new MediaMetadata({
      title: m.title || 'Quranify',
      artist: m.artist || '',
      artwork: artworkUrl ? [{ src: artworkUrl, sizes: '128x128', type: 'image/png' }] : []
    });
  } catch (_) {}
}
function setPlaybackState() {
  if (!hasMediaSession) return;
  try { navigator.mediaSession.playbackState = (!audio.paused && !audio.ended) ? 'playing' : (audio.src ? 'paused' : 'none'); } catch (_) {}
}
// Position + duration for the OS widget's progress bar and scrubber (Chrome's
// global media controls, the Windows media overlay). Chrome advances the position
// itself while playing, so discrete changes (play, pause, seek, new duration) are
// pushed at once and the steady 'time' reports only every few seconds, to correct
// drift. A live stream has no timeline: the position state is cleared.
const POSITION_REFRESH_MS = 5000;
let positionPushedAt = 0;
function setPositionState(force) {
  if (!hasMediaSession || typeof navigator.mediaSession.setPositionState !== 'function') return;
  const now = Date.now();
  if (!force && now - positionPushedAt < POSITION_REFRESH_MS) return;
  positionPushedAt = now;
  try {
    const d = audio.duration;
    if (isLive || !isFinite(d) || !(d > 0)) { navigator.mediaSession.setPositionState(); return; }
    navigator.mediaSession.setPositionState({ duration: d, playbackRate: audio.playbackRate || 1, position: Math.max(0, Math.min(audio.currentTime || 0, d)) });
  } catch (_) {}
}
// (Re)register the media-session action handlers for the current mode. Live has
// no next/prev/seek — those handlers are removed so the OS widget doesn't offer
// dead buttons. Called at startup and whenever isLive flips.
function applyMediaActions() {
  if (!hasMediaSession) return;
  const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (_) {} };
  set('play', () => { if (audio.paused) resumeFromUser(); });
  set('pause', () => pauseFromUser());
  set('stop', () => pauseFromUser());
  if (isLive) {
    set('nexttrack', null); set('previoustrack', null);
    set('seekbackward', null); set('seekforward', null); set('seekto', null);
  } else {
    set('nexttrack', () => { chrome.runtime.sendMessage({ to: 'bg', cmd: 'nextSurah' }).catch(() => {}); });
    set('previoustrack', () => { chrome.runtime.sendMessage({ to: 'bg', cmd: 'prevSurah' }).catch(() => {}); });
    set('seekbackward', (d) => { seekBy(-((d && d.seekOffset) || 15)); });
    set('seekforward', (d) => { seekBy((d && d.seekOffset) || 15); });
    set('seekto', (d) => {
      if (!d || !isFinite(d.seekTime)) return;
      if (isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.max(0, Math.min(audio.duration, d.seekTime));
        syncAyah(); report('time');
      }
    });
  }
}
function seekBy(delta) {
  if (isLive || !audio.src || !Number.isFinite(delta)) return;
  audio.currentTime = Math.max(0, Math.min(audio.duration || 1e9, (audio.currentTime || 0) + delta));
  syncAyah(); report('time');
}

// True from the moment the user deliberately pauses until they start/resume
// playback again. Every deliberate-pause path funnels through pauseFromUser():
// the popup/background 'pause'/'toggle' commands, the OS media widget, and the
// keyboard's hardware pause key (both routed to our 'pause' action handler
// above). The live stall-recovery (reconnectRadio) must never override a
// deliberate pause — the events that follow one (buffer drain, the server
// closing the now-idle connection) look identical to a genuinely dropped
// stream, and before this guard they silently resumed playback seconds after
// the user paused.
let userPaused = false;
function pauseFromUser() {
  userPaused = true;
  if (isLive) {
    cancelRadioReconnect(); cancelHandoff();
    if (status === 'loading') status = 'ready';   // a reconnect wait was pending: nothing is loading now
  }
  const wasPaused = audio.paused;
  audio.pause();
  if (wasPaused) report('pause');   // no 'pause' event will come — say it ourselves
}
function resumeFromUser() {
  userPaused = false;
  // A live resume reopens a FRESH connection: the paused buffer holds audio
  // from before the pause, so resuming it would play stale "live" radio and
  // then stall into the reconnect path anyway. Jump straight to the broadcast.
  if (isLive) { reopenRadioFresh(); return; }
  // Mid-load the element still holds the PREVIOUS recording; the pending load
  // starts the new one itself now that userPaused is clear.
  if (status === 'loading') return;
  if (audio.src) safePlay();
}

/* ----------------------------------------------------------------------------
 * Live radio connection management.
 *
 * The Cairo stream relay closes every connection after ~121 s (measured
 * repeatedly), and any long live connection can also drop on a network blip. Two
 * layers handle it:
 *   1. Handoff (stations with `handoffMs` only — the relay): that far into each
 *      connection we open a second, muted element on a fresh connection; the
 *      moment it is actually playing we unmute it and drop the old one. The
 *      relay's cut never lands on the element you're hearing, so there's no
 *      silence — at most a jump of a few seconds to the live point.
 *   2. Reconnect: if the active connection still dies (relay down, blip, or an
 *      HTTP 500 on connect, which the mp3quran servers answer to roughly one
 *      attempt in three), reopen it — immediately on a hard end/error, after a
 *      short debounce on soft stalls (which often recover by themselves) — with
 *      capped backoff.
 * -------------------------------------------------------------------------- */
const HANDOFF_GIVEUP_MS = 15000;   // a standby that hasn't started by then is dropped
let liveSeq = 0;
function liveUrl() { const u = station.url; const sep = u.indexOf('?') === -1 ? '?' : '&'; return u + sep + '_r=' + Date.now().toString(36) + '_' + (++liveSeq); }

let handoffTimer = null;
let standby = null;      // {el, openedAt, giveUp}
let handoffRetried = false;   // one retry per connection when a standby fails to start
function armHandoff(openedAt) {
  if (handoffTimer) clearTimeout(handoffTimer);
  handoffTimer = null;
  handoffRetried = false;
  if (!station.handoffMs) return;   // a direct stream keeps its connection
  const wait = Math.max(5000, station.handoffMs - (Date.now() - (openedAt || Date.now())));
  handoffTimer = setTimeout(beginHandoff, wait);
}
function dropStandby() {
  if (!standby) return;
  clearTimeout(standby.giveUp);
  const el = standby.el; standby = null;
  try { el.pause(); el.removeAttribute('src'); el.load(); } catch (_) {}
}
function cancelHandoff() {
  if (handoffTimer) { clearTimeout(handoffTimer); handoffTimer = null; }
  dropStandby();
}
function beginHandoff() {
  handoffTimer = null;
  if (!isLive || userPaused || audio.paused || standby) return;
  const el = new Audio();
  el.preload = 'auto';
  el.muted = true;                 // silent until it takes over
  el.volume = audio.volume;
  wireAudio(el);                   // generic listeners ignore it until it's active
  const retryOnce = () => {
    dropStandby();
    if (handoffRetried || !isLive || userPaused || audio.paused) return;
    handoffRetried = true;
    handoffTimer = setTimeout(beginHandoff, 3000);
  };
  standby = { el, openedAt: Date.now(), giveUp: setTimeout(retryOnce, HANDOFF_GIVEUP_MS) };
  const token = loadToken;
  el.addEventListener('playing', function takeOver() {
    el.removeEventListener('playing', takeOver);
    if (!standby || standby.el !== el) return;
    if (!isLive || userPaused || token !== loadToken) { dropStandby(); return; }
    clearTimeout(standby.giveUp);
    const openedAt = standby.openedAt;
    standby = null;
    const old = audio;
    audio = el;
    el.volume = old.volume;
    el.muted = false;
    try { old.pause(); old.removeAttribute('src'); old.load(); } catch (_) {}
    cancelRadioReconnect();
    status = 'ready';
    armHandoff(openedAt);
    report('play');
  });
  el.src = liveUrl();
  el.play().catch(() => { if (standby && standby.el === el) retryOnce(); });
}

let radioReconnectTimer = null;
let radioReconnectHard = false;   // is the pending reconnect for a hard drop?
let radioReconnectTries = 0;
// A soft stall ('waiting'/'stalled') gets this long to recover by itself before we
// reconnect: a needless reconnect costs seconds of rebuffering on a fresh connection
// (measured: ~8 s), while most live-stream hiccups clear within a second or two.
const SOFT_STALL_GRACE_MS = 6000;
// True for a brief window while we're tearing down and reopening the stream ourselves.
// Reassigning audio.src + load() fires its own 'emptied'/'stalled' events; this flag
// stops those self-inflicted events from scheduling a redundant second reconnect.
let radioReopening = false;
let connSeq = 0;           // bumps per live connection attempt (see openLiveConnection)
// Attempts in the CURRENT outage (reset whenever audio flows again) — decides the
// grace/immediate/backoff delay. radioReconnectTries is the overall budget, which
// only refills after steady playback, so a flapping stream still ends in an error.
let radioAttempt = 0;
let steadyTimer = null;    // resets the reconnect budget after steady playback
// Up to ~20 s of escalating retries before giving up: 0 s, then 0.8 s, 1.2 s, …
// capped at 3 s. Quick early retries matter because a refused connect (HTTP 500)
// usually succeeds on the very next attempt.
const RADIO_MAX_RECONNECT = 10;
function cancelRadioReconnect() {
  if (radioReconnectTimer) { clearTimeout(radioReconnectTimer); radioReconnectTimer = null; }
  if (steadyTimer) { clearTimeout(steadyTimer); steadyTimer = null; }
  radioReconnectTries = 0; radioAttempt = 0;
  radioReconnectHard = false;
  radioReopening = false;
}
// Point the active element at a fresh live connection and start it.
function openLiveConnection() {
  const seq = ++connSeq;
  radioReopening = true;                          // suppress our own teardown events
  audio.src = liveUrl();
  audio.load();
  status = 'ready';
  armHandoff(Date.now());
  audio.play()
    .then(() => { if (seq !== connSeq) return; radioReopening = false; report('play'); })
    .catch((e) => {
      if (seq !== connSeq) return;                 // a newer connection replaced this one
      radioReopening = false;
      if (e && e.name === 'AbortError') return;   // interrupted by our own load / a pause
      reconnectRadio(true);
    });
}
// Deliberate live start/resume: tear down whatever connection state is left and
// open a brand-new stream request (cache-buster forces a fresh connection).
function reopenRadioFresh() {
  cancelRadioReconnect(); cancelHandoff();
  status = 'loading'; report('loading');
  openLiveConnection();
}
// Reopen the live stream after a drop. `hard` = the connection is definitely gone
// ('ended'/'error'): retry at once. Soft stalls ('waiting'/'stalled'/'emptied') get
// a grace period first, since they usually recover on their own and the 'playing'
// event then cancels the pending reconnect. A hard drop preempts a pending grace.
function reconnectRadio(hard) {
  if (!isLive) return;
  if (userPaused) return;  // a deliberate pause is not a dropped stream — stay paused
  if (radioReopening) return;                      // we're reopening it ourselves
  if (radioReconnectTimer) {
    if (!hard || radioReconnectHard) return;       // a reconnect is already scheduled
    clearTimeout(radioReconnectTimer); radioReconnectTimer = null;
    radioReconnectTries = Math.max(0, radioReconnectTries - 1);
    radioAttempt = Math.max(0, radioAttempt - 1);
  }
  if (steadyTimer) { clearTimeout(steadyTimer); steadyTimer = null; }
  if (radioReconnectTries >= RADIO_MAX_RECONNECT) { fail(); return; }
  dropStandby();           // the reconnect replaces any half-open handoff
  radioReconnectTries += 1; radioAttempt += 1;
  radioReconnectHard = !!hard;
  const backoff = Math.min(400 * radioAttempt, 3000);
  const delay = radioAttempt === 1 ? (hard ? 0 : SOFT_STALL_GRACE_MS) : backoff;
  status = 'loading'; report('loading');
  radioReconnectTimer = setTimeout(() => {
    radioReconnectTimer = null;
    if (!isLive || userPaused) return;            // user left / paused meanwhile
    openLiveConnection();
  }, delay);
}

function report(evt) {
  setPlaybackState();   // keep the OS media widget's play/pause glyph in sync
  setPositionState(evt !== 'time');
  // While a new source is loading, the element still holds the PREVIOUS one (the
  // API lookup comes first), so its time and duration describe the wrong track.
  // Reporting them made the player show the old duration mid-load — and would
  // file the old track's position under the new one (remembered positions).
  const loadingNew = status === 'loading';
  chrome.runtime.sendMessage({
    to: 'bg', evt, reqId: curReqId,
    snapshot: {
      playing: !audio.paused && !audio.ended,
      elapsed: loadingNew ? 0 : (audio.currentTime || 0),
      duration: (isLive || loadingNew) ? 0 : (isFinite(audio.duration) ? audio.duration : 0),
      curAyahKey, status, isLive,
      errorKind: status === 'error' ? errorKind : null
    }
  }).catch(() => {});
}

function syncAyah() {
  if (!timings.length) return;
  const ms = (audio.currentTime || 0) * 1000;
  let seg = timings.find((t) => ms >= t.from && ms < t.to);
  if (!seg) seg = ms >= timings[timings.length - 1].to ? timings[timings.length - 1] : timings[0];
  if (seg && seg.key !== curAyahKey) { curAyahKey = seg.key; report('ayah'); }
}

// Jump to the pending resume position once the duration is known. Positions in the
// first second or the last few seconds start from the top instead (resuming 2 s
// before the end would just end the track again).
function applyPendingSeek() {
  if (!pendingSeek || pendingSeek.token !== loadToken) return;
  const at = pendingSeek.at; pendingSeek = null;
  const d = audio.duration;
  if (isFinite(d) && d > 0 && at > 1 && at < d - 5) { audio.currentTime = at; syncAyah(); report('time'); }
}

// Every listener ignores events from any element that isn't the active one (a
// standby still connecting, or the old element being torn down after a handoff).
function wireAudio(el) {
  el.addEventListener('timeupdate', () => { if (el === audio) { syncAyah(); report('time'); } });
  el.addEventListener('durationchange', () => { if (el === audio) report('duration'); });
  el.addEventListener('loadedmetadata', () => { if (el === audio) applyPendingSeek(); });
  el.addEventListener('loadeddata', () => { if (el === audio) mediaStarting = false; });
  el.addEventListener('play', () => { if (el === audio) { status = 'ready'; report('play'); } });
  el.addEventListener('pause', () => { if (el === audio) report('pause'); });
  // Audio is actually flowing again — a live stream has recovered, so clear any pending
  // reconnect and reset the backoff budget for the next stall.
  el.addEventListener('playing', () => {
    if (el !== audio) return;
    mediaStarting = false;
    if (isLive) {
      if (radioReconnectTimer) { clearTimeout(radioReconnectTimer); radioReconnectTimer = null; }
      radioReconnectHard = false; radioReopening = false; radioAttempt = 0;
      if (steadyTimer) clearTimeout(steadyTimer);
      steadyTimer = setTimeout(() => { steadyTimer = null; radioReconnectTries = 0; }, 10000);
    }
    // 'playing' (audio really flows) — unlike 'play', which fires on the request —
    // is what tells the background a source is good (playlist error-skip budget).
    status = 'ready'; report('playing');
  });
  // A live stream that stalls, empties its buffer, or "ends" (the server closed the
  // continuous connection) hasn't really finished — silently reopen it. For non-live
  // sources these are normal (e.g. a finished surah genuinely 'ended').
  el.addEventListener('ended', () => { if (el !== audio) return; if (isLive) { reconnectRadio(true); return; } if (status === 'loading') return; report('ended'); });
  el.addEventListener('stalled', () => { if (el === audio && isLive && !radioReopening) reconnectRadio(false); });
  el.addEventListener('waiting', () => { if (el === audio && isLive && !radioReopening) reconnectRadio(false); });
  el.addEventListener('emptied', () => { if (el === audio && isLive && !radioReopening) reconnectRadio(false); });
  // A NETWORK error before a remote source has started is treated as transient and
  // routed through the retry path; any other media error (missing file, unsupported
  // format) — or an error after playback started, or with no retry plan (a local
  // upload) — is reported straight away. A live-stream error is a dropped connection.
  el.addEventListener('error', () => {
    if (el !== audio) return;
    if (isLive) { reconnectRadio(true); return; }
    if (status === 'loading') return;   // the previous source's element, mid-swap
    const code = el.error && el.error.code;
    if (mediaStarting && retryLast && code === 2 /* MEDIA_ERR_NETWORK */) { scheduleRetryOrFail(loadToken); return; }
    // MEDIA_ERR_SRC_NOT_SUPPORTED while starting = the file isn't there (404).
    fail(mediaStarting && code === 4 ? 'missing' : 'network');
  });
}
wireAudio(audio);

// 12 s cap: a hung request must surface as an error, not an endless spinner. The
// thrown error carries the HTTP status; 4xx answers (except timeout/rate-limit) are
// definite, so they skip the retry path.
const FETCH_TIMEOUT_MS = 12000;
async function fetchJSON(u) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(u, { signal: ctl.signal });
    if (!r.ok) {
      const e = new Error('http ' + r.status);
      e.status = r.status;
      e.permanent = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
      throw e;
    }
    return await r.json();
  } finally { clearTimeout(timer); }
}

// Some recitations listed by Quran.com hand out a broken audio_url (the file 404s
// on the CDN). For those we bypass the API and build a known-good per-surah URL.
// These sources have no per-ayah segment data, so verse sync is unavailable for
// them (the reciter is flagged noSync in popup.js so the UI reflects that).
// test/catalog-check.js --overrides probes every file these builders produce.
const URL_OVERRIDES = {
  // 8 = Mohamed Siddiq al-Minshawi (Mujawwad). api.quran.com serves
  // siddiq_al-minshawi/mujawwad/NNN.mp3, which is missing on the CDN.
  8: (surahNum) => `https://download.quranicaudio.com/quran/minshawi_mujawwad/${String(surahNum).padStart(3, '0')}.mp3`,
  // 159 = Maher al-Mu'aiqly. The API's default (year1440) recording was disliked;
  // route to the complete 256kbps set (chapter-recitation id 65, folder maher_256)
  // instead. That set lacks Al-Ma'idah (005.mp3 is a 404), so surah 5 alone falls
  // back to the year1440 file. We keep the catalog id 159 so existing favourites/
  // history still resolve.
  159: (surahNum) => Number(surahNum) === 5
    ? 'https://download.quranicaudio.com/quran/maher_almu3aiqly/year1440/005.mp3'
    : `https://download.quranicaudio.com/quran/maher_256/${String(surahNum).padStart(3, '0')}.mp3`,
  // 243 = Abdullah al-Mousa. Not on the Quran.com API at all — sourced from
  // mp3quran.net (complete 114-surah Hafs murattal set), whose old server14 URLs
  // now 301 to this CDN path. Host is whitelisted in the manifest CSP
  // (*.mp3quran.net). No per-ayah segments, so the reciter is flagged noSync.
  243: (surahNum) => `https://cdn.mp3quran.net/audio/abdullah-mousa/r1/${String(surahNum).padStart(3, '0')}.mp3`
};

// audio.play() returns a promise that can REJECT (autoplay policy, interrupted
// load) without firing an 'error' event. If we don't catch it, the rejection is
// swallowed and the UI's play button is left stuck. Catch it and report the real
// paused state so the popup stays in sync.
function safePlay() {
  const p = audio.play();
  if (p && typeof p.catch === 'function') p.catch(() => report('pause'));
}

// Reset per-source state before any new load. Invalidates pending retries, live
// reconnects, a radio handoff and a pending resume seek from the previous source.
function beginLoad() {
  cancelRetry(); cancelRadioReconnect(); cancelHandoff();
  pendingSeek = null; mediaStarting = false; errorKind = null;
  userPaused = false;
  // Stop the old recording now: the new one's API lookup can take seconds, and
  // hearing the old one meanwhile (or having it END and auto-advance past the
  // user's pick) was wrong.
  try { if (!audio.paused) audio.pause(); } catch (_) {}
  return ++loadToken;
}

// Play a live radio station's continuous stream. No API metadata, no per-ayah
// segments, no seekable duration — just point the element at the stream and play.
function loadRadio(stationId) {
  beginLoad();
  station = stationFor(stationId);
  status = 'loading'; curAyahKey = null; timings = []; isLive = true; setObjectUrl(null); report('loading');
  setMediaMetadata(); applyMediaActions();
  openLiveConnection();
}

// A local upload's id is a string "u_..." (built-in reciter ids are numbers).
function isLocalId(reciterId) { return typeof reciterId === 'string' && reciterId.indexOf('u_') === 0; }

// Play a user-uploaded recitation stored in IndexedDB. No API, no per-ayah
// timing (uploads are noSync). We turn the stored Blob into an object URL and
// point the element at it; the previous object URL is revoked first.
async function loadLocal(uploadId, resumeAt) {
  // Capture this load's token. The DB read below is async, so a SECOND upload tap
  // can start while we await — without re-checking the token after the await, the
  // slower-resolving load would overwrite audio.src and we'd play the wrong file.
  const token = beginLoad();   // a local blob load isn't a network op — no retry plan
  status = 'loading'; curAyahKey = null; timings = []; isLive = false; report('loading');
  setMediaMetadata(); applyMediaActions();
  try {
    if (typeof TelawatDB === 'undefined') throw new Error('TelawatDB unavailable');
    const rec = await TelawatDB.getUpload(uploadId);
    if (token !== loadToken) return;   // a newer source was requested mid-fetch
    if (!rec || !rec.blob) { fail('missing'); return; }       // deleted or corrupt
    const url = URL.createObjectURL(rec.blob);
    setObjectUrl(url);
    pendingSeek = resumeAt > 0 ? { token, at: resumeAt } : null;
    audio.src = url;
    status = 'ready';
    if (userPaused) { report('pause'); return; }   // paused (sleep timer, media key) while loading
    try { await audio.play(); if (token === loadToken) report('play'); }
    catch (_) { if (token === loadToken && !audio.error) report('pause'); }   // ready but couldn't auto-start
  } catch (e) {
    if (token === loadToken) fail();
  }
}

function loadAndPlay(reciterId, surahNum, resumeAt) {
  if (isLocalId(reciterId)) { loadLocal(reciterId, resumeAt); return; }
  // Fresh load: invalidate any pending retry from a previous source and reset the
  // retry budget. retryLast captures how to re-attempt THIS exact source.
  const token = beginLoad();
  retryCount = 0;
  retryLast = () => attempt(token);

  async function attempt(tk) {
    if (tk !== loadToken) return;             // user switched sources mid-retry
    status = 'loading'; curAyahKey = null; timings = []; isLive = false; setObjectUrl(null); report('loading');
    setMediaMetadata(); applyMediaActions();
    try {
      const override = URL_OVERRIDES[reciterId];
      // A surah Quran.com has no file for, which the same reciter's mp3quran.net
      // set does have (catalog.js FILLS).
      const fill = CATALOG && CATALOG.fillUrl ? CATALOG.fillUrl(reciterId, surahNum) : null;
      let src;
      if (override) {
        // Skip the API entirely — its audio_url is broken for this reciter.
        src = override(surahNum);
      } else if (fill) {
        src = fill;
      } else {
        const data = await fetchJSON(`https://api.quran.com/api/v4/chapter_recitations/${reciterId}/${surahNum}?segments=true`);
        if (tk !== loadToken) return;          // a newer source was requested
        const af = data.audio_file || {};
        if (!af.audio_url) { const e = new Error('no audio_url'); e.permanent = true; throw e; }
        src = af.audio_url;
        // Per-ayah timestamps are calibrated to Quran.com's own "qdc" master
        // recordings. Many reciters' audio_url instead points at an older
        // quranicaudio.com/quran/<folder>/NNN.mp3 file — a DIFFERENT recording of
        // a different length — so applying the qdc timestamps to it makes the
        // highlighted ayah drift out of sync. Only trust the timestamps when the
        // audio we're about to play is the matching qdc source; otherwise treat
        // this reciter as no-sync (the popup flags these noSync to match).
        const synced = /\/qdc\//.test(src);
        timings = synced ? (af.timestamps || []).map((t) => ({ from: t.timestamp_from, to: t.timestamp_to, key: t.verse_key })) : [];
      }
      pendingSeek = resumeAt > 0 ? { token: tk, at: resumeAt } : null;
      mediaStarting = true;
      audio.src = src;
      status = 'ready';
      if (userPaused) { report('pause'); return; }   // paused (sleep timer, media key) while loading
      try {
        await audio.play();
        if (tk === loadToken) report('play');
      } catch (_) {
        // The media loaded but couldn't auto-start (e.g. autoplay policy), or the
        // load itself failed — the 'error' listener owns that case. Otherwise it's
        // ready: report paused so the user can press play.
        if (tk === loadToken && !audio.error) report('pause');
      }
    } catch (e) {
      // Failure to fetch metadata / no audio_url — retry transient ones before failing.
      scheduleRetryOrFail(tk, e);
    }
  }
  attempt(token);
}

// Reload the source the background last played when our element is empty (Chrome
// closed the previous document), starting at `at` seconds.
function loadFromSource(source, at) {
  if (!source) return false;
  if (source.meta) currentMeta = source.meta;
  if (typeof source.reqId === 'number') curReqId = source.reqId;
  if (source.isLive) { loadRadio(source.stationId); return true; }
  if (source.reciterId == null || source.surahNum == null) return false;
  loadAndPlay(source.reciterId, source.surahNum, at || 0);
  return true;
}

// Unload everything (the source was deleted): silence, release the blob, idle.
function stopAll() {
  beginLoad();
  userPaused = true;
  isLive = false; timings = []; curAyahKey = null; currentMeta = null;
  status = 'idle';
  try { audio.pause(); audio.removeAttribute('src'); audio.load(); } catch (_) {}
  setObjectUrl(null);
  if (hasMediaSession) { try { navigator.mediaSession.metadata = null; } catch (_) {} }
  applyMediaActions();
  report('stop');
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.to !== 'offscreen') return;
  // The background stamps its persisted volume onto every command it forwards, so
  // a freshly (re)created offscreen document — whose element resets to volume 1 —
  // is corrected before/with the first playback command. Applied for ALL commands.
  if (typeof msg.volume === 'number' && isFinite(msg.volume)) {
    audio.volume = Math.max(0, Math.min(1, msg.volume));
  }
  // Source commands carry localized display strings for the OS media controls.
  if (msg.cmd === 'radio' || msg.cmd === 'play') { currentMeta = msg.meta || null; curReqId = typeof msg.reqId === 'number' ? msg.reqId : null; }
  const src = msg.source || null;
  switch (msg.cmd) {
    case 'setVolume': break;   // volume already applied above; nothing else to do
    case 'radio': loadRadio(msg.stationId); break;
    case 'play': loadAndPlay(msg.reciterId, msg.surahNum, msg.resumeAt || 0); break;
    // Deliberate pause/resume funnel through the shared user-intent helpers so
    // every path (popup UI, sleep timer, hardware keys, OS media widget) gets the
    // same treatment: pause disarms the live auto-reconnect, resume reopens a
    // fresh live connection instead of playing the stale pre-pause buffer. With
    // nothing loaded (a fresh document), resume reloads the background's source.
    case 'toggle':
      // Mid-load the element is silent either way: toggle the INTENT, which the
      // pending load honours when it finishes.
      if (status === 'loading' && !isLive) { if (userPaused) resumeFromUser(); else pauseFromUser(); break; }
      if (!audio.paused && !audio.ended) pauseFromUser();
      else if (hasLoadedSource()) resumeFromUser();
      else loadFromSource(src, src && src.elapsed);
      break;
    case 'pause': pauseFromUser(); break;
    case 'resume':
      if (!audio.paused && !audio.ended) break;
      if (hasLoadedSource()) resumeFromUser();
      else loadFromSource(src, src && src.elapsed);
      break;
    case 'skip':
      if (isLive) break;
      if (hasLoadedSource()) seekBy(msg.delta);
      else if (src && !src.isLive) loadFromSource(src, Math.max(0, (src.elapsed || 0) + (msg.delta || 0)));
      break;
    case 'seek':
      if (isLive) break;   // a live stream isn't seekable
      if (!Number.isFinite(msg.ratio)) break;
      if (hasLoadedSource() && isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.max(0, Math.min(audio.duration, msg.ratio * audio.duration));
        syncAyah(); report('time');
      } else if (!hasLoadedSource() && src && !src.isLive && src.duration > 0) {
        loadFromSource(src, msg.ratio * src.duration);
      }
      break;
    // Back to 0:00 — repeat-one, and "Start over" after an automatic resume. A
    // resume seek still waiting for metadata must not fire after this.
    case 'restart':
      if (hasLoadedSource() && !isLive) { pendingSeek = null; audio.currentTime = 0; safePlay(); }
      else if (!hasLoadedSource() && src && !src.isLive) loadFromSource(src, 0);
      break;
    case 'stop': stopAll(); break;
  }
});

// Own the media-session actions from the start, so the very first hardware
// play/pause keypress already routes through our handlers.
applyMediaActions();
