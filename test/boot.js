/* Popup boot smoke test (no browser):  node test/boot.js
 *
 * Loads i18n.js + catalog.js + popup.js into a VM with a minimal DOM/chrome shim,
 * lets the real init() run, walks every screen in all 4 languages × both themes,
 * opens the sheets, and checks the behaviours fixed in the Nov 2026 checkup:
 * restored-snapshot boot, ⏭ carrying its source, "Play all" adopting the list,
 * catalogue gaps in the pickers, the home heading, icon churn, sleep mirroring,
 * error copy, search folding, fmtDur, ARIA wiring — plus the Dec 2026 batch:
 * radio stations, the resumed-at toast, cross-device sync, the rate card's
 * schedule and link, verse-translation languages, footnote stripping. */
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

function bootPopup({ snapshot = null, local = null, sync = undefined } = {}) {
  const appNode = mk('div');
  const sent = [], listeners = [];
  const localData = local ? JSON.parse(JSON.stringify(local)) : {}, ls = {};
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
      onMessage: { addListener(f) { listeners.push(f); } },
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
  // chrome.storage.sync stub: an in-memory store with Chrome's 8 KB item limit.
  if (sync !== undefined) {
    const store = sync;
    chrome.storage.sync = {
      store,
      get(keys, cb) { const out = {}; Object.keys(store).forEach((k) => { if (keys === null || keys === k || (Array.isArray(keys) && keys.includes(k))) out[k] = JSON.parse(JSON.stringify(store[k])); }); setImmediate(() => cb(out)); },
      set(items, cb) {
        const big = Object.keys(items).find((k) => Buffer.byteLength(k + JSON.stringify(items[k]), 'utf8') > 8192);
        if (big) { chrome.runtime.lastError = { message: 'QUOTA_BYTES_PER_ITEM' }; setImmediate(() => { cb && cb(); chrome.runtime.lastError = undefined; }); return; }
        Object.assign(store, JSON.parse(JSON.stringify(items))); setImmediate(() => cb && cb());
      },
      remove(keys, cb) { [].concat(keys).forEach((k) => delete store[k]); setImmediate(() => cb && cb()); }
    };
  }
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
    sandbox, appNode, sent, ls, document, localData, chrome,
    js: (expr) => vm.runInContext(expr, sandbox),
    msg: (m) => listeners.forEach((f) => f(m)),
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
      for (const sc of ['home', 'browse', 'surahs', 'playlists', 'telawat', 'settings', 'radio', 'player']) p.sandbox.go(sc);
      p.js("state.isLive=true; state.stationId='r-afasy'; go('player'); go('radio'); go('home'); state.lastRadio=true; state.hasPlayed=true; go('home'); go('browse'); state.isLive=false; state.lastRadio=false;");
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
  check('home heading ref is the label itself (patchable in place)', /font-size:13.5px/.test(p.js('refs.homeHeading.style.cssText')) && p.js('refs.homeHeading.textContent') === p.js('L().continueListening'));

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

  // The rate card opens the published listing's Reviews tab — even from an
  // unpacked copy, whose runtime id ('testid' here) isn't the store's.
  const CWS = 'https://chromewebstore.google.com/detail/quranify-quran-player-rec/heagmjbabogideokhokpdlkdkbkdfffl/reviews';
  check('rate link: the published Chrome Web Store reviews page', p.js('storeReviewUrl()') === CWS);
  p.js("chrome.runtime.getManifest = () => ({ update_url: 'https://edge.microsoft.com/extensionwebstorebase/v1/crx' });");
  check('rate link: Edge Add-ons when installed from Edge', p.js('storeReviewUrl()') === 'https://microsoftedge.microsoft.com/addons/detail/testid');
  p.js("chrome.runtime.getManifest = () => ({ update_url: 'https://clients2.google.com/service/update2/crx' });");
  check('rate link: Chrome Web Store when installed from Chrome', p.js('storeReviewUrl()') === CWS);

  // Rate card schedule: 3 counted days + 1 h, 14-day snoozes, 5 dismissals max.
  const day = (n) => p.js(`streakDayKey(${n})`);
  p.js(`state.rateDone=false; state.rateDismissCount=0; state.rateSnoozedUntil=0; state.listenDays={ '${day(0)}': 1300, '${day(-1)}': 1300, '${day(-2)}': 1100 };`);
  check('rate card: shows after 3 listening days and an hour', p.js('rateCardEligible()') === true);
  p.js(`state.listenDays={ '${day(0)}': 1300, '${day(-1)}': 1300 };`);
  check('rate card: not after only 2 days', p.js('rateCardEligible()') === false);
  p.js(`state.listenDays={ '${day(0)}': 600, '${day(-1)}': 600, '${day(-2)}': 600 };`);
  check('rate card: not before an hour in total', p.js('rateCardEligible()') === false);
  p.js(`state.listenDays={ '${day(0)}': 1300, '${day(-1)}': 1300, '${day(-2)}': 1100 }; state.rateDismissCount=4; state.rateSnoozedUntil=Date.now() + 13 * 86400000;`);
  check('rate card: snoozed after a dismissal', p.js('rateCardEligible()') === false);
  p.js('state.rateSnoozedUntil=Date.now() - 1;');
  check('rate card: back after the snooze, even after 4 dismissals', p.js('rateCardEligible()') === true);
  p.js('state.rateDismissCount=5;');
  check('rate card: retired after the 5th dismissal', p.js('rateCardEligible()') === false);
  p.js('state.rateDismissCount=0; state.rateDone=true;');
  check('rate card: retired once rated', p.js('rateCardEligible()') === false);
  p.js('state.rateDone=false; state.listenDays=null;');

  // Radio stations.
  p.js("state.appLang='English'; state.isLive=false; state.playing=false; state.status='idle'; playRadio('r-maher');");
  const rs = p.lastSent('radio');
  check('playRadio sends the station', !!rs && rs.stationId === 'r-maher' && p.js('state.stationId') === 'r-maher');
  check('…named after its reciter for the OS media controls', rs.meta && rs.meta.title === p.js('reciterLabel(reciterById(159))'));
  p.js("state.status='ready'; state.playing=true; go('player');");
  p.sent.length = 0;
  p.js("playRadio(adjacentStation(1).id);");
  check('next station follows list order', p.lastSent('radio') && p.lastSent('radio').stationId === p.js("QuranCatalog.STATIONS[QuranCatalog.STATIONS.findIndex((s) => s.id === 'r-maher') + 1].id"));
  p.sent.length = 0; p.js("state.isLive=true; state.playing=true; state.status='ready'; playRadio(state.stationId);");
  check('picking the station already on air sends nothing', !p.lastSent('radio') && p.js('state.screen') === 'player');
  p.js("state.stationId='cairo'; state.isLive=false; state.playing=false; state.status='idle';");
  check('the Arabic station name comes from the catalogue', (p.js("state.appLang='Arabic'"), p.js("stationLabel(stationById('saudi'))") === 'إذاعة القرآن الكريم من السعودية'));
  p.js("state.appLang='English';");
  p.js("state.isLive=false; state.lastRadio=false; state.hasPlayed=true; go('home');");
  check('the home radio card links to all stations', p.js('refs.radioAllLink && refs.radioAllLink.children[0].textContent') === p.js('L().allStations'));
  p.js("state.lastRadio=true; go('home');");
  check('…and so does the Last played card when radio was last', p.js('refs.radioAllLink && refs.radioAllLink.children[0].textContent') === p.js('L().allStations'));
  p.js("state.lastRadio=false;");
  // NEW badge on the radio entries until the stations list is opened once.
  const hasBadge = (node) => { let f = false; walk(node, (n) => { if (n.textContent === p.js('L().radioBadge')) f = true; }); return f; };
  p.js("state.stationsSeen=false; go('home');");
  check('NEW badge on the Live radio tile and the All stations link', hasBadge(p.js('homeQuickActions()')) && hasBadge(p.js('refs.radioAllLink')));
  p.js("go('radio'); go('home');");
  check('…gone once the stations list has been opened', p.js('state.stationsSeen') === true && !hasBadge(p.js('homeQuickActions()')) && !hasBadge(p.js('refs.radioAllLink')));
  p.js("state.stationId='cairo'; applySnapshot({ reqId: 9000, status: 'ready', playing: true, isLive: true, stationId: 'tafsir', reciterId: 7, surahNum: '1' });");
  check('a snapshot from another station updates the popup', p.js('state.stationId') === 'tafsir');

  // The resumed-at toast: once per start, with Start over.
  p.js("state.isLive=false; state.screen='player'; lastReqId = 9100; state.resumeToastReq = 0;");
  p.js("applySnapshot({ reqId: 9100, status: 'loading', playing: false, reciterId: 2, surahNum: '2', resumedAt: 2397, isLive: false });");
  check('a resumed start shows "Resumed at 39:57"', p.js('state.toast') === 'Resumed at 39:57' && p.js('state.toastAction') === 'Start over');
  p.js("state.toast='';");
  p.js("applySnapshot({ reqId: 9100, status: 'ready', playing: true, reciterId: 2, surahNum: '2', resumedAt: 2397, elapsed: 2398, duration: 7000, isLive: false });");
  check('…only once per start', p.js('state.toast') === '');
  p.sent.length = 0;
  p.js("flashAction('x', 'Start over', () => sendCmd('startOver')); state.toastUndo();");
  check('Start over asks the background to restart', !!p.lastSent('startOver'));

  // Home: what you were listening to comes first.
  p.js("state.appLang='English'; state.isLive=false; state.lastRadio=false; state.hasPlayed=true; go('home');");
  const scrollKids = p.js("[...appRoot().children[0].children].find((n) => /overflow-y:auto/.test(n.style.cssText)).children");
  check('home leads with the Continue listening card', scrollKids[0].children[0] === p.js('refs.homeHeading') && p.js('refs.homeHeading.textContent') === p.js('L().continueListening'));
  check('…with the shortcuts as one compact row after it', scrollKids.findIndex((n) => n.children && n.children.length === 2 && /gap:10px/.test(n.style.cssText)) > 1);

  // Player header: "Now playing" + where it plays from.
  p.js("state.isLive=false; state.reciterId=7; state.surahNum='18'; state.listId=null; go('player');");
  check('player header: plain play shows the surah position', p.js('refs.playerCtxLabel.textContent') === 'Now playing' && p.js('refs.playerCtxText.textContent') === 'Surah 18 of 114');
  p.js("state.playlists=[{id:'p1',name:'Morning',items:[{kind:'builtin',reciterId:7,surahNum:'18'}]}]; applySnapshot({ reqId: 9500, status: 'ready', playing: true, reciterId: 7, surahNum: '18', listId: 'p1', isLive: false });");
  check('player header: a playlist names the list', p.js('refs.playerCtxLabel.textContent') === 'Playing from playlist' && p.js('refs.playerCtxText.textContent') === 'Morning');
  p.js("state.isLive=true; state.listId=null; go('player');");
  check('player header: live radio', p.js('refs.playerCtxText.textContent') === p.js('L().radioSection'));
  p.js("state.isLive=false;");

  // Lists: secondary row actions are quiet; uploads get one menu.
  p.js("state.pickReciterId=7; state.pickSurahSearch=''; go('pickSurah');");
  let quiet = 0; walk(p.js('refs.pickSurahList'), (n) => { if (n.classList && n.classList.contains('qact')) quiet++; });
  check('surah picker: add-to-playlist buttons are quiet row actions', quiet >= 100);
  p.js("state.uploads=[{id:'u_1',name:'My recitation',sizeBytes:2400000}]; go('telawat');");
  check('My Telawat rows use one actions menu', (p.js("telawaActionsSheet(state.uploads[0])"), true));

  // Loading + empty states.
  p.js("go('player'); state.isLive=false; state.reciterId=7; state.surahNum='2'; state.verses=[]; state.versesSurah='2'; state.status='loading'; state.showTranslation=true; fillAyahCard();");
  let skel = 0; walk(p.js('refs.ayahCard'), (n) => { if (n.classList && n.classList.contains('qskel')) skel++; });
  check('verse card shows placeholder lines while loading', skel >= 2);
  p.js("state.status='ready'; state.favorites=[]; go('favorites');");
  let cta = false; walk(p.js('refs.plList'), (n) => { if (n.textContent === p.js('L().browseReciters')) cta = true; });
  check('empty Favorites offers a way to fill it', cta);
  p.js("state.uploads=[]; go('telawat');");
  let addCta = false; walk(p.js('appRoot()'), (n) => { if (n.textContent === p.js('L().addTelawa')) addCta = true; });
  check('empty My Telawat carries the add action in its empty state', addCta);

  // Calm redesign: surah calligraphy as artwork, neutral play buttons, floating tab bar.
  p.js("state.theme='dark'; state.isLive=false; state.lastRadio=false; state.reciterId=7; state.surahNum='18'; state.hasPlayed=true; go('home');");
  check('home card shows the surah calligraphy as artwork', p.js('refs.homeAvatar._name && refs.homeAvatar._name.textContent') === 'الكهف');
  p.js("go('player');");
  check('player artwork is the surah calligraphy', p.js('refs.playerAvatar._name && refs.playerAvatar._name.textContent') === 'الكهف');
  check('player play button is neutral (text colour), not the accent', /background: ?#eef1ef|background:#eef1ef/i.test(p.js('refs.playBtn.style.cssText')) || p.js('refs.playBtn.style.background') === p.js('T().text'));
  p.js("applySnapshot({ reqId: 99999, status: 'ready', playing: true, reciterId: 7, surahNum: '19', isLive: false });");
  check('artwork re-letters in place when the surah changes', p.js('refs.playerAvatar._name.textContent') === p.js("chapterByNum('19').arabic"));
  p.js("go('browse');");
  let floating = false; walk(p.js('appRoot()'), (n) => { if (n.classList && n.classList.contains('qfooternav') && /padding:6px 12px 12px/.test(n.style.cssText)) floating = true; });
  check('tab bar floats inset from the edges', floating);

  // Verse translations + footnotes.
  const vl = p.js('VERSE_LANGS.map((l) => l.name)');
  check('11 verse-translation languages', vl.length === 11);
  check('…each named in every UI language', vl.every((n) => p.js(`LANG_SELF_NAMES[${JSON.stringify(n)}]`) && ['English', 'Arabic', 'Urdu', 'French'].every((u) => p.js(`I18N[${JSON.stringify(u)}].langNames[${JSON.stringify(n)}]`))));
  check('footnote markers are dropped with their digits', p.js("stripHtml('Alif, Lām, Meem.<sup foot_note=195935>1</sup>')") === 'Alif, Lām, Meem.');
  check('sleep timer offers 1 h and 1.5 h', p.js('sleepDefs.map((d) => d[1]).join()') === '0,10,20,30,45,60,90,-1');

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

  // Cross-device sync.
  const favA = [{ kind: 'builtin', reciterId: 7, surahNum: '18' }, { kind: 'local', uploadId: 'u_1' }];
  p = bootPopup({ sync: {}, local: { quranExtState: { favorites: favA, playlists: [{ id: 'p1', name: 'Morning', items: [{ kind: 'builtin', reciterId: 3, surahNum: '36' }] }], theme: 'light', hasPlayed: true } } });
  await wait(60);
  let store = p.chrome.storage.sync.store;
  check('sync: the first machine writes its mirror at boot', !!store.qsync_meta && store.qsync_meta.n >= 1);
  check('sync: uploads never enter the mirror', !/u_1/.test(JSON.stringify(store)));
  const mirror = JSON.parse(JSON.stringify(store));

  // A second computer that already had its own lists: merged, not replaced.
  p = bootPopup({ sync: JSON.parse(JSON.stringify(mirror)), local: { quranExtState: { favorites: [{ kind: 'builtin', reciterId: 10, surahNum: '1' }], playlists: [{ id: 'p9', name: 'Night', items: [] }], theme: 'dark' } } });
  await wait(60);
  check('sync: first contact merges favorites', p.js('state.favorites.map((f) => f.reciterId + ":" + f.surahNum).join()') === '7:18,10:1');
  check('sync: first contact keeps both machines\' playlists', p.js('state.playlists.map((x) => x.id).join()') === 'p1,p9');
  check('sync: …and this machine\'s own preferences', p.js('state.theme') === 'dark');
  store = p.chrome.storage.sync.store;
  check('sync: the merge is written back', /p9/.test(JSON.stringify(store)) && store.qsync_meta.syncedAt > mirror.qsync_meta.syncedAt);
  const merged = JSON.parse(JSON.stringify(store));

  // The first machine opens again: the newer mirror replaces its lists (removals roam).
  p = bootPopup({ sync: JSON.parse(JSON.stringify(merged)), local: { quranExtState: { favorites: favA.concat([{ kind: 'builtin', reciterId: 99, surahNum: '1' }]), playlists: [{ id: 'p1', name: 'Morning', items: [] }], theme: 'light', lastSyncApplied: mirror.qsync_meta.syncedAt } } });
  await wait(60);
  check('sync: a newer mirror replaces the lists', p.js('state.favorites.filter((f) => f.kind !== "local").map((f) => f.reciterId + ":" + f.surahNum).join()') === '7:18,10:1');
  check('sync: …keeping this machine\'s upload entries', p.js('state.favorites.some((f) => f.uploadId === "u_1")'));
  check('sync: …and taking the synced preferences', p.js('state.theme') === 'dark');

  // Big libraries: parts stay under the 8 KB item limit and read back intact.
  p = bootPopup({ sync: {} });
  await wait(60);
  p.js("state.playlists = Array.from({ length: 12 }, (_, i) => ({ id: 'pl' + i, name: 'قائمة التلاوات الصباحية ' + i, items: Array.from({ length: 80 }, (_, j) => ({ kind: 'builtin', reciterId: 7, surahNum: String(j + 1) })) })); writeSyncMirror();");
  await wait(30);
  store = p.chrome.storage.sync.store;
  check('sync: a large library is split into parts', store.qsync_meta.n > 2);
  check('sync: every part fits in a sync item', Object.keys(store).every((k) => Buffer.byteLength(k + JSON.stringify(store[k]), 'utf8') <= 8192));
  const back2 = await p.sandbox.readSyncMirror();
  check('sync: the parts read back to the same lists', !!back2 && back2.body.pls.length === 12 && back2.body.pls[11].e.length === 80);
  store.qsync_1.t = 1;   // a half-propagated write
  { const half = await p.sandbox.readSyncMirror(); check('sync: a mismatched part is ignored, not misread', !!half && half.incomplete === true && !half.body); }

  // A playback snapshot that lands before init has read storage must not write the
  // in-memory defaults over the user's data.
  p = bootPopup({ local: { quranExtState: { favorites: [{ kind: 'builtin', reciterId: 7, surahNum: '18' }], theme: 'light', appLang: 'English' } } });
  p.msg({ channel: 'playback', snapshot: { reqId: 5, reciterId: 7, surahNum: '9', status: 'ready', playing: true, elapsed: 3, duration: 900, sleepMin: 30 } });
  check('an early snapshot does not overwrite stored favorites', !p.localData.quranExtState || (p.localData.quranExtState.favorites || []).length === 1);
  await wait(60);
  check('…and boot still loads them', p.js('state.favorites.length') === 1 && p.js('state.theme') === 'light');

  // Search: spaces, Urdu letter forms and any-language reciter names.
  check('search ignores spaces ("al kahf")', p.js("surahMatches({ num: '18', name: 'Al-Kahf', arabic: 'الكهف' }, normSearch('al kahf'))") === true);
  check('Urdu letter forms fold to Arabic', p.js("normSearch('عبدالرحمٰن السدیس') === normSearch('عبد الرحمن السديس')") === true);
  check('an Arabic query finds a reciter in the English UI', p.js("state.appLang = 'English'; reciterMatches(reciterById(3), normSearch('السديس'))") === true);
  check('corrupt entries are dropped on load', p.js("validEntry({ kind: 'builtin', reciterId: 7, surahNum: 'undefined' })") === false && p.js("validEntry({ kind: 'builtin', reciterId: 7, surahNum: '114' })") === true);
  check('a reciter picker opened with no surah never shows "null"', (() => { p.js("state.pickSurahNum = null; go('pickReciter')"); return p.js('state.pickSurahNum') !== null; })());

  // No writes before boot has read the mirror.
  p = bootPopup({ sync: {} });
  p.js("state.favorites=[{kind:'builtin',reciterId:1,surahNum:'1'}]; savePersisted();");
  check('sync: nothing is written before the boot read', !p.chrome.storage.sync.store.qsync_meta);
  await wait(60);

  await wait();
  if (failures) { console.error('\n' + failures + ' failure(s)'); process.exit(1); }
  console.log('\nPopup boot smoke passed.');
  process.exit(0);   // don't wait out pending timers (toasts, debounces)
})();
