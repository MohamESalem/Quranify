/* Offscreen document: hosts the real <audio> element so playback survives the popup
 * closing. Receives commands from the background service worker and reports back the
 * playback snapshot (time, duration, play/pause, the currently-sounding ayah).
 *
 * Per-ayah segment timestamps come from the chapter_recitations endpoint and let us
 * tell the UI which verse is currently being recited. */

const audio = document.getElementById('player');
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

// Transient-failure auto-retry. A momentary network blip while loading a remote
// recitation shouldn't strand the user on a manual "Retry" — we re-attempt the
// SAME source a couple of times with backoff before reporting a real error.
// Each load gets a fresh token; a retry for an old token is ignored once the user
// has switched sources, and we only retry while still in the loading phase (a drop
// AFTER playback started is left alone rather than silently restarting from 0).
let loadToken = 0;
const MAX_RETRIES = 2;
let retryCount = 0;
let retryTimer = null;
let retryLast = null;   // () => void : how to re-attempt the current source
function cancelRetry() { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } retryLast = null; }
// Schedule a retry of the current source if attempts remain; otherwise report the
// error for real. `token` guards against retrying a source the user has left.
function scheduleRetryOrFail(token) {
  if (token !== loadToken) return;            // user switched sources — drop it
  if (retryCount >= MAX_RETRIES || !retryLast) { status = 'error'; report('error'); return; }
  retryCount += 1;
  const delay = 800 * retryCount;             // 800ms, then 1600ms
  const attempt = retryLast;
  retryTimer = setTimeout(() => { if (token === loadToken) attempt(); }, delay);
}
function setObjectUrl(url) {
  if (curObjectUrl && curObjectUrl !== url) { try { URL.revokeObjectURL(curObjectUrl); } catch (_) {} }
  curObjectUrl = url;
}

// Cairo live Quran radio — a continuous MP3 stream (no metadata, no segments).
const RADIO_URL = 'https://quran.yousefheiba.com/api/radio';
// Station display strings for the OS media controls, used when a radio command
// arrives without display strings (e.g. replayed after a service-worker restart).
// The popup normally passes its localized copy of the same station name.
const RADIO_FALLBACK_META = {
  title: 'إذاعة القرآن الكريم من القاهرة',
  artist: 'Holy Quran Radio — Cairo'
};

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
function setMediaMetadata() {
  if (!hasMediaSession) return;
  try {
    const m = currentMeta || (isLive ? RADIO_FALLBACK_META : null) || { title: 'Quranify', artist: '' };
    navigator.mediaSession.metadata = new MediaMetadata({
      title: m.title || 'Quranify',
      artist: m.artist || '',
      artwork: [{ src: chrome.runtime.getURL('icons/icon128.png'), sizes: '128x128', type: 'image/png' }]
    });
  } catch (_) {}
}
function setPlaybackState() {
  if (!hasMediaSession) return;
  try { navigator.mediaSession.playbackState = (!audio.paused && !audio.ended) ? 'playing' : 'paused'; } catch (_) {}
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
  if (isLive) return;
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
  if (isLive) cancelRadioReconnect();
  audio.pause();
}
function resumeFromUser() {
  userPaused = false;
  // A live resume reopens a FRESH connection: the paused buffer holds audio
  // from before the pause, so resuming it would play stale "live" radio and
  // then stall into the reconnect path anyway. Jump straight to the broadcast.
  if (isLive) { reopenRadioFresh(); return; }
  if (audio.src) safePlay();
}
// Deliberate live start/resume: tear down whatever connection state is left and
// open a brand-new stream request (cache-buster forces a fresh connection).
function reopenRadioFresh() {
  cancelRadioReconnect();
  radioReopening = true;
  status = 'loading'; report('loading');
  const sep = RADIO_URL.indexOf('?') === -1 ? '?' : '&';
  audio.src = RADIO_URL + sep + '_r=' + (++loadToken);
  audio.load();
  status = 'ready';
  audio.play()
    .then(() => { radioReopening = false; report('play'); })
    .catch(() => { radioReopening = false; reconnectRadio(); });
}

// Live-stream stall recovery. A long-running live <audio> connection routinely drops
// (server idle-timeout, network blip, buffer underrun) after a minute or two. When it
// does, the element goes silent but stays paused=false — the UI keeps showing "playing"
// with no sound. We listen for stall signals and silently reopen a FRESH connection to
// the stream, with capped backoff so a truly-down server doesn't spin forever.
let radioReconnectTimer = null;
let radioReconnectTries = 0;
// True for a brief window while we're tearing down and reopening the stream ourselves.
// Reassigning audio.src + load() fires its own 'emptied'/'stalled' events; this flag
// stops those self-inflicted events from scheduling a redundant second reconnect.
let radioReopening = false;
const RADIO_MAX_RECONNECT = 6;     // ~ up to 30s of escalating retries before giving up
function cancelRadioReconnect() {
  if (radioReconnectTimer) { clearTimeout(radioReconnectTimer); radioReconnectTimer = null; }
  radioReconnectTries = 0;
  radioReopening = false;
}
// Reopen the live stream after a stall. We append a cache-buster query param so the
// browser opens a brand-new request instead of resuming the dead/exhausted connection.
function reconnectRadio() {
  if (!isLive) return;
  if (userPaused) return;  // a deliberate pause is not a dropped stream — stay paused
  if (radioReconnectTimer || radioReopening) return;  // a reconnect is already in flight
  if (radioReconnectTries >= RADIO_MAX_RECONNECT) { status = 'error'; report('error'); return; }
  radioReconnectTries += 1;
  const delay = Math.min(800 * radioReconnectTries, 5000);
  status = 'loading'; report('loading');
  radioReconnectTimer = setTimeout(() => {
    radioReconnectTimer = null;
    if (!isLive) return;                            // user left the radio meanwhile
    radioReopening = true;                          // suppress our own teardown events
    const sep = RADIO_URL.indexOf('?') === -1 ? '?' : '&';
    audio.src = RADIO_URL + sep + '_r=' + loadToken + '_' + radioReconnectTries;
    audio.load();
    status = 'ready';
    audio.play()
      .then(() => { radioReopening = false; report('play'); })
      .catch(() => { radioReopening = false; reconnectRadio(); });
  }, delay);
}

function report(evt) {
  setPlaybackState();   // keep the OS media widget's play/pause glyph in sync
  chrome.runtime.sendMessage({
    to: 'bg', evt,
    snapshot: {
      playing: !audio.paused && !audio.ended,
      elapsed: audio.currentTime || 0,
      duration: isLive ? 0 : (isFinite(audio.duration) ? audio.duration : 0),
      curAyahKey, status, isLive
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

audio.addEventListener('timeupdate', () => { syncAyah(); report('time'); });
audio.addEventListener('durationchange', () => report('duration'));
audio.addEventListener('play', () => { status = 'ready'; report('play'); });
audio.addEventListener('pause', () => report('pause'));
// Audio is actually flowing again — a live stream has recovered, so clear any pending
// reconnect and reset the backoff budget for the next stall.
audio.addEventListener('playing', () => { if (isLive) cancelRadioReconnect(); status = 'ready'; report('play'); });

// A live stream that stalls, empties its buffer, or "ends" (the server closed the
// continuous connection) hasn't really finished — silently reopen it. For non-live
// sources these are normal (e.g. a finished surah genuinely 'ended').
audio.addEventListener('ended', () => { if (isLive) { reconnectRadio(); return; } report('ended'); });
audio.addEventListener('stalled', () => { if (isLive && !radioReopening) reconnectRadio(); });
audio.addEventListener('waiting', () => { if (isLive && !radioReopening) reconnectRadio(); });
audio.addEventListener('emptied', () => { if (isLive && !radioReopening) reconnectRadio(); });
// A media error while we're still loading a remote source is treated as transient
// and routed through the retry path; an error after playback has started (or with
// no retry plan, e.g. a local upload) is reported straight away. A live-stream error
// at any point is a dropped connection — reconnect rather than failing.
audio.addEventListener('error', () => {
  if (isLive) { reconnectRadio(); return; }
  if (status === 'loading' && retryLast) { scheduleRetryOrFail(loadToken); return; }
  status = 'error'; report('error');
});

async function fetchJSON(u) { const r = await fetch(u); if (!r.ok) throw new Error('http ' + r.status); return r.json(); }

// Some recitations listed by Quran.com hand out a broken audio_url (the file 404s
// on the CDN). For those we bypass the API and build a known-good per-surah URL.
// These sources have no per-ayah segment data, so verse sync is unavailable for
// them (the reciter is flagged noSync in popup.js so the UI reflects that).
const URL_OVERRIDES = {
  // 8 = Mohamed Siddiq al-Minshawi (Mujawwad). api.quran.com serves
  // siddiq_al-minshawi/mujawwad/NNN.mp3, which is missing on the CDN.
  8: (surahNum) => `https://download.quranicaudio.com/quran/minshawi_mujawwad/${String(surahNum).padStart(3, '0')}.mp3`,
  // 159 = Maher al-Mu'aiqly. The API's default (year1440) recording was disliked;
  // route to the complete 256kbps set (chapter-recitation id 65, folder maher_256)
  // instead. We keep the catalog id 159 so existing favourites/history still resolve.
  159: (surahNum) => `https://download.quranicaudio.com/quran/maher_256/${String(surahNum).padStart(3, '0')}.mp3`,
  // 243 = Abdullah al-Mousa. Not on the Quran.com API at all — sourced from
  // mp3quran.net (complete 114-surah Hafs murattal set). Host is whitelisted in
  // manifest CSP. No per-ayah segments, so the reciter is flagged noSync.
  243: (surahNum) => `https://server14.mp3quran.net/mousa/Rewayat-Hafs-A-n-Assem/${String(surahNum).padStart(3, '0')}.mp3`
};

// audio.play() returns a promise that can REJECT (autoplay policy, interrupted
// load) without firing an 'error' event. If we don't catch it, the rejection is
// swallowed and the UI's play button is left stuck. Catch it and report the real
// paused state so the popup stays in sync.
function safePlay() {
  const p = audio.play();
  if (p && typeof p.catch === 'function') p.catch(() => report('pause'));
}

// Play the continuous live radio stream. No API metadata, no per-ayah segments,
// no seekable duration — just point <audio> at the stream and play.
async function loadRadio() {
  cancelRetry(); cancelRadioReconnect(); ++loadToken;   // fresh start: drop any pending reconnect
  userPaused = false;
  status = 'loading'; curAyahKey = null; timings = []; isLive = true; setObjectUrl(null); report('loading');
  setMediaMetadata(); applyMediaActions();
  try {
    audio.src = RADIO_URL;
    status = 'ready';
    try { await audio.play(); report('play'); }
    catch (_) { report('pause'); }   // ready but couldn't auto-start
  } catch (e) {
    status = 'error'; report('error');
  }
}

// A local upload's id is a string "u_..." (built-in reciter ids are numbers).
function isLocalId(reciterId) { return typeof reciterId === 'string' && reciterId.indexOf('u_') === 0; }

// Play a user-uploaded recitation stored in IndexedDB. No API, no per-ayah
// timing (uploads are noSync). We turn the stored Blob into an object URL and
// point <audio> at it; the previous object URL is revoked first.
async function loadLocal(uploadId) {
  // Capture this load's token. The DB read below is async, so a SECOND upload tap
  // can start while we await — without re-checking the token after the await, the
  // slower-resolving load would overwrite audio.src and we'd play the wrong file.
  cancelRetry(); cancelRadioReconnect();
  const token = ++loadToken;   // a local blob load isn't a network op — no retry plan
  userPaused = false;
  status = 'loading'; curAyahKey = null; timings = []; isLive = false; report('loading');
  setMediaMetadata(); applyMediaActions();
  try {
    if (typeof TelawatDB === 'undefined') throw new Error('TelawatDB unavailable');
    const rec = await TelawatDB.getUpload(uploadId);
    if (token !== loadToken) return;   // a newer source was requested mid-fetch
    if (!rec || !rec.blob) throw new Error('upload missing'); // deleted or corrupt
    const url = URL.createObjectURL(rec.blob);
    setObjectUrl(url);
    audio.src = url;
    audio.currentTime = 0;
    status = 'ready';
    try { await audio.play(); if (token === loadToken) report('play'); }
    catch (_) { if (token === loadToken) report('pause'); }   // ready but couldn't auto-start
  } catch (e) {
    if (token === loadToken) { status = 'error'; report('error'); }
  }
}

async function loadAndPlay(reciterId, surahNum) {
  if (isLocalId(reciterId)) { loadLocal(reciterId); return; }
  // Fresh load: invalidate any pending retry from a previous source and reset the
  // retry budget. retryLast captures how to re-attempt THIS exact source.
  cancelRetry(); cancelRadioReconnect();
  const token = ++loadToken;
  userPaused = false;
  retryCount = 0;
  retryLast = () => attempt(token);

  async function attempt(tk) {
    if (tk !== loadToken) return;             // user switched sources mid-retry
    status = 'loading'; curAyahKey = null; timings = []; isLive = false; setObjectUrl(null); report('loading');
    setMediaMetadata(); applyMediaActions();
    try {
      const override = URL_OVERRIDES[reciterId];
      let src;
      if (override) {
        // Skip the API entirely — its audio_url is broken for this reciter.
        src = override(surahNum);
      } else {
        const data = await fetchJSON(`https://api.quran.com/api/v4/chapter_recitations/${reciterId}/${surahNum}?segments=true`);
        if (tk !== loadToken) return;          // a newer source was requested
        const af = data.audio_file || {};
        if (!af.audio_url) throw new Error('no audio_url');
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
      audio.src = src;
      audio.currentTime = 0;
      status = 'ready';
      try {
        await audio.play();
        report('play');
      } catch (_) {
        // The media loaded but couldn't auto-start (e.g. autoplay policy). It's
        // ready — report paused so the user can press play, not an error.
        report('pause');
      }
    } catch (e) {
      // Failure to fetch metadata / no audio_url — retry transiently before failing.
      scheduleRetryOrFail(tk);
    }
  }
  attempt(token);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.to !== 'offscreen') return;
  // The background stamps its persisted volume onto every command it forwards, so
  // a freshly (re)created offscreen document — whose <audio> resets to volume 1 —
  // is corrected before/with the first playback command. Applied for ALL commands.
  if (typeof msg.volume === 'number' && isFinite(msg.volume)) {
    audio.volume = Math.max(0, Math.min(1, msg.volume));
  }
  // Source commands carry localized display strings for the OS media controls.
  if (msg.cmd === 'radio' || msg.cmd === 'play') currentMeta = msg.meta || null;
  switch (msg.cmd) {
    case 'setVolume': break;   // volume already applied above; nothing else to do
    case 'radio': loadRadio(); break;
    case 'play': loadAndPlay(msg.reciterId, msg.surahNum); break;
    // Deliberate pause/resume funnel through the shared user-intent helpers so
    // every path (popup UI, sleep timer, hardware keys, OS media widget) gets the
    // same treatment: pause disarms the live auto-reconnect, resume reopens a
    // fresh live connection instead of playing the stale pre-pause buffer.
    case 'toggle':
      if (audio.paused) { if (isLive || audio.src) resumeFromUser(); }
      else pauseFromUser();
      break;
    case 'pause': pauseFromUser(); break;
    case 'resume': if (audio.paused && (isLive || audio.src)) resumeFromUser(); break;
    case 'skip':
      seekBy(msg.delta);
      break;
    case 'seek':
      if (isLive) break;   // a live stream isn't seekable
      if (isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.max(0, Math.min(audio.duration, msg.ratio * audio.duration));
        syncAyah(); report('time');
      }
      break;
    case 'restart': audio.currentTime = 0; safePlay(); break;
  }
});

// Own the media-session actions from the start, so the very first hardware
// play/pause keypress already routes through our handlers.
applyMediaActions();
