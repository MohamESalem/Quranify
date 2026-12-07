/* Headless smoke test (no browser, no network):  node test/smoke.js
 *
 * 1. background.js in a VM with a chrome stub, driven through its real message
 *    listener: track persistence + cold-start restore, resume carrying the source,
 *    popup-based next/prev, catalogue-gap skipping, badge churn, sleep-timer
 *    ownership, playlist adopt / error auto-skip, upload drop, remembered
 *    positions for long tracks + Start over, radio stations.
 * 2. offscreen.js in a VM with a fake audio element and fetch: reloading the
 *    source into an empty document at the saved position, URL overrides, gap
 *    fills, 404 = no retry + errorKind 'missing', media-error handling, stop, the
 *    radio handoff swap (relay only), station URLs, OS media position state.
 * 3. catalog.js lookups: gaps, fills, stations. */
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
    evt: async (evt, snapshot, reqId) => { onMsg({ to: 'bg', evt, reqId, snapshot: snapshot || {} }, {}, () => {}); await wait(); },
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
  check('autoplay stops after the last available surah (74: 77, trailing gap)', h.snap().reciterId === 74 && h.snap().surahNum === '77' && h.snap().playing === false);
  check('…and promises nothing up next there', !h.snap().upNext);
  await h.send({ cmd: 'play', reciterId: 74, surahNum: '77', reqId: 61, surahList: SURAHS, settings: { ...SETTINGS, repeat: 'all' } });
  await h.evt('ended');
  check('Repeat All skips the trailing gap and wraps (74: 77 -> 1)', h.snap().reciterId === 74 && h.snap().surahNum === '1');
  check('up-next agrees with the gap-aware walk', h.snap().upNext && /2$/.test(h.snap().upNext.title));
  await h.send({ cmd: 'settings', settings: SETTINGS });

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

  // Remembered positions for long tracks.
  h = bootBackground(); await wait();
  const T = (elapsed, duration) => ({ playing: true, elapsed, duration, status: 'ready', isLive: false });
  await h.send({ cmd: 'play', reciterId: 2, surahNum: '2', reqId: 1, surahList: SURAHS, settings: SETTINGS });
  await h.evt('time', T(2400, 7000));                                  // 40 min into Al-Baqarah
  await h.send({ cmd: 'play', reciterId: 2, surahNum: '112', reqId: 2 });
  check('leaving a long track remembers its position', h.js("positions['2:2'] && positions['2:2'].at") === 2400);
  check('…and persists it', h.st.local.quranExtPositions && h.st.local.quranExtPositions['2:2'].at === 2400);
  check('a fresh pick of another track starts at 0:00', h.offCmds('play')[1].resumeAt === 0 && h.snap().resumedAt === 0);
  await h.evt('time', T(100, 240));                                    // a short surah
  await h.send({ cmd: 'play', reciterId: 2, surahNum: '2', reqId: 3 });
  check('short tracks are never remembered', !h.js("positions['2:112']"));
  const back = h.offCmds('play')[2];
  check('picking the long track again resumes a few seconds early', back.resumeAt === 2397);
  check('…and flags the snapshot for the popup toast', h.snap().resumedAt === 2397 && h.snap().reqId === 3);
  await h.send({ cmd: 'startOver' });
  check('Start over while still loading reloads the track from 0:00', h.offCmds('play').length === 4 && h.offCmds('play')[3].resumeAt === 0 && h.offCmds('restart').length === 0);
  await h.evt('time', T(2398, 7000));
  await h.send({ cmd: 'startOver' });
  check('Start over restarts the loaded track', h.offCmds('restart').length === 1 && h.offCmds('restart')[0].source.elapsed === 0);
  check('…and forgets the remembered spot', !h.js("positions['2:2']") && h.snap().resumedAt === 0);
  await h.evt('time', T(3000, 7000));
  await h.send({ cmd: 'nextSurah', reciterId: 2, surahNum: '1', reqId: 4 });   // -> surah 2 via next
  check('next/prev never resume (walking on starts at 0:00)', h.snap().surahNum === '2' && h.offCmds('play').slice(-1)[0].resumeAt === 0);
  await h.evt('time', T(6990, 7000));
  await h.evt('ended');
  check('finishing a track forgets its position', !h.js("positions['2:2']"));

  // A cold-started worker merges the stored positions instead of overwriting them.
  h = bootBackground({ stored: { quranExtPositions: { '7:2': { at: 900, dur: 6000, t: Date.now() } } } });
  h.evt('time', { playing: true, elapsed: 700, duration: 5000, status: 'ready', isLive: false });   // before the rehydrate read lands
  await wait(30);
  const pos = h.st.local.quranExtPositions || {};
  check('positions written before rehydrate keep the stored ones', pos['7:2'] && pos['7:2'].at === 900);

  // The list a playlist came from rides on the snapshot (player header context).
  h = bootBackground(); await wait();
  await h.send({ cmd: 'playPlaylist', playlist: [{ reciterId: 7, surahNum: '1', title: 'A' }, { reciterId: 9, surahNum: '2', title: 'B' }], index: 0, listId: 'pl_morning', reqId: 1, surahList: SURAHS, settings: SETTINGS });
  check('a playlist start carries its list id', h.snap().listId === 'pl_morning');
  await h.evt('ended');
  check('…kept while the list advances', h.snap().reciterId === 9 && h.st.bcast.slice(-1)[0].listId === 'pl_morning');
  const savedList = JSON.parse(JSON.stringify(h.st.local));
  check('…and persisted with the track', savedList.quranExtBgTrack.listId === 'pl_morning');
  await h.send({ cmd: 'play', reciterId: 7, surahNum: '3', reqId: 2 });
  check('a normal play clears it', h.st.bcast.slice(-1)[0].listId === null);
  h = bootBackground({ stored: savedList });
  check('a restored playlist keeps its list id', (await h.ask('getState')).listId === 'pl_morning');

  // Radio stations.
  h = bootBackground(); await wait();
  await h.send({ cmd: 'radio', stationId: 'r-maher', reqId: 1, meta: { title: 'Maher', artist: 'Live' } });
  check('radio carries the station to the offscreen doc', h.offCmds('radio')[0].stationId === 'r-maher' && h.snap().stationId === 'r-maher');
  check('the station is persisted with the track', h.st.local.quranExtBgTrack.stationId === 'r-maher');
  await h.send({ cmd: 'radio', stationId: 'nope', reqId: 2 });
  check('an unknown station falls back to the default', h.snap().stationId === 'cairo');
  await h.send({ cmd: 'radio', stationId: 'tafsir', reqId: 3 });
  const savedRadio = h.st.local;
  h = bootBackground({ stored: savedRadio, docOpen: false });
  await h.ask('getState');
  await h.send({ cmd: 'toggle' });
  const tr2 = h.offCmds('toggle')[0];
  check('a restored live track reloads the same station', !!(tr2 && tr2.source && tr2.source.isLive && tr2.source.stationId === 'tafsir'));

  // Reports from a replaced source are dropped; source commands carry the request id.
  h = bootBackground(); await wait();
  await h.send({ cmd: 'play', reciterId: 7, surahNum: '5', reqId: 10, surahList: SURAHS, settings: SETTINGS });
  await h.send({ cmd: 'play', reciterId: 7, surahNum: '6', reqId: 11 });
  check('source commands carry the request id', h.offCmds('play')[1].reqId === 11);
  await h.evt('ended', {}, 10);
  check("the old track's late 'ended' doesn't advance the new one", h.snap().surahNum === '6' && h.offCmds('play').length === 2);
  await h.evt('ended', {}, 11);
  check("the current track's 'ended' advances", h.snap().surahNum === '7');

  // An all-broken playlist: 'play' fires on every attempt, so only 'playing' may
  // refill the skip budget — the skipping ends and the error shows.
  h = bootBackground(); await wait();
  const broken = [{ reciterId: 7, surahNum: '1', title: 'A' }, { reciterId: 7, surahNum: '2', title: 'B' }, { reciterId: 7, surahNum: '3', title: 'C' }];
  await h.send({ cmd: 'playPlaylist', playlist: broken, index: 0, reqId: 20, surahList: SURAHS, settings: SETTINGS });
  for (let i = 0; i < 5; i++) { await h.evt('play', { playing: true, status: 'ready' }); await h.evt('error', { playing: false, status: 'error', errorKind: 'network' }); }
  check('an all-broken playlist stops skipping and shows the error', h.offCmds('play').length === 3 && h.snap().status === 'error');
  h = bootBackground(); await wait();
  await h.send({ cmd: 'playPlaylist', playlist: broken.slice(0, 2), index: 1, reqId: 30, surahList: SURAHS, settings: SETTINGS });
  check('no "up next" on the last playlist entry', !h.snap().upNext);
  await h.evt('ended');
  check('autoplay stops at the end of a playlist', h.offCmds('play').length === 1 && h.snap().playing === false);

  // A load whose audio document vanished doesn't strand the popup on 'loading'.
  h = bootBackground(); await wait();
  await h.send({ cmd: 'play', reciterId: 7, surahNum: '2', reqId: 40, surahList: SURAHS, settings: SETTINGS });
  h.js('loadingSince = Date.now() - 60000'); h.st.docOpen = false;
  const st2 = await h.ask('getState');
  check('a load with no audio document recovers to ready', st2.status === 'ready' && st2.playing === false);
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
function bootOffscreen(routes, opts) {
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
  if (opts && opts.mediaSession) {
    sb.positions = [];
    sb.MediaMetadata = class { constructor(m) { Object.assign(this, m); } };
    sb.navigator = { mediaSession: { setActionHandler() {}, setPositionState(p) { sb.positions.push(p === undefined ? null : JSON.parse(JSON.stringify(p))); } } };
  }
  sb.self = sb;
  vm.createContext(sb);
  vm.runInContext(read('catalog.js'), sb, { filename: 'catalog.js' });   // offscreen.html loads it first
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

  // A superseded connection's rejected play() (Chrome aborts it when src changes)
  // must not schedule a reconnect of the new connection.
  o = bootOffscreen({});
  { const el = o.audio(); let rejectFirst = null;
    el.play = function () { this.paused = false; return new Promise((res, rej) => { if (!rejectFirst) rejectFirst = rej; else res(); }); };
    await o.send({ cmd: 'radio' });
    await o.send({ cmd: 'radio' });
    rejectFirst(Object.assign(new Error('interrupted by a new load request'), { name: 'AbortError' }));
    await wait();
    check("a superseded connection's rejection doesn't reconnect", o.js('radioReconnectTimer === null && radioReconnectTries === 0')); }
  // The budget refills only after steady audio: a flapping stream ends in an error.
  o = bootOffscreen({});
  await o.send({ cmd: 'radio' });
  for (let i = 0; i < 12; i++) { o.audio().emit('playing'); o.audio().emit('error'); await wait(); }
  check('a stream that keeps dropping right after starting ends in an error', o.errors().length >= 1);

  // A pause that lands while the next track is still being looked up is honoured.
  o = bootOffscreen(api71);
  { const pending = o.send({ cmd: 'play', reciterId: 7, surahNum: '1', reqId: 42 });
    o.js('pauseFromUser()');           // the sleep timer / a media key, mid-lookup
    await pending; await wait();
    check('a pause during loading is honoured when the load lands', o.audio().paused === true && o.js('status') === 'ready' && /001\.mp3$/.test(o.audio().src));
    check('reports echo the source request id', o.reports.slice(-1)[0].reqId === 42); }
  // The previous element ending mid-load must not auto-advance past the new pick.
  o = bootOffscreen(api71);
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1' });
  { const n0 = o.reports.filter((r) => r.evt === 'ended').length;
    o.js("status = 'loading'"); o.audio().emit('ended');
    check('an ended event mid-load is ignored', o.reports.filter((r) => r.evt === 'ended').length === n0); }
  check('a NaN seek is ignored, not thrown', (() => { try { o.js("seekBy(NaN)"); return true; } catch (_) { return false; } })());

  // Stations: a direct stream plays its own URL and needs no handoff.
  o = bootOffscreen({});
  await o.send({ cmd: 'radio', stationId: 'r-maher' });
  check('a station plays its own stream URL', /^https:\/\/backup\.qurango\.net\/radio\/maher\?_r=/.test(o.audio().src));
  check('…with no relay handoff armed', o.js('handoffTimer === null'));
  await o.send({ cmd: 'toggle', source: { isLive: true, stationId: 'tafsir' } });   // pause
  o = bootOffscreen({});
  await o.send({ cmd: 'toggle', source: { isLive: true, stationId: 'tafsir' } });
  check('a fresh document reloads the source\'s station', /radio\/tafseer\?_r=/.test(o.audio().src));

  // Gap fills: a surah Quran.com lacks plays from the same reciter's mp3quran set.
  o = bootOffscreen({});
  await o.send({ cmd: 'play', reciterId: 85, surahNum: '8' });
  check('a filled gap plays the mp3quran file (no API call)', o.audio().src === 'https://cdn.mp3quran.net/audio/hatem-waer/r1/008.mp3' && o.fetches.length === 0);
  o = bootOffscreen({ 'chapter_recitations/85/1': { status: 200, body: { audio_file: { audio_url: 'https://download.quranicaudio.com/quran/hatem_farid/collection/001.mp3' } } } });
  await o.send({ cmd: 'play', reciterId: 85, surahNum: '1' });
  check('a surah Quran.com has still comes from Quran.com', /hatem_farid\/collection\/001\.mp3$/.test(o.audio().src));

  // While the next source loads, the old element's time/duration must not leak
  // into reports (it would file the old track's position under the new one).
  o = bootOffscreen(api71);
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1' });
  o.audio().duration = 7000; o.audio().currentTime = 2400;
  o.reports.length = 0;
  await o.send({ cmd: 'play', reciterId: 85, surahNum: '1' });   // API lookup first (404 here)
  const ld = o.reports.find((r) => r.evt === 'loading');
  check('a loading report never carries the previous track\'s time', !!ld && ld.snapshot.elapsed === 0 && ld.snapshot.duration === 0);

  // Start over cancels a resume seek that hasn't landed yet.
  o = bootOffscreen(api71);
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1', resumeAt: 300 });
  await o.send({ cmd: 'restart' });
  o.audio().duration = 600; o.audio().emit('loadedmetadata');
  check('Start over beats a pending resume seek', o.audio().currentTime === 0);

  // OS media controls get a timeline for recitations, none for live radio.
  o = bootOffscreen(api71, { mediaSession: true });
  await o.send({ cmd: 'play', reciterId: 7, surahNum: '1' });
  o.audio().duration = 600; o.audio().currentTime = 42; o.audio().emit('durationchange');
  const lastPos = o.sb.positions.slice(-1)[0];
  check('position state carries duration + position', !!lastPos && lastPos.duration === 600 && lastPos.position === 42 && lastPos.playbackRate === 1);
  await o.send({ cmd: 'radio', stationId: 'mix' });
  check('live radio clears the position state', o.sb.positions.slice(-1)[0] === null);
}

/* ------------------------------------------------------------------- catalog */
function testCatalog() {
  console.log('catalog.js:');
  const sb = {};
  vm.runInNewContext(read('catalog.js'), sb);
  const C = sb.QuranCatalog;
  check('gap pairs are unavailable', !C.surahAvailable(35, 2) && !C.surahAvailable(74, 114) && !C.surahAvailable(53, 2));
  check('everything else is available', C.surahAvailable(35, 1) && C.surahAvailable(7, 2) && C.surahAvailable(159, 5));
  check('uploads and string ids are handled', C.surahAvailable('u_abc', 3) && !C.surahAvailable('35', '24'));
  check('filled gaps count as available', C.surahAvailable(20, 7) && C.surahAvailable(85, 114) && C.surahAvailable('116', '35'));
  check('a surah the fill set lacks stays a gap', !C.surahAvailable(28, 5) && !C.surahAvailable(113, 33) && C.surahAvailable(113, 2));
  check('fillUrl only answers for gaps', C.fillUrl(85, 8) === 'https://cdn.mp3quran.net/audio/hatem-waer/r1/008.mp3' && C.fillUrl(85, 1) === null && C.fillUrl(7, 1) === null);
  const ids = C.STATIONS.map((s) => s.id);
  check('station ids are unique, the default first', new Set(ids).size === ids.length && ids[0] === C.DEFAULT_STATION);
  check('every station has a name source and an https URL', C.STATIONS.every((s) => /^https:\/\//.test(s.url) && (s.reciter != null || (s.names && s.names.en && s.names.ar && s.names.ur && s.names.fr))));
  check('only the relay needs a handoff', C.STATIONS.filter((s) => s.handoffMs).map((s) => s.id).join() === 'cairo');
  check('unknown station ids fall back to the default', C.stationById('gone').id === 'cairo' && C.stationById('r-maher').id === 'r-maher');
}

(async () => {
  await testBackground();
  await testOffscreen();
  testCatalog();
  if (failures) { console.error('\n' + failures + ' failure(s)'); process.exit(1); }
  console.log('\nSmoke test passed.');
  process.exit(0);   // don't wait out the stubs' pending timers (radio handoff, retries)
})();
