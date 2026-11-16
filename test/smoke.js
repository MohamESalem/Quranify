/* Headless smoke test (no browser, no network):  node test/smoke.js
 *
 * 1. background.js in a VM with a chrome stub, driven through its real message
 *    listener: track persistence + cold-start restore, resume carrying the source,
 *    popup-based next/prev, catalogue-gap skipping, badge churn, sleep-timer
 *    ownership, playlist adopt / error auto-skip, upload drop.
 * 2. offscreen.js in a VM with a fake audio element and fetch: reloading the
 *    source into an empty document at the saved position, URL overrides, 404 = no
 *    retry + errorKind 'missing', media-error handling, stop, the radio handoff swap.
 * 3. catalog.js lookups. */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
let failures = 0;
function check(name, cond) {
  if (cond) console.log('  ok  ' + name);
  else { failures++; console.error('FAIL  ' + name); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms || 15));
const SURAHS = Array.from({ length: 114 }, (_, i) => String(i + 1));
const SETTINGS = { autoplay: true, repeat: 'off', shuffle: false };

/* ---------------------------------------------------------------- background */
function bootBackground({ stored = {}, docOpen = true } = {}) {
  const st = { badge: 0, created: 0, off: [], bcast: [], local: JSON.parse(JSON.stringify(stored)), docOpen };
  let onMsg = null, onAlarm = null;
  const chrome = {
    storage: { local: {
      get(keys, cb) {
        const o = {};
        (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in st.local) o[k] = JSON.parse(JSON.stringify(st.local[k])); });
        setImmediate(() => cb(o));   // async, like Chrome
      },
      set(obj) { Object.assign(st.local, JSON.parse(JSON.stringify(obj))); }
    } },
    alarms: { clear() {}, create() {}, onAlarm: { addListener(f) { onAlarm = f; } } },
    action: { setBadgeText() { st.badge++; }, setBadgeBackgroundColor() {}, setBadgeTextColor() {} },
    offscreen: { hasDocument: async () => st.docOpen, createDocument: async () => { st.created++; st.docOpen = true; } },
    commands: { onCommand: { addListener() {} } },
    runtime: {
      onMessage: { addListener(f) { onMsg = f; } },
      onSuspend: { addListener() {} }, onStartup: { addListener() {} }, onInstalled: { addListener() {} },
      sendMessage(m) {
        if (m && m.to === 'offscreen') st.off.push(JSON.parse(JSON.stringify(m)));
        else if (m && m.channel === 'playback') st.bcast.push(JSON.parse(JSON.stringify(m.snapshot)));
        return Promise.resolve();
      }
    }
  };
  const sb = { chrome, console, setTimeout, clearTimeout, setImmediate, Date, Math, JSON, Promise, Object, Array, String, Number, isFinite };
  sb.self = sb;
  sb.importScripts = (f) => vm.runInContext(read(f), sb, { filename: f });
  vm.createContext(sb);
  vm.runInContext(read('background.js'), sb, { filename: 'background.js' });
  return {
    st, sb,
    send: async (m) => { onMsg({ to: 'bg', ...m }, {}, () => {}); await wait(); },
    ask: (cmd) => new Promise((res) => onMsg({ to: 'bg', cmd }, {}, res)),
    evt: async (evt, snapshot) => { onMsg({ to: 'bg', evt, snapshot: snapshot || {} }, {}, () => {}); await wait(); },
    alarm: async () => { await onAlarm({ name: 'quranSleepTimer' }); await wait(); },
    snap: () => vm.runInContext('snapshot', sb),
    offCmds: (cmd) => st.off.filter((m) => m.cmd === cmd),
    js: (expr) => vm.runInContext(expr, sb)
  };
}

async function testBackground() {
  console.log('background.js:');
  let h = bootBackground(); await wait();
  await h.send({ cmd: 'play', reciterId: 159, surahNum: '18', reqId: 5, surahList: SURAHS, settings: SETTINGS });
  check('play reaches the offscreen doc', h.offCmds('play').length === 1 && h.offCmds('play')[0].reciterId === 159);
  const b0 = h.st.badge;
  for (let i = 0; i < 200; i++) h.evt('time', { playing: true, elapsed: 60 + i / 4, duration: 600, status: 'ready', isLive: false });
  await wait();
  check('badge: touched only when its state changes (not per report)', h.st.badge - b0 <= 1);
  await h.evt('pause', { playing: false, elapsed: 125, duration: 600, status: 'ready', isLive: false });
  const tr = h.st.local.quranExtBgTrack;
  check('pause persists the exact position', tr && tr.reciterId === 159 && tr.surahNum === '18' && tr.elapsed === 125 && tr.reqId === 5);

  // Long pause: the worker AND the audio document are gone, then the user presses play.
  const saved = h.st.local;
  h = bootBackground({ stored: saved, docOpen: false });
  const s1 = await h.ask('getState');
  check('cold start restores the track, paused at the saved spot', s1.reciterId === 159 && s1.surahNum === '18' && s1.status === 'ready' && s1.elapsed === 125);
  check('restored snapshot is flagged (popup stays on home)', s1.restored === true);
  check('request ids continue after a restart (no reset to 0)', s1.reqId === 5);
  await h.send({ cmd: 'toggle' });
  const tg = h.offCmds('toggle')[0];
  check('toggle carries the source for a fresh document', !!(tg && tg.source && tg.source.reciterId === 159 && tg.source.elapsed === 125));
  check('a new audio document is created for it', h.st.created === 1);

  // Navigation after a restart.
  h = bootBackground({ stored: saved }); await wait();
  await h.send({ cmd: 'nextSurah' });   // OS media widget: no base supplied
  check('media-key next continues the restored reciter (159: 18 -> 19)', h.snap().reciterId === 159 && h.snap().surahNum === '19');
  await h.send({ cmd: 'nextSurah', reciterId: 35, surahNum: '1', reqId: 50 });
  check('popup next steps from what the popup shows, over gaps (35: 1 -> 25)', h.snap().reciterId === 35 && h.snap().surahNum === '25');
  await h.send({ cmd: 'prevSurah', reciterId: 35, surahNum: '25', reqId: 51 });
  check('popup prev skips gaps backwards (35: 25 -> 1)', h.snap().surahNum === '1');
  await h.send({ cmd: 'play', reciterId: 74, surahNum: '77', reqId: 60, surahList: SURAHS, settings: SETTINGS });
  await h.evt('ended');
  check('auto-advance skips a trailing gap and wraps (74: 77 -> 1)', h.snap().reciterId === 74 && h.snap().surahNum === '1');
  check('up-next agrees with the gap-aware walk', h.snap().upNext && /2$/.test(h.snap().upNext.title));

  // Sleep timer ownership.
  h = bootBackground({ docOpen: false }); await wait();
  await h.send({ cmd: 'setSleep', sleepMin: 30 });
  check('sleep choice is mirrored in the snapshot', h.snap().sleepMin === 30);
  await h.alarm();
  check('alarm never creates an audio document just to pause', h.st.created === 0);
  check('alarm clears the timer and broadcasts it', h.snap().sleepMin === 0 && h.st.bcast.length && h.st.bcast[h.st.bcast.length - 1].sleepMin === 0);
  h = bootBackground(); await wait();
  await h.send({ cmd: 'play', reciterId: 7, surahNum: '1', reqId: 1, surahList: SURAHS, settings: SETTINGS });
  await h.send({ cmd: 'setSleep', sleepMin: -1 });
  await h.evt('ended');
  check('end-of-surah sleep stops (no auto-advance) and clears itself', h.offCmds('play').length === 1 && h.snap().sleepMin === 0);

  // Playlists: adopt without restarting, error auto-skip, upload drop.
  h = bootBackground(); await wait();
  const list = [{ reciterId: 7, surahNum: '1', title: 'A' }, { reciterId: 'u_x', surahNum: '0', title: 'B' }, { reciterId: 10, surahNum: '2', title: 'C' }];
  await h.send({ cmd: 'play', reciterId: 7, surahNum: '1', reqId: 1, surahList: SURAHS, settings: SETTINGS });
  await h.send({ cmd: 'adoptPlaylist', playlist: list, index: 0 });
  check('adoptPlaylist does not restart the playing track', h.offCmds('play').length === 1);
  check('adoptPlaylist: up next is the next LIST entry', h.snap().upNext && h.snap().upNext.title === 'B');
  await h.evt('ended');
  check('the list continues after the adopted track', h.snap().reciterId === 'u_x');
  await h.evt('error', { playing: false, status: 'error', isLive: false, errorKind: 'missing' });
  check('a broken playlist entry is skipped', h.snap().reciterId === 10 && h.snap().surahNum === '2');
  await h.send({ cmd: 'dropUpload', uploadId: 'u_x' });
  check('a deleted upload is purged from the active playlist', h.js('playlist.map((i) => i.reciterId).join()') === '7,10' && h.js('playlistIndex') === 1);
  h = bootBackground(); await wait();
  await h.send({ cmd: 'play', reciterId: 'u_y', surahNum: '0', reqId: 3 });
  await h.send({ cmd: 'dropUpload', uploadId: 'u_y' });
  check('deleting the playing upload unloads it (stop, idle, nothing to resume)', h.offCmds('stop').length === 1 && h.snap().status === 'idle' && h.snap().hasTrack === false);

  // Never start audio from nothing: no track yet -> no source attached.
  h = bootBackground(); await wait();
  await h.send({ cmd: 'toggle' });
  check('toggle before anything ever played carries no source', h.offCmds('toggle')[0] && h.offCmds('toggle')[0].source === null);
}

/* ----------------------------------------------------------------- offscreen */
class FakeAudio {
  constructor() { this._src = ''; this.paused = true; this.ended = false; this.currentTime = 0; this.duration = NaN; this.error = null; this.volume = 1; this.muted = false; this.preload = ''; this.listeners = {}; }
  get src() { return this._src; }
  set src(v) { this._src = v; this.error = null; this.duration = NaN; this.currentTime = 0; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  removeEventListener(t, f) { this.listeners[t] = (this.listeners[t] || []).filter((x) => x !== f); }
  emit(t) { (this.listeners[t] || []).slice().forEach((f) => f({})); }
  play() { if (!this._src) return Promise.reject(new Error('no src')); this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; this.emit('pause'); }
  load() {}
  removeAttribute(a) { if (a === 'src') this._src = ''; }
}
function bootOffscreen(routes) {
  const el = new FakeAudio();
  const reports = [], fetches = [];
  let onMsg = null;
  const sb = {
    console, setTimeout, clearTimeout, Date, Math, JSON, Promise, Object, Array, String, Number, isFinite, Error,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    document: { getElementById: () => el },
    Audio: FakeAudio,
    navigator: {},
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    fetch: async (u) => {
      fetches.push(u);
      const key = Object.keys(routes || {}).find((k) => u.includes(k));
      const r = key ? routes[key] : { status: 404, body: { error: 'missing' } };
      if (r.network) throw new TypeError('Failed to fetch');
      return { ok: r.status === 200, status: r.status, json: async () => r.body };
    },
    chrome: { runtime: { getURL: (p) => p, onMessage: { addListener(f) { onMsg = f; } }, sendMessage(m) { reports.push(JSON.parse(JSON.stringify(m))); return Promise.resolve(); } } }
  };
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(read('offscreen.js'), sb, { filename: 'offscreen.js' });
  return {
    sb, reports, fetches,
    audio: () => vm.runInContext('audio', sb),
    send: async (m) => { onMsg({ to: 'offscreen', ...m }); await wait(); },
    js: (expr) => vm.runInContext(expr, sb),
    errors: () => reports.filter((r) => r.evt === 'error')
  };
}

async function testOffscreen() {
  console.log('offscreen.js:');
  const api71 = { 'chapter_recitations/7/1': { status: 200, body: { audio_file: { audio_url: 'https://download.quranicaudio.com/qdc/mishari/001.mp3', timestamps: [] } } } };
  let o = bootOffscreen(api71);
  await o.send({ cmd: 'toggle', source: { reciterId: 7, surahNum: '1', elapsed: 125, duration: 600 } });
  const a = o.audio();
  check('empty document + toggle reloads the source', /001\.mp3$/.test(a.src));
  a.duration = 600; a.emit('loadedmetadata');
  check('…and resumes at the saved position', a.currentTime === 125);
  await o.send({ cmd: 'toggle', source: { reciterId: 7, surahNum: '1', elapsed: 125, duration: 600 } });
  check('a loaded document just toggles (pauses) instead of reloading', a.paused === true && o.fetches.length === 1);

  o = bootOffscreen(api71);
  await o.send({ cmd: 'resume', source: { reciterId: 7, surahNum: '1', elapsed: 598, duration: 600 } });
  o.audio().duration = 600; o.audio().emit('loadedmetadata');
  check('a position in the last seconds restarts from the top', o.audio().currentTime === 0);

  o = bootOffscreen({});
  await o.send({ cmd: 'play', reciterId: 159, surahNum: '5' });
  check('Maher Al-Ma\'idah uses the working year1440 file', o.audio().src === 'https://download.quranicaudio.com/quran/maher_almu3aiqly/year1440/005.mp3');
  await o.send({ cmd: 'play', reciterId: 159, surahNum: '6' });
  check('other Maher surahs keep the maher_256 set', /maher_256\/006\.mp3$/.test(o.audio().src));
  await o.send({ cmd: 'play', reciterId: 243, surahNum: '1' });
  check('al-Mousa points at the current mp3quran CDN path', o.audio().src === 'https://cdn.mp3quran.net/audio/abdullah-mousa/r1/001.mp3');

  o = bootOffscreen({});   // every API call answers 404
  await o.send({ cmd: 'play', reciterId: 35, surahNum: '2' });
  await wait(40);
  check('a 404 is reported at once, never retried', o.fetches.length === 1 && o.errors().length === 1);
  check('…with errorKind "missing"', o.errors()[0] && o.errors()[0].snapshot.errorKind === 'missing');

  o = bootOffscreen({ 'chapter_recitations/7/2': { network: true } });
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '2' });
  check('a network failure schedules a retry instead of failing', o.js('retryTimer !== null') && o.errors().length === 0);

  o = bootOffscreen(api71);
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1' });
  o.audio().error = { code: 2 }; o.audio().emit('error');
  check('a network media error while starting is retried', o.js('retryTimer !== null') && o.errors().length === 0);
  o = bootOffscreen(api71);
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1' });
  o.audio().error = { code: 4 }; o.audio().emit('error');
  check('a missing media file fails at once as "missing"', o.errors().length === 1 && o.errors()[0].snapshot.errorKind === 'missing');

  o = bootOffscreen(api71);
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1' });
  await o.send({ cmd: 'stop' });
  check('stop unloads the element and reports idle', o.audio().src === '' && o.reports.some((r) => r.evt === 'stop' && r.snapshot.status === 'idle'));

  // Radio handoff: simulate the 100 s timer firing, then the standby starting.
  o = bootOffscreen({});
  await o.send({ cmd: 'radio' });
  const first = o.audio();
  check('radio opens a live connection', /api\/radio\?_r=/.test(first.src) && o.js('isLive') === true);
  check('…and arms the pre-cut handoff', o.js('handoffTimer !== null'));
  o.js('clearTimeout(handoffTimer); beginHandoff();');
  const standby = o.js('standby && standby.el');
  check('handoff opens a muted standby connection', !!standby && standby.muted === true && standby !== first);
  standby.emit('playing');
  check('the standby takes over once it is actually playing', o.audio() === standby && standby.muted === false);
  check('the old connection is torn down', first.src === '' && first.paused === true);
  first.emit('ended');
  check('events from the old element are ignored (no reconnect)', o.js('radioReconnectTimer === null'));
  await o.send({ cmd: 'pause' });
  check('a pause cancels the next handoff', o.js('handoffTimer === null && standby === null'));

  // Soft stalls get a grace period; hard drops reconnect at once.
  o = bootOffscreen({});
  await o.send({ cmd: 'radio' });
  const src0 = o.audio().src;
  o.audio().emit('waiting');
  await wait();
  check('a soft stall does not reconnect immediately', o.audio().src === src0 && o.js('radioReconnectTimer !== null'));
  o.audio().emit('playing');
  check('…and recovering on its own cancels the reconnect', o.js('radioReconnectTimer === null') && o.audio().src === src0);
  o.audio().emit('waiting');
  o.audio().emit('error');
  await wait();
  check('a hard drop preempts the grace and reconnects at once', o.audio().src !== src0);
}

/* ------------------------------------------------------------------- catalog */
function testCatalog() {
  console.log('catalog.js:');
  const sb = {};
  vm.runInNewContext(read('catalog.js'), sb);
  const C = sb.QuranCatalog;
  check('gap pairs are unavailable', !C.surahAvailable(35, 2) && !C.surahAvailable(74, 114) && !C.surahAvailable(20, 7));
  check('everything else is available', C.surahAvailable(35, 1) && C.surahAvailable(7, 2) && C.surahAvailable(159, 5));
  check('uploads and string ids are handled', C.surahAvailable('u_abc', 3) && !C.surahAvailable('35', '24'));
}

(async () => {
  await testBackground();
  await testOffscreen();
  testCatalog();
  if (failures) { console.error('\n' + failures + ' failure(s)'); process.exit(1); }
  console.log('\nSmoke test passed.');
})();
