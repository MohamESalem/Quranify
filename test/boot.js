/* Popup boot smoke test (no browser):  node test/boot.js
 *
 * Loads i18n.js + catalog.js + popup.js into a VM with a minimal DOM/chrome shim,
 * lets the real init() run, walks every screen in all 4 languages × both themes,
 * opens the sheets, and checks the behaviours fixed in the Nov 2026 checkup:
 * restored-snapshot boot, ⏭ carrying its source, "Play all" adopting the list,
 * catalogue gaps in the pickers, the home heading, icon churn, sleep mirroring,
 * error copy, search folding, fmtDur, ARIA wiring. */
'use strict';
const vm = require('vm');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let failures = 0;
function check(name, cond) {
  if (cond) console.log('  ok  ' + name);
  else { failures++; console.error('FAIL  ' + name); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms || 30));

/* ------------------------------------------------------------------ DOM shim */
function mk(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(),
    style: { cssText: '', setProperty() {} },
    classList: {
      _set: new Set(),
      add(...c) { c.forEach((x) => this._set.add(x)); },
      remove(...c) { c.forEach((x) => this._set.delete(x)); },
      contains(c) { return this._set.has(c); }
    },
    children: [],
    attrs: {},
    _html: '',
    textContent: '',
    value: '',
    tabIndex: -1,
    offsetWidth: 0,
    appendChild(c) { this.children.push(c); return c; },
    insertBefore(c) { this.children.push(c); return c; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    addEventListener() {}, removeEventListener() {},
    querySelector() { return null; },
    remove() {}, focus() {}, select() {}, click() {},
    setPointerCapture() {},
    getBoundingClientRect() { return { left: 0, width: 100 }; }
  };
  Object.defineProperty(node, 'innerHTML', {
    get() { return this._html; },
    set(v) { this._html = v; this.children = []; if (this.content) this.content._html = v; }
  });
  Object.defineProperty(node, 'firstChild', {
    get() { return this.children[0] || (this._html ? mk('div') : null); }
  });
  if (node.tagName === 'TEMPLATE') node.content = mk('div');
  return node;
}
const walk = (n, fn) => { fn(n); (n.children || []).forEach((c) => walk(c, fn)); };

function bootPopup({ snapshot = null } = {}) {
  const appNode = mk('div');
  const sent = [];
  const localData = {}, ls = {};
  const document = {
    createElement: (t) => mk(t),
    getElementById: (id) => (id === 'app' ? appNode : null),
    addEventListener() {},
    body: mk('body'),
    documentElement: { lang: '', style: { setProperty() {} } },
    activeElement: null
  };
  const chrome = {
    storage: { local: {
      get(key, cb) { setImmediate(() => cb({ [key]: localData[key] })); },
      set(obj) { Object.assign(localData, JSON.parse(JSON.stringify(obj))); }
    } },
    runtime: {
      lastError: undefined,
      id: 'testid',
      onMessage: { addListener() {} },
      sendMessage(msg, cb) {
        if (typeof cb === 'function') {
          const reply = msg.cmd === 'getState' ? snapshot : msg.cmd === 'getListenLog' ? { days: {} } : undefined;
          setImmediate(() => cb(reply && JSON.parse(JSON.stringify(reply))));
          return;
        }
        sent.push(JSON.parse(JSON.stringify(msg)));
        return Promise.resolve();
      }
    }
  };
  const sandbox = {
    document, chrome, console,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
    Date, Math, JSON, Promise, String, Number, Array, Object, Set, RegExp, Error,
    isFinite, parseFloat, parseInt,
    localStorage: { setItem(k, v) { ls[k] = String(v); }, getItem(k) { return k in ls ? ls[k] : null; } },
    AbortController: class { constructor() { this.signal = {}; } abort() {} },
    fetch: () => new Promise(() => {})   // never resolves — boot must not depend on it
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  ['i18n.js', 'catalog.js', 'popup.js'].forEach((f) => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), sandbox, { filename: f }));
  return {
    sandbox, appNode, sent, ls, document,
    js: (expr) => vm.runInContext(expr, sandbox),
    lastSent: (cmd) => sent.filter((m) => m.cmd === cmd).slice(-1)[0]
  };
}

process.on('unhandledRejection', (e) => { failures++; console.error('FAIL  unhandled rejection: ' + (e && e.stack || e)); });

(async () => {
  console.log('popup boot:');
  let p = bootPopup();
  await wait();
  check('init built the home screen', p.appNode.children.length > 0);

  // Every screen, in every language and theme.
  const langs = ['English', 'Arabic', 'Urdu', 'French'], themes = ['dark', 'light'];
  for (const lang of langs) for (const th of themes) {
    try {
      p.js(`state.appLang=${JSON.stringify(lang)}; state.theme=${JSON.stringify(th)};`);
      for (const sc of ['home', 'browse', 'surahs', 'playlists', 'telawat', 'settings', 'player']) p.sandbox.go(sc);
      p.js("state.playlists=[{id:'p1',name:'x',items:[{kind:'builtin',reciterId:7,surahNum:'18'}]}]; go('playlistDetail',{openPlaylist:'p1'}); go('favorites');");
      p.sandbox.goPickSurah(7); p.sandbox.goPickReciter('1');
      p.js("go('player'); openSleepSheet(); closeSleepSheet(); openStreakSheet();");
      check(`${lang}/${th}: every screen and sheet builds`, true);
    } catch (e) { failures++; console.error(`FAIL  ${lang}/${th}: ` + e.stack.split('\n').slice(0, 4).join(' | ')); }
  }
  p.js("state.appLang='English'; state.theme='dark';");
  check('<html lang> follows the app language', (p.js("state.appLang='Arabic'; buildScreen();"), p.document.documentElement.lang === 'ar'));
  p.js("state.appLang='English'; buildScreen();");
  check('the theme colour is stored for the flash-free next open', p.ls.quranifyBootBg === p.js('T().bg'));

  // Home heading keeps its styled label (the row also holds the ornament).
  p.js("state.hasPlayed=true; go('home'); patchHomeLastPlayed();");
  check('"Last played" ref is the styled label, not the ornamented row', /text-transform:uppercase/.test(p.js('refs.homeHeading.style.cssText')));

  // Mini/home play buttons don't churn their icon on every snapshot.
  p.js("go('browse'); state.playing=true; state.status='ready'; renderMiniBtn();");
  const icon1 = p.js('refs.miniBtn.children[0]');
  p.js('renderMiniBtn(); renderMiniBtn();');
  check('mini-player icon is kept when the glyph is unchanged', p.js('refs.miniBtn.children[0]') === icon1);
  check('mini-player button has a state-aware name', p.js('refs.miniBtn.getAttribute("aria-label")') === p.js('L().aPause'));

  // ⏭/⏮ carry the track the popup shows.
  p.js("state.reciterId=159; state.surahNum='18'; gotoSurah(1);");
  const nx = p.lastSent('nextSurah');
  check('next carries the visible reciter + surah', !!nx && nx.reciterId === 159 && nx.surahNum === '18');

  // Friday Al-Kahf falls back when the current reciter lacks surah 18.
  p.js("state.reciterId=35; state.status='idle'; state.playing=false; playKahf();");
  const kp = p.lastSent('play');
  check('Al-Kahf card avoids a reciter without surah 18', !!kp && kp.reciterId === 7 && kp.surahNum === '18');

  // "Play all" whose first entry is already playing adopts the list.
  p.js("state.favorites=[{kind:'builtin',reciterId:7,surahNum:'1'},{kind:'builtin',reciterId:10,surahNum:'2'}]; state.reciterId=7; state.surahNum='1'; state.status='ready'; state.playing=true; state.isLive=false; state.shuffle=false; playFavorites(0);");
  const ad = p.lastSent('adoptPlaylist');
  check('Play all on the playing entry adopts the list (no restart)', !!ad && ad.playlist.length === 2 && ad.index === 0);

  // Catalogue gaps in the pickers.
  p.js("state.pickReciterId=35; state.pickSurahSearch=''; go('pickSurah');");
  let dimmed = 0; p.js('refs.pickSurahList').children.forEach((r) => { if (r.getAttribute('aria-disabled') === 'true') dimmed++; });
  check('surah picker dims the 82 surahs Saleh al-Taleb lacks', dimmed === 82);
  p.js("state.pickSurahNum='7'; state.pickReciterSearch=''; go('pickReciter');");
  let dimR = 0; walk(p.js('refs.pickReciterList'), (n) => { if (n.getAttribute && n.getAttribute('aria-disabled') === 'true') dimR++; });
  const lacking7 = p.js("RECITERS.filter((r) => !QuranCatalog.surahAvailable(r.id, 7)).length");
  check(`reciter picker dims exactly the ${lacking7} reciters without surah 7`, lacking7 >= 1 && dimR === lacking7);
  check('picker opened from the player returns to it', (p.js("state.prevScreen='player'"), p.js('pickSurahBackTarget()') === 'player'));

  // Sleep timer + error copy mirrored from snapshots.
  p.js("go('player'); state.sleepMin=30; applySnapshot({reqId: 999, status:'ready', playing:false, reciterId:7, surahNum:'1', sleepMin:0});");
  check('a fired sleep timer clears the popup state', p.js('state.sleepMin') === 0);
  p.js("applySnapshot({reqId: 999, status:'error', playing:false, reciterId:7, surahNum:'1', errorKind:'missing'});");
  check('a missing file is not blamed on the connection', p.js('state.toast') === p.js('L().notAvailable'));

  // Small helpers.
  check('fmtDur no longer says "1h 60m"', p.js('fmtDur(7170)') === '2h 0m' && p.js('fmtDur(3599)') === '1h 0m');
  check('mixHex matches CSS color-mix', p.js("mixHex('#3fae6b', '#ffffff', 0.35)") === '#bce3cb');
  check('search folds ta marbuta / hamza / diacritics', p.js("surahMatches({name:'Al-Fatihah', arabic:'الفاتحة', num:'1'}, normSearch('الفاتحه'))") && p.js("surahMatches({name:'Al-Fatihah', arabic:'الفاتحة', num:'1'}, normSearch('فاتحة'))"));
  check('search folds Latin hyphens and Arabic-Indic digits', p.js("surahMatches({name:'Al-Fatihah', arabic:'', num:'1'}, normSearch('alfatiha'))") && p.js("surahMatches({name:'Al-Kahf', arabic:'', num:'18'}, normSearch('١٨'))"));

  // ARIA wiring.
  check('icon buttons are named from their tooltip', p.js("el('div', '', { title: 'Close', onClick: () => {} }).getAttribute('aria-label')") === 'Close');
  check('sheet backdrops are not tab stops', p.js("el('div', '', { onClick: () => {}, tabbable: false }).getAttribute('tabindex')") === null);
  p.js("state.duration=300; state.elapsed=83; state.status='ready'; go('player');");
  check('seek bar is a slider with a spoken position', p.js('refs.seekHit.getAttribute("role")') === 'slider' && p.js('refs.seekHit.getAttribute("aria-valuetext")') === '1:23 of 5:00');
  check('volume control is a slider', p.js('refs.volSlider.getAttribute("role")') === 'slider');
  check('toasts are a polite live region', p.js('refs.toast.getAttribute("aria-live")') === 'polite');

  // The rate card sends people to the store the copy came from.
  check('rate link: Chrome Web Store reviews by default', p.js('storeReviewUrl()') === 'https://chromewebstore.google.com/detail/testid/reviews');
  p.js("chrome.runtime.getManifest = () => ({ update_url: 'https://edge.microsoft.com/extensionwebstorebase/v1/crx' });");
  check('rate link: Edge Add-ons when installed from Edge', p.js('storeReviewUrl()') === 'https://microsoftedge.microsoft.com/addons/detail/testid');
  p.js("chrome.runtime.getManifest = () => ({ update_url: 'https://clients2.google.com/service/update2/crx' });");
  check('rate link: Chrome Web Store when installed from Chrome', /chromewebstore\.google\.com/.test(p.js('storeReviewUrl()')));

  // Boot against a RESTORED snapshot (long pause: worker came back from storage).
  p = bootPopup({ snapshot: { reciterId: 159, surahNum: '19', status: 'ready', playing: false, elapsed: 125, duration: 600, restored: true, reqId: 5, volume: 0.8, sleepMin: 0, isLive: false } });
  await wait();
  check('restored session adopts the newest track (auto-advanced while closed)', p.js('state.reciterId') === 159 && p.js('state.surahNum') === '19' && p.js('state.elapsed') === 125);
  check('…but lands on home, not the player', p.js('state.screen') === 'home');
  p.js('toggleLastPlayed();');
  check('…and the home play button resumes (bg reloads at the saved spot)', !!p.lastSent('resume'));
  p = bootPopup({ snapshot: { reciterId: 7, surahNum: '2', status: 'ready', playing: false, elapsed: 40, duration: 600, restored: false, reqId: 3, isLive: false } });
  await wait();
  check('a live (loaded) session still reopens the player', p.js('state.screen') === 'player');

  await wait();
  if (failures) { console.error('\n' + failures + ' failure(s)'); process.exit(1); }
  console.log('\nPopup boot smoke passed.');
})();
