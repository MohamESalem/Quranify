/* Quran Extension — popup UI.
 *
 * Rendering model (important): the popup builds a screen's DOM ONCE when the screen
 * changes, then mutates individual nodes in place for everything else — toggles,
 * play/pause, progress bar, the live ayah card, toasts. Nothing that happens while a
 * screen is open rebuilds it, so there is no flash and no scroll jump. `refs` holds
 * the live nodes for the current screen; `patchXxx()` functions update them.
 *
 * Audio lives in the background service worker's offscreen document, so it keeps
 * playing when the popup closes. The popup sends commands (sendCmd) and listens for
 * playback snapshots (chrome.runtime.onMessage 'playback' channel).
 *
 * Two distinct language settings:
 *   - appLang   : the interface language (labels/buttons + page direction) via I18N
 *   - verseLang : the language of the ayah translation shown under the player
 */

'use strict';

/* ----------------------------------------------------------------------------
 * Theme
 * -------------------------------------------------------------------------- */
// Base (accent-agnostic) surface/text tokens per mode. The accent-derived tokens
// (accent / accentSoft / accentText / accentText2 / glow / toastBg) are layered on
// top from ACCENTS[state.accent] by T(), so the whole app can be recolored by
// swapping one hue — the personalization "accent color" setting.
const THEMES = {
  dark: { bg: '#11171a', panel: '#1a2225', panel2: '#212b2e', line: '#273337', line2: '#2f3c40', text: '#e9f0ea', sub: '#9aa8a0', faint: '#7d8b83', label: '#7f8e86', chipBg: '#1f292c', chipBorder: '#33433f', track: '#33433f', shadow: 'rgba(0,0,0,0.45)' },
  // Light-theme greys are tuned for WCAG AA on the white panels: sub 6.0:1,
  // faint 4.7:1, label 4.0:1 (bold uppercase micro-headings). The older, paler
  // values (#8a938c / #97a09a) sat near 3:1 and washed out at 11–12px.
  light: { bg: '#f7f9f7', panel: '#ffffff', panel2: '#ffffff', line: '#e6eae4', line2: '#dee3dd', text: '#243029', sub: '#586660', faint: '#697671', label: '#75827a', chipBg: '#ffffff', chipBorder: '#d5dcd4', track: '#c9d1c8', shadow: 'rgba(40,60,48,0.12)' }
};
// Selectable accent palettes. Each provides a dark + light variant of the accent
// tokens. `grad` is a two-stop [from,to] used to build vivid brand gradients on
// the play button, hero cards, and headers (the "bolder" look). Green is default.
const ACCENTS = {
  green:  { name: 'Green',  swatch: '#3fae6b', dark: { accent: '#3fae6b', accentSoft: '#16331f', accentText: '#7fd99f', accentText2: '#a7e6bf', glow: 'rgba(63,174,107,0.22)', toastBg: '#0d2417', grad: ['#43c078', '#2f8f76'] }, light: { accent: '#1a5e37', accentSoft: '#eaf3ec', accentText: '#1e6b41', accentText2: '#155230', glow: 'rgba(26,94,55,0.16)', toastBg: '#1b3a26', grad: ['#2f9e5e', '#1a5e37'] } },
  teal:   { name: 'Teal',   swatch: '#2bb6a6', dark: { accent: '#2bb6a6', accentSoft: '#0f3330', accentText: '#6ee0d3', accentText2: '#9aeee4', glow: 'rgba(43,182,166,0.22)', toastBg: '#08322d', grad: ['#33c6b4', '#1f8f9e'] }, light: { accent: '#0f7a70', accentSoft: '#e6f4f2', accentText: '#0e7168', accentText2: '#0a544d', glow: 'rgba(15,122,112,0.16)', toastBg: '#0e3f3a', grad: ['#1aa093', '#0f7a70'] } },
  blue:   { name: 'Blue',   swatch: '#3f8fe0', dark: { accent: '#3f8fe0', accentSoft: '#122740', accentText: '#88bbf0', accentText2: '#aed2f6', glow: 'rgba(63,143,224,0.22)', toastBg: '#0c2138', grad: ['#4f9bf0', '#3f6fe0'] }, light: { accent: '#1f5fb0', accentSoft: '#e8f1fb', accentText: '#215fa8', accentText2: '#184a85', glow: 'rgba(31,95,176,0.16)', toastBg: '#173a63', grad: ['#3579d0', '#1f5fb0'] } },
  purple: { name: 'Purple', swatch: '#8b6fd6', dark: { accent: '#8b6fd6', accentSoft: '#241d3d', accentText: '#bda9ef', accentText2: '#d3c5f5', glow: 'rgba(139,111,214,0.22)', toastBg: '#1c1636', grad: ['#9a7fe4', '#6f5fd6'] }, light: { accent: '#5b45b0', accentSoft: '#f0ecfb', accentText: '#5a45a8', accentText2: '#463585', glow: 'rgba(91,69,176,0.16)', toastBg: '#2a2063', grad: ['#7a5fd0', '#5b45b0'] } },
  gold:   { name: 'Gold',   swatch: '#c79a3a', dark: { accent: '#c79a3a', accentSoft: '#332811', accentText: '#e6c878', accentText2: '#f0dba0', glow: 'rgba(199,154,58,0.22)', toastBg: '#2e2308', grad: ['#d6a842', '#b07c2f'] }, light: { accent: '#9a7112', accentSoft: '#f8f1df', accentText: '#8a6510', accentText2: '#6b4e0c', glow: 'rgba(154,113,18,0.16)', toastBg: '#4d3a0e', grad: ['#c08f1f', '#9a7112'] } }
};
const DEFAULT_ACCENT = 'green';
function accentDef() { return ACCENTS[state.accent] || ACCENTS[DEFAULT_ACCENT]; }
// Merge base surfaces with the chosen accent's tokens for the active mode. Cached
// per (theme,accent) so it's cheap to call repeatedly during a build.
let _themeCache = { key: null, val: null };
function T() {
  const mode = THEMES[state.theme] ? state.theme : 'dark';
  const acc = ACCENTS[state.accent] ? state.accent : DEFAULT_ACCENT;
  const key = mode + ':' + acc;
  if (_themeCache.key === key) return _themeCache.val;
  const val = Object.assign({}, THEMES[mode], ACCENTS[acc][mode]);
  _themeCache = { key, val };
  return val;
}
// Vivid brand gradient from the active accent — used on primary buttons, hero
// surfaces and headers for the bolder look. `dir` defaults to 135deg.
function accentGradient(dir) {
  const g = accentDef()[state.theme === 'light' ? 'light' : 'dark'].grad;
  // Default diagonal mirrors under RTL (225deg) so the light-to-dark sweep runs
  // start→end in both directions.
  return `linear-gradient(${dir || (L().rtl ? '225deg' : '135deg')}, ${g[0]} 0%, ${g[1]} 100%)`;
}
function L() { return I18N[state.appLang] || I18N.English; }
// sRGB blend of hex colours: `weight` of a over b — the same result as CSS
// color-mix(in srgb, a <weight×100>%, b), without needing Chrome 111.
function mixHex(a, b, weight) {
  const rgb = (h) => { h = String(h).replace('#', ''); if (h.length === 3) h = h.split('').map((x) => x + x).join(''); const n = parseInt(h.slice(0, 6), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const A = rgb(a), B = rgb(b);
  return '#' + A.map((v, i) => Math.round(v * weight + B[i] * (1 - weight)).toString(16).padStart(2, '0')).join('');
}
// Soft elevation for cards/banners — a quiet shadow that reads as "this sits
// above the page" without looking heavy. `lift` (default 1) scales the depth.
// Two-layer: a soft ambient falloff + a tight contact line, so cards read as
// genuinely floating rather than just tinted (design system v2 elevation).
function cardShadow(lift) { const c = T(); const k = lift || 1; return `0 ${(2 * k).toFixed(0)}px ${(12 * k).toFixed(0)}px -${(4 * k).toFixed(0)}px ${c.shadow}, 0 1px 2px -1px ${c.shadow}`; }
// A soft diagonal accent gradient for "hero" surfaces (the home Last Played card),
// so it reads as the primary, most-inviting element instead of a flat tint. Tuned
// per theme: a darker-to-soft blend on dark, a near-white-to-tint blend on light.
function heroGradient() {
  const c = T();
  const dir = L().rtl ? '225deg' : '135deg';   // mirror the diagonal under RTL
  return state.theme === 'dark'
    ? `linear-gradient(${dir}, ${c.accentSoft} 0%, ${c.panel2} 100%)`
    : `linear-gradient(${dir}, ${c.accentSoft} 0%, ${c.panel} 78%)`;
}
// Faint oversized 8-point star pinned to a hero card's corner — a quiet Islamic
// geometric signature on the primary cards. The host card needs position:relative
// and overflow:hidden. Colour follows the card's identity (accent for recitations,
// red for the live-radio card).
function heroOrnament(color) {
  // Pinned to the inline-END corner (right in LTR, left in RTL) so the ornament
  // mirrors with the layout. Light-theme opacity is a touch higher — the same
  // alpha that reads on dark all but vanished on white.
  const side = L().rtl ? 'left' : 'right';
  const orn = el('div', `position:absolute;top:-30px;${side}:-30px;width:124px;height:124px;pointer-events:none;color:${color};opacity:${state.theme === 'dark' ? 0.13 : 0.12};`);
  orn.innerHTML = `<svg viewBox="0 0 100 100" width="100%" height="100%"><g fill="none" stroke="currentColor" stroke-width="2"><rect x="21" y="21" width="58" height="58"/><rect x="21" y="21" width="58" height="58" transform="rotate(45 50 50)"/></g><g fill="none" stroke="currentColor" stroke-width="1.2"><rect x="35" y="35" width="30" height="30" transform="rotate(22.5 50 50)"/></g></svg>`;
  return orn;
}
// Seamless tiled star-and-cross tessellation (the classic khatam lattice) as a
// CSS background-image layer. An 8-point star sits at the tile's center and at
// each corner, so tiles join into a diagonal lattice of interlaced stars — the
// signature geometry of Islamic ornament. Very low alpha: it must read as fabric
// texture behind content, never as pattern competing with it. `color` overrides
// the accent-derived default (a full CSS color, e.g. a red tint for live radio).
function geoTileBg(color) {
  const c = T();
  // Light theme gets a higher alpha ('20' vs the old '14') — the lattice is part
  // of the app's identity and was nearly invisible on white surfaces.
  const col = color || (c.accentText + (state.theme === 'dark' ? '1c' : '20'));
  const star = (cx, cy) => `<g transform="translate(${cx} ${cy})"><rect x="-11" y="-11" width="22" height="22"/><rect x="-11" y="-11" width="22" height="22" transform="rotate(45)"/></g>`;
  const svgStr = `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56" viewBox="0 0 56 56"><g fill="none" stroke="${col}" stroke-width="1">${star(28, 28)}${star(0, 0)}${star(56, 0)}${star(0, 56)}${star(56, 56)}</g></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svgStr)}")`;
}
// Surah-number medallion: the interlaced two-square octagram used as the ayah/surah
// marker in printed mushafs, drawn around the number. Fills are painted first and
// strokes on top so the two squares read as one interlaced rosette. Digits follow
// the app language (Arabic-Indic in Arabic/Urdu) like a real mushaf.
function surahMedallion(num, size) {
  const c = T();
  const s = size || 38;
  const wrap = el('div', `position:relative;width:${s}px;height:${s}px;flex:none;display:flex;align-items:center;justify-content:center;`);
  const art = el('div', 'position:absolute;inset:0;pointer-events:none;');
  art.innerHTML = `<svg viewBox="0 0 44 44" width="100%" height="100%">
    <g fill="${c.accentSoft}"><rect x="9" y="9" width="26" height="26" rx="6"/><rect x="9" y="9" width="26" height="26" rx="6" transform="rotate(45 22 22)"/></g>
    <g fill="none" stroke="${c.accent}" stroke-width="1.1" opacity="0.75"><rect x="9" y="9" width="26" height="26" rx="6"/><rect x="9" y="9" width="26" height="26" rx="6" transform="rotate(45 22 22)"/></g>
  </svg>`;
  const digits = (state.appLang === 'Arabic' || state.appLang === 'Urdu') ? toArabicDigits(num) : String(num);
  const label = el('span', `position:relative;color:${c.accentText};font-weight:700;font-size:${String(num).length > 2 ? 10.5 : 12.5}px;letter-spacing:-0.2px;`, { text: digits });
  wrap.appendChild(art); wrap.appendChild(label);
  return wrap;
}

/* ----------------------------------------------------------------------------
 * Data
 * -------------------------------------------------------------------------- */
const avatarColors = ['#3f8f5d', '#4a7ba6', '#a67c4a', '#7b6bb0', '#b06b6b', '#5a9e8f', '#9e8a4a', '#6b8fb0', '#8f6ba6', '#5d9e6b', '#5d8f5d', '#a68f4a'];
// Darker partner shade for each avatar colour — together they form the two-tone
// gradient behind every reciter avatar (the "geometric art" look).
const avatarColors2 = ['#2a6440', '#325675', '#755733', '#564a7e', '#7e4a4a', '#3e7064', '#706133', '#4a657e', '#644a75', '#40704a', '#406440', '#756433'];
function avatarGrad(idx) { const i = ((idx % avatarColors.length) + avatarColors.length) % avatarColors.length; return `linear-gradient(135deg, ${avatarColors[i]} 0%, ${avatarColors2[i]} 100%)`; }
// Faint 8-point star ornament (two overlaid squares, the classic Islamic rosette)
// laid over the gradient. Quiet enough that the initials stay the focal point.
const AVATAR_STAR = `<svg viewBox="0 0 100 100" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;width:100%;height:100%;display:block;">
  <g fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="1.6">
    <rect x="27" y="27" width="46" height="46"/>
    <rect x="27" y="27" width="46" height="46" transform="rotate(45 50 50)"/>
  </g>
  <g fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="1.2">
    <rect x="9" y="9" width="82" height="82"/>
    <rect x="9" y="9" width="82" height="82" transform="rotate(45 50 50)"/>
  </g>
</svg>`;
// A reciter avatar: two-tone gradient + star ornament + soft top-light sheen +
// initials. `radius` defaults to a circle (circles are for people everywhere in
// the app). The initials span is kept on `_txt` so patch functions can update the
// avatar IN PLACE (updateAvatarArt) without wiping the ornament children.
function avatarArtNode(idx, size, fs, textStr, radius) {
  const wrap = el('div', `position:relative;width:${size}px;height:${size}px;border-radius:${radius || '50%'};overflow:hidden;flex:none;background:${avatarGrad(idx)};display:flex;align-items:center;justify-content:center;`);
  const orn = el('div', 'position:absolute;inset:0;pointer-events:none;'); orn.innerHTML = AVATAR_STAR;
  const sheen = el('div', 'position:absolute;inset:0;pointer-events:none;background:radial-gradient(circle at 32% 26%, rgba(255,255,255,0.18), transparent 58%);');
  const txt = el('span', `position:relative;color:#fff;font-weight:600;font-size:${fs}px;text-shadow:0 1px 3px rgba(0,0,0,0.28);`, { text: textStr });
  wrap.appendChild(orn); wrap.appendChild(sheen); wrap.appendChild(txt);
  wrap._txt = txt;
  return wrap;
}
// In-place re-skin of an avatarArtNode (gradient + initials) for the patch paths.
// Never assign textContent on the wrapper — that would wipe the ornament layers.
function updateAvatarArt(node, idx, textStr) {
  if (!node) return;
  node.style.background = avatarGrad(idx);
  if (node._txt) node._txt.textContent = textStr;
}

// Tiny three-bar "now playing" mark for list rows whose item is the active
// source — the accentSoft row tint alone is too subtle on the light theme.
// Bars animate (qwave) while audio is actually playing, freeze when paused.
// State reflects build time; rows aren't live-patched (the mini-player is the
// live surface), which is fine for a static row marker.
function nowPlayingGlyph() {
  const c = T();
  const g = el('span', 'display:flex;align-items:flex-end;gap:2px;height:14px;flex:none;');
  [7, 12, 9].forEach((h, i) => g.appendChild(el('span', `width:2.5px;border-radius:2px;background:${c.accent};height:${h}px;transform-origin:bottom;animation:qwave ${(0.9 + i * 0.12).toFixed(2)}s ease-in-out infinite;animation-delay:${(-i * 0.18).toFixed(2)}s;animation-play-state:${state.playing ? 'running' : 'paused'};`)));
  return g;
}

// Reciter names localized per app language (en / ar / ur / fr). Recitation-style
// suffixes (Murattal/Mujawwad/Muallim) are localized via STYLES below.
// Each id is verified against the actual audio URL returned by Quran.com's
// chapter_recitations/{id} endpoint (the API's own name metadata is unreliable,
// e.g. id 11 is mislabeled there), so identities here come from the audio path.
// Each reciter carries a `cat` (category) used to group the list into sections.
// Categories: haramain (imams of Makkah/Madinah), egypt, gulf, other, taraweeh.
// CATS below controls section order + localized headings. `year` is set on the
// taraweeh archives so the same location across different years is distinguishable.
const RECITERS = [
  // ---- Imams of the Two Holy Mosques (Makkah & Madinah) ----
  { id: 3, en: 'Abdur-Rahman as-Sudais', ar: 'عبد الرحمن السديس', ur: 'عبدالرحمٰن السدیس', fr: 'Abdur-Rahman as-Soudais', cat: 'haramain' },
  { id: 10, en: "Sa'ud ash-Shuraym", ar: 'سعود الشريم', ur: 'سعود الشریم', fr: 'Saoud ach-Chouraym', cat: 'haramain' },
  { id: 159, en: "Maher al-Mu'aiqly", ar: 'ماهر المعيقلي', ur: 'ماہر المعیقلی', fr: "Maher al-Mu'aiqly", cat: 'haramain', noSync: true },
  { id: 11, en: 'Abdul Muhsin al-Qasim', ar: 'عبد المحسن القاسم', ur: 'عبدالمحسن القاسم', fr: 'Abdul Mohsin al-Qasim', cat: 'haramain' },
  { id: 162, en: 'Abdullah Awad al-Juhani', ar: 'عبد الله عواد الجهني', ur: 'عبداللہ عواد الجہنی', fr: 'Abdullah Awad al-Juhani', cat: 'haramain' },
  { id: 160, en: 'Bandar Baleela', ar: 'بندر بليلة', ur: 'بندر بلیلہ', fr: 'Bandar Baleela', cat: 'haramain' },
  { id: 174, en: 'Yasser ad-Dussary', ar: 'ياسر الدوسري', ur: 'یاسر الدوسری', fr: 'Yasser ad-Doussary', cat: 'haramain' },
  { id: 35, en: 'Saleh al-Taleb', ar: 'صالح الطالب', ur: 'صالح الطالب', fr: 'Salih al-Talib', cat: 'haramain', noSync: true },
  { id: 43, en: 'Salah al-Budair', ar: 'صلاح البدير', ur: 'صلاح البدیر', fr: 'Salah al-Budair', cat: 'haramain', noSync: true },
  { id: 167, en: 'Ali al-Hudhaify', ar: 'علي الحذيفي', ur: 'علی الحذیفی', fr: 'Ali al-Houdhaify', cat: 'haramain', noSync: true },
  { id: 24, en: 'Abdullah Ali Jabir', ar: 'عبد الله علي جابر', ur: 'عبداللہ علی جابر', fr: 'Abdullah Ali Jaber', cat: 'haramain', noSync: true },
  { id: 22, en: 'Muhammad Ayyoub', ar: 'محمد أيوب', ur: 'محمد ایوب', fr: 'Mohammed Ayyoub', cat: 'haramain', noSync: true },
  { id: 81, en: 'Adel al-Kalbani', ar: 'عادل الكلباني', ur: 'عادل الکلبانی', fr: 'Adel al-Kalbani', cat: 'haramain', noSync: true },
  { id: 103, en: 'Ibrahim al-Akhdar', ar: 'إبراهيم الأخضر', ur: 'ابراہیم الاخضر', fr: 'Ibrahim al-Akhdar', cat: 'haramain', noSync: true },
  { id: 20, en: 'Sudais and Shuraim', ar: 'السديس والشريم', ur: 'السدیس اور الشریم', fr: 'Soudais et Chouraym', cat: 'haramain', noSync: true },

  // ---- Egyptian Reciters (classic mujawwad masters) ----
  { id: 2, en: 'AbdulBaset AbdulSamad', ar: 'عبد الباسط عبد الصمد', ur: 'عبدالباسط عبدالصمد', fr: 'AbdelBasset AbdelSamad', style: 'murattal', cat: 'egypt' },
  { id: 1, en: 'AbdulBaset AbdulSamad', ar: 'عبد الباسط عبد الصمد', ur: 'عبدالباسط عبدالصمد', fr: 'AbdelBasset AbdelSamad', style: 'mujawwad', cat: 'egypt' },
  { id: 6, en: 'Mahmoud Khalil Al-Husary', ar: 'محمود خليل الحصري', ur: 'محمود خلیل الحصری', fr: 'Mahmoud Khalil al-Houssary', cat: 'egypt' },
  { id: 12, en: 'Mahmoud Khalil Al-Husary', ar: 'محمود خليل الحصري', ur: 'محمود خلیل الحصری', fr: 'Mahmoud Khalil al-Houssary', style: 'muallim', cat: 'egypt' },
  { id: 9, en: 'Mohamed Siddiq al-Minshawi', ar: 'محمد صديق المنشاوي', ur: 'محمد صدیق المنشاوی', fr: 'Mohamed Siddiq al-Minchawi', style: 'murattal', cat: 'egypt' },
  // Quran.com's audio_url for id 8 404s; offscreen.js plays an alternate per-surah
  // source that has no segment data, so verse sync is unavailable here.
  { id: 8, en: 'Mohamed Siddiq al-Minshawi', ar: 'محمد صديق المنشاوي', ur: 'محمد صدیق المنشاوی', fr: 'Mohamed Siddiq al-Minchawi', style: 'mujawwad', cat: 'egypt', noSync: true },
  { id: 91, en: 'Mohammad al-Tablawi', ar: 'محمد الطبلاوي', ur: 'محمد الطبلاوی', fr: 'Mohammad al-Tablawi', cat: 'egypt', noSync: true },
  { id: 88, en: 'Mostafa Ismaeel', ar: 'مصطفى إسماعيل', ur: 'مصطفیٰ اسماعیل', fr: 'Mostafa Ismaeel', cat: 'egypt', noSync: true },
  { id: 79, en: 'Muhammad Hassan', ar: 'محمد حسان', ur: 'محمد حسان', fr: 'Mohammed Hassan', cat: 'egypt', noSync: true },
  { id: 126, en: 'Ahmad Nauina', ar: 'أحمد نعينع', ur: 'احمد نعینع', fr: 'Ahmad Nauina', cat: 'egypt', noSync: true },
  { id: 129, en: 'Mahmood Ali al-Banna', ar: 'محمود علي البنا', ur: 'محمود علی البنا', fr: 'Mahmoud Ali al-Banna', cat: 'egypt', noSync: true },
  { id: 128, en: 'Ali Hajjaj al-Suwaisi', ar: 'علي حجاج السويسي', ur: 'علی حجاج السویسی', fr: 'Ali Hajjaj al-Suwaisi', cat: 'egypt', noSync: true },
  { id: 74, en: 'Shawqy Hamed', ar: 'شوقي حامد', ur: 'شوقی حامد', fr: 'Shawqy Hamed', cat: 'egypt', noSync: true },
  { id: 92, en: 'Muhammad Ismaeel al-Muqaddim', ar: 'محمد إسماعيل المقدم', ur: 'محمد اسماعیل المقدم', fr: 'Mohammed Ismaeel al-Muqaddim', cat: 'egypt', noSync: true },
  { id: 108, en: 'Abdulmun’im Abdulmubdi', ar: 'عبد المنعم عبد المبدئ', ur: 'عبدالمنعم عبدالمبدی', fr: 'Abdulmunim Abdulmubdi', cat: 'egypt', noSync: true },
  { id: 135, en: 'Asim Abdulaleem', ar: 'عاصم عبد العليم', ur: 'عاصم عبدالعلیم', fr: 'Asim Abdulaleem', cat: 'egypt', noSync: true },
  { id: 85, en: 'Hatem Farid', ar: 'حاتم فريد', ur: 'حاتم فرید', fr: 'Hatem Farid', cat: 'egypt', noSync: true },

  // ---- Gulf / Khaleeji Reciters ----
  { id: 7, en: 'Mishary Rashid Alafasy', ar: 'مشاري راشد العفاسي', ur: 'مشاری راشد العفاسی', fr: 'Mishary Rashid Alafasy', cat: 'gulf' },
  { id: 4, en: 'Abu Bakr al-Shatri', ar: 'أبو بكر الشاطري', ur: 'ابو بکر الشاطری', fr: 'Abou Bakr al-Chatri', cat: 'gulf' },
  { id: 13, en: "Sa'ad al-Ghamadi", ar: 'سعد الغامدي', ur: 'سعد الغامدی', fr: 'Saad al-Ghamidi', cat: 'gulf' },
  { id: 19, en: 'Ahmed ibn Ali al-Ajamy', ar: 'أحمد بن علي العجمي', ur: 'احمد بن علی العجمی', fr: 'Ahmed ibn Ali al-Ajami', cat: 'gulf' },
  { id: 104, en: 'Nasser al-Qatami', ar: 'ناصر القطامي', ur: 'ناصر القطامی', fr: 'Nasser al-Qatami', cat: 'gulf', noSync: true },
  { id: 116, en: 'Idris Abkar', ar: 'إدريس أبكر', ur: 'ادریس ابکر', fr: 'Idris Abkar', cat: 'gulf', noSync: true },
  { id: 113, en: 'Ahmad al-Hudhaify', ar: 'أحمد الحذيفي', ur: 'احمد الحذیفی', fr: 'Ahmad al-Houdhaify', cat: 'gulf', noSync: true },
  { id: 170, en: 'Khalid al-Jaleel', ar: 'خالد الجليل', ur: 'خالد الجلیل', fr: 'Khalid al-Jalil', cat: 'gulf' },
  { id: 5, en: 'Hani ar-Rifai', ar: 'هاني الرفاعي', ur: 'ہانی الرفاعی', fr: 'Hani ar-Rifai', cat: 'gulf' },
  { id: 165, en: 'Nabil ar-Rifai', ar: 'نبيل الرفاعي', ur: 'نبیل الرفاعی', fr: 'Nabil ar-Rifai', cat: 'gulf', noSync: true },
  { id: 14, en: 'Fares Abbad', ar: 'فارس عباد', ur: 'فارس عباد', fr: 'Fares Abbad', cat: 'gulf' },
  { id: 18, en: 'Salah Bukhatir', ar: 'صلاح بوخاطر', ur: 'صلاح بوخاطر', fr: 'Salah Boukhatir', cat: 'gulf' },
  { id: 161, en: 'Khalifah at-Tunaiji', ar: 'خليفة الطنيجي', ur: 'خلیفہ الطنیجی', fr: 'Khalifa at-Tunaiji', cat: 'gulf' },
  { id: 17, en: 'Sahl Yaseen', ar: 'سهل ياسين', ur: 'سہل یاسین', fr: 'Sahl Yassine', cat: 'gulf' },
  { id: 21, en: 'Abdul Azeez al-Ahmad', ar: 'عبد العزيز الأحمد', ur: 'عبدالعزیز الاحمد', fr: 'Abdul Aziz al-Ahmad', cat: 'gulf', noSync: true },
  { id: 23, en: 'Tawfeeq as-Sayegh', ar: 'توفيق الصايغ', ur: 'توفیق الصایغ', fr: 'Tawfiq as-Sayegh', cat: 'gulf', noSync: true },
  { id: 26, en: 'Mohammad al-Mehysni', ar: 'محمد المحيسني', ur: 'محمد المحیسنی', fr: 'Mohammed al-Mehysni', cat: 'gulf', noSync: true },
  { id: 166, en: 'Khalid al-Qahtani', ar: 'خالد القحطاني', ur: 'خالد القحطانی', fr: 'Khalid al-Qahtani', cat: 'gulf', noSync: true },
  { id: 158, en: 'Ali Jaber', ar: 'علي جابر', ur: 'علی جابر', fr: 'Ali Jaber', cat: 'gulf', noSync: true },
  { id: 124, en: 'Abdullah Matroud', ar: 'عبد الله مطرود', ur: 'عبداللہ مطرود', fr: 'Abdullah Matroud', cat: 'gulf', noSync: true },
  // Sourced from mp3quran.net (not on the Quran.com API). audio routed via
  // URL_OVERRIDES[243] in offscreen.js; host whitelisted in manifest CSP. noSync.
  { id: 243, en: 'Abdullah al-Mousa', ar: 'عبد الله الموسى', ur: 'عبداللہ الموسیٰ', fr: 'Abdullah al-Mousa', cat: 'gulf', noSync: true },
  { id: 15, en: 'Abdul Wadood Haneef ath-Thubaity', ar: 'عبد الودود حنيف الثبيتي', ur: 'عبدالودود حنیف الثبیتی', fr: 'Abdul Wadood Haneef ath-Thubaity', cat: 'gulf', noSync: true },
  { id: 64, en: 'Hamad Sinan', ar: 'حمد سنان', ur: 'حمد سنان', fr: 'Hamad Sinan', cat: 'gulf', noSync: true },
  { id: 53, en: 'Muhammad al-Haidan', ar: 'محمد الحيدان', ur: 'محمد الحیدان', fr: 'Mohammed al-Haidan', cat: 'gulf', noSync: true },
  { id: 106, en: 'Abdulkareem al-Hazmi', ar: 'عبد الكريم الحازمي', ur: 'عبدالکریم الحازمی', fr: 'Abdulkareem al-Hazmi', cat: 'gulf', noSync: true },
  { id: 119, en: 'Muhammad Khaleel', ar: 'محمد خليل', ur: 'محمد خلیل', fr: 'Mohammed Khaleel', cat: 'gulf', noSync: true },
  { id: 127, en: 'Akram al-Alaqimi', ar: 'أكرم العلاقمي', ur: 'اکرم العلاقمی', fr: 'Akram al-Alaqimi', cat: 'gulf', noSync: true },

  // ---- Other Reciters (incl. international) ----
  { id: 163, en: 'Abdullah Basfar', ar: 'عبد الله بصفر', ur: 'عبداللہ بصفر', fr: 'Abdullah Basfar', cat: 'other' },
  { id: 169, en: 'Muhammad Jibreel', ar: 'محمد جبريل', ur: 'محمد جبریل', fr: 'Mohammed Jibril', cat: 'other' },
  { id: 172, en: 'Hadi Toure', ar: 'هادي توري', ur: 'ہادی توری', fr: 'Hadi Touré', cat: 'other' },
  { id: 28, en: 'Ibraheem al-Jibreen', ar: 'إبراهيم الجبرين', ur: 'ابراہیم الجبرین', fr: 'Ibrahim al-Jibreen', cat: 'other', noSync: true },
  { id: 130, en: 'Wadee Hammadi al-Yamani', ar: 'وديع حمادي اليماني', ur: 'ودیع حمادی الیمانی', fr: 'Wadee Hammadi al-Yamani', cat: 'other', noSync: true },
  { id: 70, en: 'Muhammad Abdulkareem', ar: 'محمد عبد الكريم', ur: 'محمد عبدالکریم', fr: 'Mohammed Abdulkareem', cat: 'other', noSync: true },
  { id: 71, en: 'Mustafa al-Azzawi', ar: 'مصطفى العزاوي', ur: 'مصطفیٰ العزاوی', fr: 'Mustafa al-Azzawi', cat: 'other', noSync: true },
  { id: 72, en: 'Sami al-Khayat', ar: 'سامي الخياط', ur: 'سامی الخیاط', fr: 'Sami al-Khayat', cat: 'other', noSync: true },
  { id: 61, en: 'Sadaqat Ali', ar: 'صداقت علي', ur: 'صداقت علی', fr: 'Sadaqat Ali', cat: 'other', noSync: true },
  { id: 68, en: 'Abdulrazaq al-Dulaimi', ar: 'عبد الرزاق الدليمي', ur: 'عبدالرزاق الدلیمی', fr: 'Abdulrazaq al-Dulaimi', cat: 'other', noSync: true },
  { id: 90, en: 'Muhammad Patel', ar: 'محمد باتل', ur: 'محمد پٹیل', fr: 'Mohammed Patel', cat: 'other', noSync: true },
  { id: 93, en: 'Imad Zuhair Hafez', ar: 'عماد زهير حافظ', ur: 'عماد زہیر حافظ', fr: 'Imad Zuhair Hafez', cat: 'other', noSync: true },
  { id: 134, en: 'Fatih Seferagic', ar: 'فاتح سيفراجيتش', ur: 'فاتح سیفراجچ', fr: 'Fatih Seferagic', cat: 'other', noSync: true },
  { id: 155, en: 'Noreen Siddiq', ar: 'نورين محمد صديق', ur: 'نورین محمد صدیق', fr: 'Noreen Siddiq', cat: 'other', noSync: true },
  // Kids / repeat.
  { id: 168, en: 'Mohamed Siddiq al-Minshawi', ar: 'محمد صديق المنشاوي', ur: 'محمد صدیق المنشاوی', fr: 'Mohamed Siddiq al-Minchawi', style: 'repeat', cat: 'other' },
  // Alternate qira'at (recitation styles) — labelled so they don't read as dupes.
  { id: 54, en: 'AbdulBaset AbdulSamad', ar: 'عبد الباسط عبد الصمد', ur: 'عبدالباسط عبدالصمد', fr: 'AbdelBasset AbdelSamad', style: 'warsh', cat: 'other', noSync: true },
  { id: 78, en: 'Mahmoud Khalil Al-Husary', ar: 'محمود خليل الحصري', ur: 'محمود خلیل الحصری', fr: 'Mahmoud Khalil al-Houssary', style: 'doori', cat: 'other', noSync: true },
  { id: 114, en: 'Ali al-Hudhaify', ar: 'علي الحذيفي', ur: 'علی الحذیفی', fr: 'Ali al-Houdhaify', style: 'qaloon', cat: 'other', noSync: true },
  { id: 109, en: 'Abdurrashid Sufi', ar: 'عبد الرشيد صوفي', ur: 'عبدالرشید صوفی', fr: 'Abdurrashid Sufi', cat: 'other', noSync: true },
  { id: 60, en: 'Abdurrashid Sufi', ar: 'عبد الرشيد صوفي', ur: 'عبدالرشید صوفی', fr: 'Abdurrashid Sufi', style: 'soosi', cat: 'other', noSync: true },
  { id: 112, en: 'Abdurrashid Sufi', ar: 'عبد الرشيد صوفي', ur: 'عبدالرشید صوفی', fr: 'Abdurrashid Sufi', style: 'shuba', cat: 'other', noSync: true },
  // "With English/Urdu" combined-recitation sets.
  { id: 36, en: 'Sudais & Shuraim', ar: 'السديس والشريم', ur: 'السدیس اور الشریم', fr: 'Soudais et Chouraym', style: 'withEng', cat: 'other', noSync: true },
  { id: 67, en: 'Sudais & Shuraim', ar: 'السديس والشريم', ur: 'السدیس اور الشریم', fr: 'Soudais et Chouraym', style: 'withUrdu', cat: 'other', noSync: true },
  { id: 44, en: 'Aziz Alili', ar: 'عزيز عليلي', ur: 'عزیز علیلی', fr: 'Aziz Alili', style: 'withEng', cat: 'other', noSync: true },

  // ---- Taraweeh Archives (year-stamped; sorted newest-first by the renderer) ----
  // Makkah
  { id: 154, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1442, noSync: true },
  { id: 153, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1441, noSync: true },
  { id: 152, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1440, noSync: true },
  { id: 151, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1439, noSync: true },
  { id: 150, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1438, noSync: true },
  { id: 133, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1437, noSync: true },
  { id: 132, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1436, noSync: true },
  { id: 131, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1435, noSync: true },
  { id: 120, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1434, noSync: true },
  { id: 98, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1433, noSync: true },
  { id: 94, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1432, noSync: true },
  { id: 83, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1431, noSync: true },
  { id: 82, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1430, noSync: true },
  { id: 77, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1429, noSync: true },
  { id: 59, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1428, noSync: true },
  { id: 34, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1427, noSync: true },
  { id: 29, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1426, noSync: true },
  { id: 45, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1425, noSync: true },
  { id: 63, en: 'Makkah Taraweeh', ar: 'تراويح مكة', ur: 'تراویح مکہ', fr: 'Tarawih La Mecque', cat: 'taraweeh', year: 1424, noSync: true },
  // Madinah
  { id: 149, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1442, noSync: true },
  { id: 148, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1441, noSync: true },
  { id: 147, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1440, noSync: true },
  { id: 146, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1439, noSync: true },
  { id: 145, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1437, noSync: true },
  { id: 144, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1436, noSync: true },
  { id: 123, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1435, noSync: true },
  { id: 143, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1434, noSync: true },
  { id: 102, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1433, noSync: true },
  { id: 101, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1432, noSync: true },
  { id: 84, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1431, noSync: true },
  { id: 100, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1430, noSync: true },
  { id: 99, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1429, noSync: true },
  { id: 73, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1428, noSync: true },
  { id: 33, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1427, noSync: true },
  { id: 30, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1426, noSync: true },
  { id: 46, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1423, noSync: true },
  { id: 25, en: 'Madinah Taraweeh', ar: 'تراويح المدينة', ur: 'تراویح مدینہ', fr: 'Tarawih Médine', cat: 'taraweeh', year: 1419, noSync: true }
];
// Section definitions in display order. `key` matches reciter.cat; `t` is the
// I18N key for the localized heading (see i18n.js -> catHaramain etc.).
const CATS = [
  { key: 'haramain', t: 'catHaramain' },
  { key: 'egypt', t: 'catEgypt' },
  { key: 'gulf', t: 'catGulf' },
  { key: 'other', t: 'catOther' },
  { key: 'taraweeh', t: 'catTaraweeh' }
];

// Verse sync (per-ayah highlighting) only works for reciters whose Quran.com
// audio_url is the calibrated "qdc" master recording — the timestamps are timed
// to THAT file. Every other reciter's audio_url is an older quranicaudio.com
// recording of a different length, so the timestamps drift and the ayah
// highlight is wrong. offscreen.js enforces the same /qdc/ rule at playback;
// this set is the popup's matching source of truth for the "No verse sync" badge.
// (Keep in step with offscreen.js. id 8 is excluded: it plays via URL_OVERRIDES,
// a non-qdc file, so it has no usable sync despite a qdc API url.)
const SYNCED_IDS = new Set([1, 2, 3, 4, 5, 6, 7, 9, 10, 12, 161, 168, 170, 172, 174]);
// Derive each reciter's noSync flag from SYNCED_IDS so the badge can never
// disagree with actual playback behavior (replaces the old hand-set flags).
RECITERS.forEach((r) => { r.noSync = !SYNCED_IDS.has(r.id); });
const STYLES = {
  murattal: { English: 'Murattal', Arabic: 'مرتل', Urdu: 'مرتّل', French: 'Mourattal' },
  mujawwad: { English: 'Mujawwad', Arabic: 'مجوّد', Urdu: 'مجوّد', French: 'Moujawwad' },
  muallim: { English: 'Muallim', Arabic: 'معلّم', Urdu: 'معلّم', French: 'Mouallim' },
  repeat: { English: 'Repeat (Kids)', Arabic: 'مكرر (للأطفال)', Urdu: 'تکرار (بچوں کے لیے)', French: 'Répété (Enfants)' },
  taraweeh: { English: 'Taraweeh', Arabic: 'تراويح', Urdu: 'تراویح', French: 'Tarawih' },
  warsh: { English: 'Warsh', Arabic: 'ورش', Urdu: 'ورش', French: 'Warch' },
  doori: { English: 'Ad-Doori', Arabic: 'الدوري', Urdu: 'الدوری', French: 'Ad-Douri' },
  soosi: { English: 'As-Soosi', Arabic: 'السوسي', Urdu: 'السوسی', French: 'As-Soussi' },
  qaloon: { English: 'Qaloon', Arabic: 'قالون', Urdu: 'قالون', French: 'Qaloun' },
  shuba: { English: "Shu'ba", Arabic: 'شعبة', Urdu: 'شعبہ', French: 'Chouba' },
  khalaf: { English: 'Khalaf', Arabic: 'خلف', Urdu: 'خلف', French: 'Khalaf' },
  withEng: { English: 'with English', Arabic: 'مع الإنجليزية', Urdu: 'انگریزی کے ساتھ', French: 'avec anglais' },
  withUrdu: { English: 'with Urdu', Arabic: 'مع الأردية', Urdu: 'اردو کے ساتھ', French: 'avec ourdou' }
};
const reciterById = (id) => RECITERS.find((r) => r.id === id) || RECITERS[0];
const reciterIndex = (id) => Math.max(0, RECITERS.findIndex((r) => r.id === id));

// Top-level section heading (homeScreen also has a local one capturing its own
// theme; this one reads the theme itself so it works from any scope).
function catHeading(txt, mt) {
  const c = T();
  // Mushaf-style heading: the label is followed by a small accent diamond and a
  // hairline fading toward the far edge — the divider vocabulary of printed
  // mushaf section rules. Flex handles RTL ordering; the gradient's physical
  // direction is flipped manually since CSS gradients ignore direction:rtl.
  const row = el('div', `display:flex;align-items:center;gap:8px;margin:${mt};`);
  row.appendChild(el('div', `font-size:11.5px;font-weight:800;color:${c.label};text-transform:uppercase;letter-spacing:1px;flex:none;`, { text: txt }));
  row.appendChild(el('div', `width:4px;height:4px;flex:none;transform:rotate(45deg);background:${c.accentText};opacity:0.55;`));
  row.appendChild(el('div', `flex:1;height:1px;background:linear-gradient(to ${L().rtl ? 'left' : 'right'}, ${c.line2} 0%, transparent 100%);`));
  return row;
}
// Render the reciter list into `list`, grouped under category headings (CATS
// order). `filterFn` (optional) keeps only matching reciters; when filtering
// (search active) a category with no matches is skipped entirely. Each reciter
// row keeps its global RECITERS index so avatar colours stay stable per reciter.
// `big` sizes the rows (browse uses big; home uses compact).
// onRow (optional): called with (rowNode, reciter) after each row is built — used
// by the browse screen to also record the pick in recent history.
// onTap (optional): passed to reciterRowNode to override the tap (reciter picker
// plays directly instead of opening the surah picker).
function fillReciterSections(list, filterFn, big, onRow, onTap, addEntryFor, unavailFor) {
  CATS.forEach((cat) => {
    const rows = RECITERS
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.cat === cat.key && (!filterFn || filterFn(r)));
    if (!rows.length) return;
    list.appendChild(catHeading(L()[cat.t], '14px 0 6px'));
    rows.forEach(({ r, i }) => { const node = reciterRowNode(r, i, big, onTap, addEntryFor ? addEntryFor(r) : null, unavailFor ? unavailFor(r) : false); if (onRow) onRow(node, r); list.appendChild(node); });
  });
}
// Localized display name for a reciter in the current app language.
function reciterLabel(r) {
  const key = ({ Arabic: 'ar', Urdu: 'ur', French: 'fr' })[state.appLang] || 'en';
  let name = r[key] || r.en;
  if (r.style) name += ' (' + (STYLES[r.style][state.appLang] || STYLES[r.style].English) + ')';
  // Year-stamped entries (taraweeh archives) show the Hijri year so the same
  // location across different years is distinguishable, e.g. "Makkah Taraweeh 1442".
  if (r.year) name += ' ' + (state.appLang === 'Arabic' || state.appLang === 'Urdu' ? toArabicDigits(r.year) : r.year);
  return name;
}
// Western digits -> Arabic-Indic, for year labels in Arabic/Urdu UIs.
function toArabicDigits(n) { return String(n).replace(/[0-9]/g, (d) => '٠١٢٣٤٥٦٧٨٩'[+d]); }
// Initials are always derived from the Latin (en) name so avatars stay legible.
function reciterInitialsFor(r) { return initials(r.en); }

// Record a pick made from the browse/search screen into the right "recent" list:
// move it to the front, dedupe, cap at RECENT_CAP, then persist. Called only from
// the browse rows so home/favorites/etc. don't pollute the search history.
const RECENT_CAP = 8;
function pushRecent(kind, value) {
  const key = kind === 'reciter' ? 'recentReciters' : 'recentSurahs';
  const v = kind === 'reciter' ? value : String(value);
  const next = [v, ...(state[key] || []).filter((x) => x !== v)].slice(0, RECENT_CAP);
  state[key] = next;
  savePersisted();
}

// Verse-translation language -> quran.com translation resource id (Arabic = none).
const VERSE_LANGS = [
  { name: 'Arabic', rtl: true, tid: null, code: 'ar' },
  { name: 'English', rtl: false, tid: 20, code: 'en' },
  { name: 'Urdu', rtl: true, tid: 234, code: 'ur' },
  { name: 'French', rtl: false, tid: 31, code: 'fr' },
  // Translation-only languages (the UI itself stays in the four app languages).
  // Quran.com translation ids, each checked against the verses endpoint.
  { name: 'Indonesian', rtl: false, tid: 33, code: 'id' },    // Ministry of Religious Affairs
  { name: 'Turkish', rtl: false, tid: 77, code: 'tr' },       // Diyanet
  { name: 'Bengali', rtl: false, tid: 161, code: 'bn' },      // Taisirul Quran
  { name: 'Malay', rtl: false, tid: 39, code: 'ms' },         // Abdullah Muhammad Basmeih
  { name: 'Spanish', rtl: false, tid: 83, code: 'es' },       // Isa Garcia
  { name: 'German', rtl: false, tid: 27, code: 'de' },        // Bubenheim & Elyas
  { name: 'Russian', rtl: false, tid: 45, code: 'ru' }        // Elmir Kuliev
];
// BCP-47 code per app language, for <html lang> (screen-reader voice selection).
const APP_LANG_CODES = { English: 'en', Arabic: 'ar', Urdu: 'ur', French: 'fr' };
const verseLangByName = (n) => VERSE_LANGS.find((l) => l.name === n) || VERSE_LANGS[0];

const sleepDefs = [['Off', 0, 'Off'], ['10 minutes', 10, 'm10'], ['20 minutes', 20, 'm20'], ['30 minutes', 30, 'm30'], ['45 minutes', 45, 'm45'], ['1 hour', 60, 'm60'], ['1.5 hours', 90, 'm90'], ['End of surah', -1, 'endSurah']];
const waveHeights = [12, 20, 30, 18, 26, 14, 24, 30, 16, 22, 28, 12, 18, 26, 30, 20, 14, 24, 16, 28, 22, 12, 26, 18, 30, 14, 20, 24, 16, 28, 12, 22];

// Full 114-surah list bundled so surah names work OFFLINE / before the
// chapters fetch completes (otherwise Quick-Surah chips, the picker, and
// favourite labels fall back to bare numbers). loadChapters() still refreshes
// this at boot to pick up localized names, but the bundled copy is the safety net.
let chapters = [
  { num: '1', name: 'Al-Fatihah', arabic: 'الفاتحة', ayahs: 7 },
  { num: '2', name: 'Al-Baqarah', arabic: 'البقرة', ayahs: 286 },
  { num: '3', name: 'Ali \'Imran', arabic: 'آل عمران', ayahs: 200 },
  { num: '4', name: 'An-Nisa', arabic: 'النساء', ayahs: 176 },
  { num: '5', name: 'Al-Ma\'idah', arabic: 'المائدة', ayahs: 120 },
  { num: '6', name: 'Al-An\'am', arabic: 'الأنعام', ayahs: 165 },
  { num: '7', name: 'Al-A\'raf', arabic: 'الأعراف', ayahs: 206 },
  { num: '8', name: 'Al-Anfal', arabic: 'الأنفال', ayahs: 75 },
  { num: '9', name: 'At-Tawbah', arabic: 'التوبة', ayahs: 129 },
  { num: '10', name: 'Yunus', arabic: 'يونس', ayahs: 109 },
  { num: '11', name: 'Hud', arabic: 'هود', ayahs: 123 },
  { num: '12', name: 'Yusuf', arabic: 'يوسف', ayahs: 111 },
  { num: '13', name: 'Ar-Ra\'d', arabic: 'الرعد', ayahs: 43 },
  { num: '14', name: 'Ibrahim', arabic: 'ابراهيم', ayahs: 52 },
  { num: '15', name: 'Al-Hijr', arabic: 'الحجر', ayahs: 99 },
  { num: '16', name: 'An-Nahl', arabic: 'النحل', ayahs: 128 },
  { num: '17', name: 'Al-Isra', arabic: 'الإسراء', ayahs: 111 },
  { num: '18', name: 'Al-Kahf', arabic: 'الكهف', ayahs: 110 },
  { num: '19', name: 'Maryam', arabic: 'مريم', ayahs: 98 },
  { num: '20', name: 'Taha', arabic: 'طه', ayahs: 135 },
  { num: '21', name: 'Al-Anbya', arabic: 'الأنبياء', ayahs: 112 },
  { num: '22', name: 'Al-Hajj', arabic: 'الحج', ayahs: 78 },
  { num: '23', name: 'Al-Mu\'minun', arabic: 'المؤمنون', ayahs: 118 },
  { num: '24', name: 'An-Nur', arabic: 'النور', ayahs: 64 },
  { num: '25', name: 'Al-Furqan', arabic: 'الفرقان', ayahs: 77 },
  { num: '26', name: 'Ash-Shu\'ara', arabic: 'الشعراء', ayahs: 227 },
  { num: '27', name: 'An-Naml', arabic: 'النمل', ayahs: 93 },
  { num: '28', name: 'Al-Qasas', arabic: 'القصص', ayahs: 88 },
  { num: '29', name: 'Al-\'Ankabut', arabic: 'العنكبوت', ayahs: 69 },
  { num: '30', name: 'Ar-Rum', arabic: 'الروم', ayahs: 60 },
  { num: '31', name: 'Luqman', arabic: 'لقمان', ayahs: 34 },
  { num: '32', name: 'As-Sajdah', arabic: 'السجدة', ayahs: 30 },
  { num: '33', name: 'Al-Ahzab', arabic: 'الأحزاب', ayahs: 73 },
  { num: '34', name: 'Saba', arabic: 'سبإ', ayahs: 54 },
  { num: '35', name: 'Fatir', arabic: 'فاطر', ayahs: 45 },
  { num: '36', name: 'Ya-Sin', arabic: 'يس', ayahs: 83 },
  { num: '37', name: 'As-Saffat', arabic: 'الصافات', ayahs: 182 },
  { num: '38', name: 'Sad', arabic: 'ص', ayahs: 88 },
  { num: '39', name: 'Az-Zumar', arabic: 'الزمر', ayahs: 75 },
  { num: '40', name: 'Ghafir', arabic: 'غافر', ayahs: 85 },
  { num: '41', name: 'Fussilat', arabic: 'فصلت', ayahs: 54 },
  { num: '42', name: 'Ash-Shuraa', arabic: 'الشورى', ayahs: 53 },
  { num: '43', name: 'Az-Zukhruf', arabic: 'الزخرف', ayahs: 89 },
  { num: '44', name: 'Ad-Dukhan', arabic: 'الدخان', ayahs: 59 },
  { num: '45', name: 'Al-Jathiyah', arabic: 'الجاثية', ayahs: 37 },
  { num: '46', name: 'Al-Ahqaf', arabic: 'الأحقاف', ayahs: 35 },
  { num: '47', name: 'Muhammad', arabic: 'محمد', ayahs: 38 },
  { num: '48', name: 'Al-Fath', arabic: 'الفتح', ayahs: 29 },
  { num: '49', name: 'Al-Hujurat', arabic: 'الحجرات', ayahs: 18 },
  { num: '50', name: 'Qaf', arabic: 'ق', ayahs: 45 },
  { num: '51', name: 'Adh-Dhariyat', arabic: 'الذاريات', ayahs: 60 },
  { num: '52', name: 'At-Tur', arabic: 'الطور', ayahs: 49 },
  { num: '53', name: 'An-Najm', arabic: 'النجم', ayahs: 62 },
  { num: '54', name: 'Al-Qamar', arabic: 'القمر', ayahs: 55 },
  { num: '55', name: 'Ar-Rahman', arabic: 'الرحمن', ayahs: 78 },
  { num: '56', name: 'Al-Waqi\'ah', arabic: 'الواقعة', ayahs: 96 },
  { num: '57', name: 'Al-Hadid', arabic: 'الحديد', ayahs: 29 },
  { num: '58', name: 'Al-Mujadila', arabic: 'المجادلة', ayahs: 22 },
  { num: '59', name: 'Al-Hashr', arabic: 'الحشر', ayahs: 24 },
  { num: '60', name: 'Al-Mumtahanah', arabic: 'الممتحنة', ayahs: 13 },
  { num: '61', name: 'As-Saf', arabic: 'الصف', ayahs: 14 },
  { num: '62', name: 'Al-Jumu\'ah', arabic: 'الجمعة', ayahs: 11 },
  { num: '63', name: 'Al-Munafiqun', arabic: 'المنافقون', ayahs: 11 },
  { num: '64', name: 'At-Taghabun', arabic: 'التغابن', ayahs: 18 },
  { num: '65', name: 'At-Talaq', arabic: 'الطلاق', ayahs: 12 },
  { num: '66', name: 'At-Tahrim', arabic: 'التحريم', ayahs: 12 },
  { num: '67', name: 'Al-Mulk', arabic: 'الملك', ayahs: 30 },
  { num: '68', name: 'Al-Qalam', arabic: 'القلم', ayahs: 52 },
  { num: '69', name: 'Al-Haqqah', arabic: 'الحاقة', ayahs: 52 },
  { num: '70', name: 'Al-Ma\'arij', arabic: 'المعارج', ayahs: 44 },
  { num: '71', name: 'Nuh', arabic: 'نوح', ayahs: 28 },
  { num: '72', name: 'Al-Jinn', arabic: 'الجن', ayahs: 28 },
  { num: '73', name: 'Al-Muzzammil', arabic: 'المزمل', ayahs: 20 },
  { num: '74', name: 'Al-Muddaththir', arabic: 'المدثر', ayahs: 56 },
  { num: '75', name: 'Al-Qiyamah', arabic: 'القيامة', ayahs: 40 },
  { num: '76', name: 'Al-Insan', arabic: 'الانسان', ayahs: 31 },
  { num: '77', name: 'Al-Mursalat', arabic: 'المرسلات', ayahs: 50 },
  { num: '78', name: 'An-Naba', arabic: 'النبإ', ayahs: 40 },
  { num: '79', name: 'An-Nazi\'at', arabic: 'النازعات', ayahs: 46 },
  { num: '80', name: '\'Abasa', arabic: 'عبس', ayahs: 42 },
  { num: '81', name: 'At-Takwir', arabic: 'التكوير', ayahs: 29 },
  { num: '82', name: 'Al-Infitar', arabic: 'الإنفطار', ayahs: 19 },
  { num: '83', name: 'Al-Mutaffifin', arabic: 'المطففين', ayahs: 36 },
  { num: '84', name: 'Al-Inshiqaq', arabic: 'الإنشقاق', ayahs: 25 },
  { num: '85', name: 'Al-Buruj', arabic: 'البروج', ayahs: 22 },
  { num: '86', name: 'At-Tariq', arabic: 'الطارق', ayahs: 17 },
  { num: '87', name: 'Al-A\'la', arabic: 'الأعلى', ayahs: 19 },
  { num: '88', name: 'Al-Ghashiyah', arabic: 'الغاشية', ayahs: 26 },
  { num: '89', name: 'Al-Fajr', arabic: 'الفجر', ayahs: 30 },
  { num: '90', name: 'Al-Balad', arabic: 'البلد', ayahs: 20 },
  { num: '91', name: 'Ash-Shams', arabic: 'الشمس', ayahs: 15 },
  { num: '92', name: 'Al-Layl', arabic: 'الليل', ayahs: 21 },
  { num: '93', name: 'Ad-Duhaa', arabic: 'الضحى', ayahs: 11 },
  { num: '94', name: 'Ash-Sharh', arabic: 'الشرح', ayahs: 8 },
  { num: '95', name: 'At-Tin', arabic: 'التين', ayahs: 8 },
  { num: '96', name: 'Al-\'Alaq', arabic: 'العلق', ayahs: 19 },
  { num: '97', name: 'Al-Qadr', arabic: 'القدر', ayahs: 5 },
  { num: '98', name: 'Al-Bayyinah', arabic: 'البينة', ayahs: 8 },
  { num: '99', name: 'Az-Zalzalah', arabic: 'الزلزلة', ayahs: 8 },
  { num: '100', name: 'Al-\'Adiyat', arabic: 'العاديات', ayahs: 11 },
  { num: '101', name: 'Al-Qari\'ah', arabic: 'القارعة', ayahs: 11 },
  { num: '102', name: 'At-Takathur', arabic: 'التكاثر', ayahs: 8 },
  { num: '103', name: 'Al-\'Asr', arabic: 'العصر', ayahs: 3 },
  { num: '104', name: 'Al-Humazah', arabic: 'الهمزة', ayahs: 9 },
  { num: '105', name: 'Al-Fil', arabic: 'الفيل', ayahs: 5 },
  { num: '106', name: 'Quraysh', arabic: 'قريش', ayahs: 4 },
  { num: '107', name: 'Al-Ma\'un', arabic: 'الماعون', ayahs: 7 },
  { num: '108', name: 'Al-Kawthar', arabic: 'الكوثر', ayahs: 3 },
  { num: '109', name: 'Al-Kafirun', arabic: 'الكافرون', ayahs: 6 },
  { num: '110', name: 'An-Nasr', arabic: 'النصر', ayahs: 3 },
  { num: '111', name: 'Al-Masad', arabic: 'المسد', ayahs: 5 },
  { num: '112', name: 'Al-Ikhlas', arabic: 'الإخلاص', ayahs: 4 },
  { num: '113', name: 'Al-Falaq', arabic: 'الفلق', ayahs: 5 },
  { num: '114', name: 'An-Nas', arabic: 'الناس', ayahs: 6 }
];
const chapterByNum = (num) => chapters.find((c) => c.num === String(num));

/* ----------------------------------------------------------------------------
 * Persistence
 * -------------------------------------------------------------------------- */
const PERSIST_KEYS = ['theme', 'accent', 'autoplay', 'showTranslation', 'verseLang', 'appLang', 'repeat', 'shuffle', 'playOrder', 'sleepMin', 'reciterId', 'surahNum', 'favorites', 'playlists', 'hasPlayed', 'lastRadio', 'recentReciters', 'recentSurahs', 'streakCelebrated', 'kahfDismissedOn', 'rateDone', 'rateSnoozedUntil', 'rateDismissCount', 'stationId', 'lastSyncApplied', 'stationsSeen'];
const STORE_KEY = 'quranExtState';
const hasChromeStore = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
function loadPersisted() {
  return new Promise((resolve) => {
    if (hasChromeStore) chrome.storage.local.get(STORE_KEY, (res) => resolve((res && res[STORE_KEY]) || {}));
    else { try { resolve(JSON.parse(localStorage.getItem(STORE_KEY) || '{}')); } catch (_) { resolve({}); } }
  });
}
function savePersisted() {
  writeLocalState();
  scheduleSyncMirror();
}
function writeLocalState() {
  const slice = {}; PERSIST_KEYS.forEach((k) => { slice[k] = state[k]; });
  if (hasChromeStore) chrome.storage.local.set({ [STORE_KEY]: slice });
  else { try { localStorage.setItem(STORE_KEY, JSON.stringify(slice)); } catch (_) {} }
}

/* ----------------------------------------------------------------------------
 * Cross-device sync — a chrome.storage.sync mirror of the roamable state
 * (appearance, languages, playback preferences, the chosen radio station,
 * favorites and playlists), so another computer signed into the same Chrome
 * profile picks them up. chrome.storage.local stays the source of truth.
 *   - Writes: after every save, only when the roamable content changed, at most
 *     about once a second (leading + trailing), and never before boot has read
 *     the mirror (an early save would clobber newer data from another machine).
 *   - Newest wins: on boot, a mirror newer than the last one this machine
 *     applied replaces the lists, so additions AND removals roam…
 *   - …except the first time a machine meets a mirror while it already has its
 *     own lists (two computers that both had playlists before sync existed):
 *     then the two are merged, nothing is lost, and the merge is written back.
 *   - Uploads can't roam (their audio lives in this computer's IndexedDB): their
 *     entries stay out of the mirror and are kept locally when applying one.
 *   - A sync item holds 8 KB at most, so entries are packed as "reciter:surah"
 *     and the payload is split across numbered keys, each stamped with the write
 *     time so a half-propagated set is ignored rather than misread.
 * Any sync error (quota, sync off) just leaves the feature local-only.
 * -------------------------------------------------------------------------- */
const SYNC_META = 'qsync_meta', SYNC_PART = 'qsync_';
const SYNC_PREFS = ['theme', 'accent', 'appLang', 'verseLang', 'showTranslation', 'autoplay', 'repeat', 'shuffle', 'stationId'];
// Characters per part: even all-Arabic names (3 bytes each in UTF-8) plus JSON
// escaping stay under the 8,192-byte item limit.
const SYNC_PART_CHARS = 2000;
const SYNC_MIN_GAP_MS = 1000;
const hasChromeSync = typeof chrome !== 'undefined' && !!(chrome.storage && chrome.storage.sync);
let syncReady = false;       // set once boot has read (and maybe applied) the mirror
let syncTimer = null, syncWroteAt = 0;
let lastSyncBody = '';       // JSON of the last mirrored content — skip no-op writes
function packEntry(e) { return e && e.kind !== 'local' && e.reciterId != null && e.surahNum != null ? e.reciterId + ':' + e.surahNum : null; }
function unpackEntry(s) { const m = /^(\d+):(\d+)$/.exec(String(s)); return m ? { kind: 'builtin', reciterId: Number(m[1]), surahNum: m[2] } : null; }
function syncBody() {
  const prefs = {}; SYNC_PREFS.forEach((k) => { prefs[k] = state[k]; });
  return {
    prefs,
    fav: (state.favorites || []).map(packEntry).filter(Boolean),
    pls: (state.playlists || []).map((p) => ({ id: p.id, n: p.name, e: (p.items || []).map(packEntry).filter(Boolean) }))
  };
}
function scheduleSyncMirror() {
  if (!hasChromeSync || !syncReady || syncTimer) return;
  const wait = Math.max(0, SYNC_MIN_GAP_MS - (Date.now() - syncWroteAt));
  if (!wait) { writeSyncMirror(); return; }
  syncTimer = setTimeout(() => { syncTimer = null; writeSyncMirror(); }, wait);
}
function writeSyncMirror() {
  const json = JSON.stringify(syncBody());
  if (json === lastSyncBody) return;
  lastSyncBody = json;
  syncWroteAt = Date.now();
  const t = syncWroteAt;
  const items = {};
  let n = 0;
  for (let i = 0; i < json.length; i += SYNC_PART_CHARS) items[SYNC_PART + (n++)] = { t, d: json.slice(i, i + SYNC_PART_CHARS) };
  items[SYNC_META] = { syncedAt: t, n };
  state.lastSyncApplied = t;   // our own write is, by definition, applied here
  writeLocalState();
  try {
    chrome.storage.sync.set(items, () => {
      if (chrome.runtime && chrome.runtime.lastError) { lastSyncBody = ''; return; }   // try again on the next save
      // Drop parts left over from an earlier, longer payload.
      chrome.storage.sync.get(null, (all) => {
        void (chrome.runtime && chrome.runtime.lastError);
        const stale = Object.keys(all || {}).filter((k) => k.indexOf(SYNC_PART) === 0 && k !== SYNC_META && Number(k.slice(SYNC_PART.length)) >= n);
        if (stale.length) chrome.storage.sync.remove(stale, () => { void (chrome.runtime && chrome.runtime.lastError); });
      });
    });
  } catch (_) { lastSyncBody = ''; }
}
// The current mirror ({syncedAt, json, body}) or null if there is none / it is
// incomplete (parts from different writes) / unreadable.
function readSyncMirror() {
  return new Promise((resolve) => {
    if (!hasChromeSync) return resolve(null);
    try {
      chrome.storage.sync.get(null, (all) => {
        void (chrome.runtime && chrome.runtime.lastError);
        const meta = all && all[SYNC_META];
        if (!meta || !(meta.n > 0)) return resolve(null);
        let json = '';
        for (let i = 0; i < meta.n; i++) {
          const part = all[SYNC_PART + i];
          if (!part || part.t !== meta.syncedAt || typeof part.d !== 'string') return resolve(null);
          json += part.d;
        }
        try { resolve({ syncedAt: meta.syncedAt, json, body: JSON.parse(json) }); } catch (_) { resolve(null); }
      });
    } catch (_) { resolve(null); }
  });
}
// Apply a mirror from another machine. Returns true when local state changed.
function applySyncMirror(m) {
  if (!m || !m.body || typeof m.body !== 'object') return false;
  const firstContact = !state.lastSyncApplied;
  if (!firstContact && !(m.syncedAt > state.lastSyncApplied)) return false;
  const b = m.body;
  const remoteFavs = (Array.isArray(b.fav) ? b.fav : []).map(unpackEntry).filter(Boolean);
  const remotePls = (Array.isArray(b.pls) ? b.pls : []).filter((p) => p && p.id).map((p) => ({ id: String(p.id), name: String(p.n || ''), items: (Array.isArray(p.e) ? p.e : []).map(unpackEntry).filter(Boolean) }));
  const localFavs = state.favorites || [], localPls = state.playlists || [];
  const hadLists = localFavs.length > 0 || localPls.length > 0;
  if (firstContact && hadLists) {
    // Merge: the remote order first, then whatever only this machine had.
    const favs = remoteFavs.slice();
    localFavs.forEach((f) => { if (!favs.some((x) => sameEntry(x, f))) favs.push(f); });
    state.favorites = favs;
    const byId = {};
    localPls.forEach((p) => { byId[p.id] = p; });
    const merged = remotePls.map((p) => {
      const mine = byId[p.id]; delete byId[p.id];
      if (!mine) return p;
      const items = p.items.slice();
      (mine.items || []).forEach((e) => { if (!items.some((x) => sameEntry(x, e))) items.push(e); });
      return { id: p.id, name: p.name || mine.name, items };
    });
    Object.keys(byId).forEach((id) => merged.push(byId[id]));
    state.playlists = merged;
    // This machine's preferences stay; the merged lists get written back.
  } else {
    if (b.prefs && typeof b.prefs === 'object') SYNC_PREFS.forEach((k) => { if (b.prefs[k] !== undefined) state[k] = b.prefs[k]; });
    // Synced lists are authoritative; this machine's upload entries ride along.
    state.favorites = remoteFavs.concat(localFavs.filter((f) => f && f.kind === 'local'));
    const oldById = {};
    localPls.forEach((p) => { oldById[p.id] = p; });
    const next = remotePls.map((p) => {
      const old = oldById[p.id]; delete oldById[p.id];
      return { id: p.id, name: p.name, items: p.items.concat(old ? (old.items || []).filter((e) => e && e.kind === 'local') : []) };
    });
    // A playlist missing from a newer mirror was deleted elsewhere — drop it,
    // unless it holds uploads only this machine has (they'd be orphaned).
    Object.keys(oldById).forEach((id) => { const p = oldById[id]; if ((p.items || []).some((e) => e && e.kind === 'local')) next.push(p); });
    state.playlists = next;
    lastSyncBody = JSON.stringify(syncBody());   // in step with the mirror — no echo write
  }
  state.lastSyncApplied = m.syncedAt;
  return true;
}
// Boot step: adopt a newer mirror, then allow writes. When nothing was applied
// but this machine's content differs from the mirror (a write lost when the
// popup closed, or no mirror yet), write it now.
async function bootSync() {
  if (!hasChromeSync) return;
  const m = await readSyncMirror();
  const applied = applySyncMirror(m);
  syncReady = true;
  if (applied) { savePersisted(); return; }
  const mine = JSON.stringify(syncBody());
  if (m && m.json === mine) lastSyncBody = mine;
  else scheduleSyncMirror();
}

/* ----------------------------------------------------------------------------
 * State
 * -------------------------------------------------------------------------- */
const state = {
  screen: 'home', prevScreen: 'home', tab: 'reciters', search: '',
  // Active reciter-category filter on the browse Reciters tab ('all' or a CATS key).
  // Transient (reset when entering browse); lets users narrow to Haramain/Egypt/etc.
  browseCat: 'all',
  playing: false, elapsed: 0, duration: 0, status: 'idle',
  // Why the last load failed ('missing' = the server has no such file, else a
  // network problem) — mirrored from snapshots so the error copy is accurate.
  errorKind: null,
  // True only while the user is actively dragging the player's seek bar, so live
  // snapshots don't fight the drag (see patchProgress). Transient, never persisted.
  scrubbing: false,
  isLive: false,  // true while the live radio stream is the active source
  // True when the last thing the user started was the live radio. Persisted so the
  // home "Last Played" card shows the radio (not a stale reciter) after a restart.
  lastRadio: false,
  reciterId: 7, surahNum: '1',
  // Tracks the reciterId seen on the previous snapshot, so applySnapshot can detect
  // a flip between a built-in reciter and a local upload (which need a full rebuild).
  prevReciterId: 7,
  repeat: 'off', shuffle: false, playOrder: null, sleepOpen: false, sleepMin: 0,
  // Playback volume 0..1 — the BACKGROUND owns and persists the canonical value
  // (so it applies while the popup is closed and to the global volume shortcuts);
  // we mirror it from snapshots. prevVolume = last non-zero value, for unmute.
  volume: 1, prevVolume: 1,
  // Whether the player's volume slider is expanded (survives navigation within a
  // session; resets closed on each popup open). volDragging guards snapshot echoes
  // from yanking the slider mid-drag (mirror of `scrubbing` for the seek bar).
  volOpen: false, volDragging: false,
  showTranslation: true, verseLang: 'Arabic', appLang: 'Arabic',
  // User-selectable accent color (key into ACCENTS). Recolors the whole UI.
  autoplay: true, theme: 'dark', accent: 'green',
  verses: [], versesSurah: null, curAyahKey: null,
  // Each favorite pins a built-in reciter+surah OR a local upload. See the
  // Favorites section for the two tagged shapes.
  favorites: [],
  // User-created playlists: [{ id, name, items: [<same tagged entry shape>] }].
  // Favorites is a separate special list (above) addressed via FAVORITES_ID.
  playlists: [],
  // Multi-select state for the "select several, add at once" flow. When active,
  // list rows show checkboxes instead of playing on tap. `selKeys` holds the
  // string key (see entryKey) of each selected entry; `selContext` records which
  // screen opened it so cancel/return behaves sensibly.
  selectMode: false, selKeys: [], selContext: null,
  // Which list the playlist-detail screen is showing (FAVORITES_ID or a pl id).
  openPlaylist: null,
  // User-uploaded recitations ("My Telawat"), metadata only — the audio blobs live
  // in IndexedDB. Rebuilt from there on every boot (NOT persisted in chrome.storage).
  uploads: [],
  // False until the user has actually started a recitation at least once. Lets the
  // home card read "Quick start" (a suggestion) rather than a fake "Last Played".
  hasPlayed: false,
  // Recently picked-from-search reciter ids / surah numbers (most-recent-first,
  // deduped, capped). Surfaced atop the browse screen so the user can re-pick a
  // recent choice without searching again. Persisted across sessions.
  recentReciters: [],
  recentSurahs: [],
  // Listening-streak data mirrored from the background's listening log (seconds
  // per local day; canonical copy lives in chrome.storage under the background's
  // LISTEN_KEY, so it survives restarts and updates). Transient here.
  listenDays: null,
  // Highest streak milestone already toasted (7/30/100/365) — persisted so the
  // same milestone is never announced twice.
  streakCelebrated: 0,
  // The reciter whose surah list the 'pickSurah' screen is showing (transient, not
  // persisted). Set when a reciter row is tapped; consumed when a surah is chosen.
  pickReciterId: null,
  pickSurahSearch: '',
  // The surah whose reciter list the 'pickReciter' screen is showing (mirror of the
  // above). Set when a surah row is tapped; consumed when a reciter is chosen.
  pickSurahNum: null,
  pickReciterSearch: '',
  // What the background will play after the current track ({title} or null) —
  // mirrored from snapshots for the player's "Up next" chip. Transient.
  upNext: null,
  // The list (FAVORITES_ID or a playlist id) the background is playing through,
  // mirrored from snapshots for the player's "Playing from playlist" header.
  listId: null,
  // The local day ('YYYY-MM-DD') on which the Friday Al-Kahf card was dismissed,
  // so a dismissal hides it for THAT Friday only and it returns the next week.
  kahfDismissedOn: '',
  // Rate-us card lifecycle (see rateCardEligible): done forever once rated;
  // each dismissal snoozes it 14 days, the fifth retires it for good.
  rateDone: false, rateSnoozedUntil: 0, rateDismissCount: 0,
  // The live radio station last chosen (catalog.js STATIONS id). Persisted, so
  // the radio card and the next radio start pick up the user's station.
  stationId: 'cairo',
  // True once the stations list has been opened — until then the home radio
  // entries carry a NEW badge so the new stations get noticed. Persisted.
  stationsSeen: false,
  // syncedAt of the newest chrome.storage.sync mirror this machine has applied
  // or written (see the Cross-device sync section). 0 = never synced here.
  lastSyncApplied: 0,
  // reqId of the play whose "Resumed at m:ss" toast was already shown, so the
  // ~4/s snapshots of that same track don't repeat it. Transient.
  resumeToastReq: 0,
  toast: '',
  // Optional undo callback rendered as an inline "Undo" action on the toast
  // (reversible removals). Transient — never persisted. toastAction overrides the
  // action's word ("Start over" on the resumed-at toast).
  toastUndo: null, toastAction: ''
};
let toastTimer = null;

/* ----------------------------------------------------------------------------
 * Background messaging (audio lives in the offscreen doc)
 * -------------------------------------------------------------------------- */
const hasRuntime = typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage;
function sendCmd(cmd, extra) { if (hasRuntime) chrome.runtime.sendMessage({ to: 'bg', cmd, ...(extra || {}) }).catch(() => {}); }
// Monotonic id we stamp on every command that CHANGES the playing source (play,
// radio, playlist, surah nav). The background echoes the active id back on each
// snapshot; we ignore any snapshot whose id is older than the last source change
// we initiated, so a late report from the previous source (the radio's frequent
// timeupdate, say) can't override the source we just switched to.
let lastReqId = 0;
function nextReqId() { return ++lastReqId; }
// Send a source-changing command tagged with a fresh request id.
function sendSourceCmd(cmd, extra) { const reqId = nextReqId(); sendCmd(cmd, { ...(extra || {}), reqId }); return reqId; }
function getSnapshot() { return new Promise((res) => { if (!hasRuntime) return res(null); chrome.runtime.sendMessage({ to: 'bg', cmd: 'getState' }, (r) => res(chrome.runtime.lastError ? null : r)); }); }

if (hasRuntime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    // Guard the whole snapshot path: a render error in any single patch must not
    // abort the rest, or audio controls silently stop reflecting playback.
    if (msg && msg.channel === 'playback') { try { applySnapshot(msg.snapshot); } catch (e) { console.error('applySnapshot failed:', e); } }
  });
}

function applySnapshot(s) {
  if (!s) return;
  // Volume is owned by the background — mirror it so a change made by the global
  // keyboard shortcuts while the popup is open moves the slider/icon live. Skipped
  // mid-drag: a throttled echo of an older value must not yank the knob back.
  // (Source-independent, so mirrored before the stale-source guard below.)
  if (typeof s.volume === 'number' && !state.volDragging && s.volume !== state.volume) {
    state.volume = s.volume;
    patchVolume();
  }
  if (typeof s.prevVolume === 'number' && s.prevVolume > 0) state.prevVolume = s.prevVolume;
  // The sleep timer is owned by the background, which clears it when it fires
  // (minutes) or stops at the end of the surah — mirror it so the pill never shows
  // a timer that no longer exists, and a later save can't resurrect it.
  if (typeof s.sleepMin === 'number' && s.sleepMin !== state.sleepMin) {
    state.sleepMin = s.sleepMin;
    savePersisted();
    patchSleepPill();
  }
  // Drop snapshots from a source we've already switched away from. The background
  // echoes the active source's request id; anything older than our last source
  // change is stale (e.g. a radio timeupdate arriving after we picked a reciter).
  if (typeof s.reqId === 'number' && s.reqId < lastReqId) return;
  // Keep our local id in step so a background-initiated change (auto-advance) that
  // mints a higher id isn't mistaken for stale on the next snapshot.
  if (typeof s.reqId === 'number' && s.reqId > lastReqId) lastReqId = s.reqId;
  // A cold-started worker that has never loaded a source reports 'idle' (e.g.
  // echoing a settings push at boot). It carries no playback truth — applying it
  // would overwrite the popup's persisted last-played reciter/surah with defaults.
  if (s.status === 'idle' && !s.playing) return;
  // A long track the background started at its remembered position: say so once
  // (per start), with a one-tap way back to 0:00.
  if (s.resumedAt > 0 && s.reqId === lastReqId && state.resumeToastReq !== s.reqId) {
    state.resumeToastReq = s.reqId;
    flashAction(L().resumedAt(fmt(s.resumedAt)), L().startOver, () => sendCmd('startOver'));
  }
  // Mirror what plays next (for the player's "Up next" chip) and patch in place
  // when it changes — including settings-only broadcasts (shuffle/repeat flips).
  const upNextChanged = ((s.upNext && s.upNext.title) || '') !== ((state.upNext && state.upNext.title) || '');
  state.upNext = s.upNext || null;
  const listChanged = (s.listId || null) !== (state.listId || null);
  state.listId = s.listId || null;
  const surahChanged = String(s.surahNum) !== state.surahNum;
  const reciterChanged = s.reciterId !== state.reciterId;
  const statusChanged = s.status !== state.status;
  state.reciterId = s.reciterId;
  state.surahNum = String(s.surahNum);
  state.status = s.status;
  state.errorKind = s.errorKind || null;
  // On a fresh track (surah/reciter change) the new duration is authoritative even
  // when it's 0 — otherwise a stale duration leaks in and the scrubber looks
  // seekable mid-load. Within the same track, keep the last known duration.
  state.duration = (surahChanged || reciterChanged) ? (s.duration || 0) : (s.duration || state.duration);
  state.elapsed = s.elapsed || 0;
  const playChanged = s.playing !== state.playing;
  state.playing = s.playing;
  const ayahChanged = s.curAyahKey !== state.curAyahKey;
  state.curAyahKey = s.curAyahKey;
  const liveChanged = !!s.isLive !== !!state.isLive;
  state.isLive = !!s.isLive;
  // Which station is on air (the station name is built into the player, the home
  // card and the mini bar, so a change rebuilds them like a live/local flip).
  const stationChanged = state.isLive && !!s.stationId && s.stationId !== state.stationId;
  if (stationChanged) { state.stationId = s.stationId; savePersisted(); }
  // lastRadio (drives the home "Last Played" card) must track the live source. If the
  // background switched off the radio to a reciter, clear it — otherwise the home card
  // keeps rendering as the radio while a reciter is actually playing.
  if (!state.isLive) state.lastRadio = false;
  // Switching to/from a local upload changes the whole player layout (upload glyph,
  // no surah nav, no ayah card) the same way live mode does — rebuild on that flip.
  const localChanged = isLocalId(s.reciterId) !== isLocalId(state.prevReciterId);
  state.prevReciterId = s.reciterId;

  // Live/local mode swaps out big parts of the player AND changes which "Last Played"
  // card the home screen shows (radio card vs reciter/upload card), and the shape of
  // the mini-player bar (all hold different refs) — so an in-place patch can't cross
  // the flip. Also a first-ever play (hasPlayed flips on) needs the mini bar to appear
  // on whatever list screen we're on. Rebuild rather than patch in those cases.
  const firstPlay = !state.hasPlayed && (s.playing || s.status === 'ready' || s.status === 'loading');
  if (firstPlay) state.hasPlayed = true;
  const miniFlip = miniPlayerVisible() && (liveChanged || localChanged || firstPlay || (!refs.miniBtn && state.hasPlayed));
  if (((liveChanged || localChanged || stationChanged) && (state.screen === 'player' || state.screen === 'home' || state.screen === 'radio')) || miniFlip || (stationChanged && miniPlayerVisible())) { buildScreen(); return; }

  // Verses only exist for built-in reciter+surah; uploads have no surah to fetch.
  if ((surahChanged || reciterChanged)) { if (!isLocalId(state.reciterId)) ensureVerses(); savePersisted(); }
  // A load error that happened while the popup was closed/elsewhere — surface it.
  // A missing file (catalogue gap, deleted upload) is not a connection problem.
  if (statusChanged && state.status === 'error') flash(state.errorKind === 'missing' ? L().notAvailable : L().offlineMsg);

  // In-place patches only — never rebuild the screen from a snapshot.
  if (state.screen === 'player') {
    patchProgress();
    if (playChanged || statusChanged) renderPlayButton();
    if (statusChanged || surahChanged || reciterChanged) renderSeekEnabled();
    if (ayahChanged || surahChanged || reciterChanged || statusChanged) patchAyahCard();
    if (reciterChanged || surahChanged) patchPlayerHeader();
    if (reciterChanged || surahChanged || listChanged) patchPlayerContext();
    if (upNextChanged) patchUpNext();
  } else if (state.screen === 'home') {
    patchHomeLastPlayed();
    // Keep today's bead filling while listening on home (throttled to ~20s inside).
    if (state.playing) refreshListenLog();
  } else {
    patchMiniPlayer();   // every non-home, non-player screen carries the mini bar
  }
}

/* ----------------------------------------------------------------------------
 * Helpers
 * -------------------------------------------------------------------------- */
function fmt(x) { x = Math.max(0, Math.floor(x)); const m = Math.floor(x / 60), s = x % 60; return m + ':' + String(s).padStart(2, '0'); }
function initials(n) { const p = String(n || '').replace(/\(.*\)/, '').trim().split(/\s+/).filter(Boolean); if (!p.length) return '?'; return (((p[0] || '')[0] || '') + ((p[p.length - 1] || '')[0] || '')).toUpperCase() || '?'; }
function reciterName() { return reciterLabel(reciterById(state.reciterId)); }
function reciterInitials() { return reciterInitialsFor(reciterById(state.reciterId)); }
function chapterName(ch) { return state.appLang === 'Arabic' ? (ch.arabic || ch.name) : ch.name; }
function surahName() { const c = chapterByNum(state.surahNum); return c ? chapterName(c) : ''; }
// Footnote markers (<sup foot_note=…>1</sup>, in ~30% of English/French verses)
// go with their digits — stripping only the tags left "Alif, Lām, Meem.1".
function stripHtml(s) { return String(s).replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/ {2,}/g, ' ').trim(); }
// 12 s cap: a hung request must end the chapters/verses loading states instead of
// leaving them spinning forever.
async function fetchJSON(u) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 12000) : null;
  try {
    const r = await fetch(u, ctl ? { signal: ctl.signal } : undefined);
    if (!r.ok) throw new Error('http ' + r.status);
    return await r.json();
  } finally { if (timer) clearTimeout(timer); }
}

// Search normalization: fold the variants users actually type so matching is
// forgiving in both scripts. Arabic: strip tashkeel/tatweel, unify alef variants
// (أإآٱ→ا), ta marbuta (ة→ه), alef maqsura/hamza carriers (ى/ئ→ي, ؤ→و), and map
// Arabic-Indic digits to Western. Latin: lowercase and drop hyphens/apostrophes
// so "fatiha" finds "Al-Fatihah". Applied to BOTH the query and the candidates.
function normSearch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[ً-ْٰـ]/g, '')            // diacritics, dagger alef, tatweel
    .replace(/[أإآٱ]/g, 'ا').replace(/[ىئ]/g, 'ي').replace(/ؤ/g, 'و').replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[-'’ʻ`]/g, '');
}
// Shared normalized matchers for every search box (browse + both pickers).
// `q` must already be normSearch()'d by the caller.
function reciterMatches(r, q) { return !q || normSearch(reciterLabel(r)).includes(q) || normSearch(r.en).includes(q); }
function surahMatches(s, q) { return !q || normSearch(s.name).includes(q) || (s.arabic && normSearch(s.arabic).includes(q)) || s.num === q; }

// Catalogue gaps (catalog.js): Quran.com has no audio for some reciter/surah pairs.
function surahAvailable(reciterId, surahNum) { return typeof QuranCatalog === 'undefined' || QuranCatalog.surahAvailable(reciterId, surahNum); }

function flash(msg) { showToast(msg, null); }
// Toast with an inline Undo action — used for reversible removals (a playlist
// entry, a whole playlist) so they're one tap instead of a confirm sheet, and a
// mistaken tap is recoverable. Undo toasts linger longer than plain ones.
function flashUndo(msg, onUndo) { showToast(msg, onUndo); }
// Same toast with a different action word (e.g. "Start over").
function flashAction(msg, label, fn) { showToast(msg, fn, label); }
function showToast(msg, onUndo, actionLabel) {
  state.toast = msg;
  state.toastUndo = onUndo || null;
  state.toastAction = onUndo ? (actionLabel || '') : '';
  patchToast();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { state.toast = ''; state.toastUndo = null; state.toastAction = ''; patchToast(); }, onUndo ? 5200 : 2200);
}

// Small DOM builder.
function el(tag, style, props) {
  const n = document.createElement(tag);
  if (style) n.style.cssText = style;
  if (props) Object.keys(props).forEach((k) => {
    if (k === 'text') n.textContent = props[k];
    else if (k === 'html') n.innerHTML = props[k];
    else if (k === 'tabbable') { /* consumed by onClick */ }
    else if (k === 'onClick') {
      n.addEventListener('click', (e) => { e.stopPropagation(); props[k](e); });
      // Every clickable is keyboard-reachable: Tab focuses it (accent ring via
      // the :focus-visible rule in popup.html), Enter/Space activates it. Pass
      // `tabbable: false` for click targets that are NOT controls — a sheet's
      // backdrop and the sheet's own stopPropagation guard.
      if (props.tabbable !== false) {
        n.setAttribute('tabindex', '0');
        if (!props.role) n.setAttribute('role', 'button');
        n.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); props[k](e); } });
      }
    }
    else if (k === 'onInput') n.addEventListener('input', props[k]);
    else n.setAttribute(k, props[k]);
  });
  // A control's tooltip doubles as its accessible name (icon-only buttons).
  if (props && props.onClick && props.title && props.tabbable !== false && n.getAttribute('aria-label') == null) n.setAttribute('aria-label', props.title);
  return n;
}
// Debounced wrapper (search boxes): rebuilding a long list on every keystroke cost
// 20–70 ms per key; filtering once the typing pauses keeps input responsive.
function debounce(fn, ms) {
  let tm = null;
  return function () { const args = arguments; clearTimeout(tm); tm = setTimeout(() => fn.apply(null, args), ms); };
}
// Run fn once the current frame has painted (rAF, then the next task).
function afterPaint(fn) {
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (f) => setTimeout(f, 16);
  raf(() => setTimeout(fn, 0));
}
// Icons never take pointer events, so a press always lands on the stable button
// around them. Several buttons swap their icon on playback updates (~4×/s), and a
// click whose pressed icon was replaced before release used to be dropped.
function svg(html) { const w = el('span'); w.style.cssText = 'display:flex;'; w.innerHTML = html; const s = w.firstChild; if (s && s.style) s.style.pointerEvents = 'none'; return s; }
function frag(html) { const t = document.createElement('template'); t.innerHTML = html; return t.content; }

/* ----------------------------------------------------------------------------
 * Verse loading (for the live ayah card)
 * -------------------------------------------------------------------------- */
async function ensureVerses() {
  if (state.versesSurah === state.surahNum && state.verses.length) { patchAyahCard(); return; }
  state.versesSurah = state.surahNum; state.verses = [];
  patchAyahCard();
  const lang = verseLangByName(state.verseLang);
  const tParam = lang.tid ? `&translations=${lang.tid}` : '';
  try {
    const v = await fetchJSON(`https://api.quran.com/api/v4/verses/by_chapter/${state.surahNum}?language=en&fields=text_uthmani${tParam}&per_page=300`);
    if (state.versesSurah !== state.surahNum) return; // a newer surah was selected
    state.verses = v.verses.map((vv) => ({
      n: vv.verse_number, key: vv.verse_key, arabic: (vv.text_uthmani || '').trim(),
      translation: lang.tid && vv.translations && vv.translations[0] ? stripHtml(vv.translations[0].text) : ''
    }));
  } catch (_) {}
  patchAyahCard();
}
function reloadVerses() { state.versesSurah = null; ensureVerses(); }
function currentVerse() {
  if (!state.verses.length) return null;
  if (state.curAyahKey) { const m = state.verses.find((v) => v.key === state.curAyahKey); if (m) return m; }
  return state.verses[0];
}

/* ----------------------------------------------------------------------------
 * Icons
 * -------------------------------------------------------------------------- */
const ICON = {
  book: (w, fill) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M12 6.2c-1.9-1.2-4.2-1.4-6.5-1V18c2.3-.4 4.6-.2 6.5 1 1.9-1.2 4.2-1.4 6.5-1V5.2c-2.3-.4-4.6-.2-6.5 1z" fill="${fill}"/></svg>`,
  gear: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="3.2" stroke="currentColor" stroke-width="1.8"/><path d="M19.4 13a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V19a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-2.7-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 4 13a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.1-2.7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 11 4a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.6 1.6 0 0 0 20 11a2 2 0 1 1 0 4z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  back: (flip) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" style="transform:scaleX(${flip ? -1 : 1});"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  close: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  chevDown: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M6 9l6 6 6-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  playFill: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>`,
  playWhite: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="#fff"><path d="M8 5.5v13l11-6.5z"/></svg>`,
  pauseWhite: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="#fff"><rect x="6" y="5" width="4" height="14" rx="1.3"/><rect x="14" y="5" width="4" height="14" rx="1.3"/></svg>`,
  books: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M4 5.5C6 4.6 8 4.6 10 5.5v13c-2-.9-4-.9-6 0v-13z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M20 5.5C18 4.6 16 4.6 14 5.5v13c2-.9 4-.9 6 0v-13z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  search: (col) => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" style="color:${col};"><circle cx="11" cy="11" r="7" stroke="currentColor" stroke-width="1.8"/><path d="M20 20l-3.2-3.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  skipBack: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M5 8a8 8 0 1 1-1 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M5 4v4h4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  skipFwd: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M19 8a8 8 0 1 0 1 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M19 4v4h-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  prevTrack: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="2.4" height="14" rx="1"/><path d="M19 5.5v13L9.5 12z"/></svg>`,
  nextTrack: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="currentColor"><rect x="15.6" y="5" width="2.4" height="14" rx="1"/><path d="M5 5.5v13L14.5 12z"/></svg>`,
  moon: `<svg width="21" height="21" viewBox="0 0 24 24" fill="none"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  // Small color-taking moon/sun for the theme segmented control.
  moonSmall: (col) => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" style="color:${col};"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  sun: (col) => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" style="color:${col};"><circle cx="12" cy="12" r="4.2" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  repeat: `<svg width="21" height="21" viewBox="0 0 24 24" fill="none"><path d="M17 2l4 4-4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 12V11a4 4 0 0 1 4-4h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M7 22l-4-4 4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 12v1a4 4 0 0 1-4 4H3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  shuffle: `<svg width="21" height="21" viewBox="0 0 24 24" fill="none"><path d="M16 3h5v5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 20L21 3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 16v5h-5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M15 15l6 6M4 4l5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  check: (col) => `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M5 12.5l4.5 4.5L19 7" stroke="${col}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  heart: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M12 20.5l-1.45-1.32C5.4 14.5 2.5 11.86 2.5 8.6 2.5 6.1 4.46 4.2 6.95 4.2c1.4 0 2.76.66 3.65 1.7l.4.47.4-.47c.89-1.04 2.25-1.7 3.65-1.7 2.49 0 4.45 1.9 4.45 4.4 0 3.26-2.9 5.9-8.05 10.58z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  heartFill: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.5l-1.45-1.32C5.4 14.5 2.5 11.86 2.5 8.6 2.5 6.1 4.46 4.2 6.95 4.2c1.4 0 2.76.66 3.65 1.7l.4.47.4-.47c.89-1.04 2.25-1.7 3.65-1.7 2.49 0 4.45 1.9 4.45 4.4 0 3.26-2.9 5.9-8.05 10.58z"/></svg>`,
  // Spinner: a 270° arc that we spin via CSS (.qspin) for the loading state.
  spinner: (w, col) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" class="qspin" style="color:${col || '#fff'};"><path d="M12 3a9 9 0 1 0 9 9" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>`,
  // Retry (circular arrow) shown on the play button after a load error.
  retry: (w, col) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" style="color:${col || '#fff'};"><path d="M20 11A8 8 0 1 0 18.5 16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M20 5v6h-6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  alert: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M12 8.5v5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="16.6" r="1.1" fill="currentColor"/><path d="M10.3 4.3 2.7 17.5A2 2 0 0 0 4.4 20.5h15.2a2 2 0 0 0 1.7-3L13.7 4.3a2 2 0 0 0-3.4 0z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  // Broadcast / live-radio mark: a central dot with two pairs of radiating arcs.
  radio: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="2" fill="currentColor"/><path d="M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M5.8 5.8a9 9 0 0 0 0 12.4M18.2 5.8a9 9 0 0 1 0 12.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Upload (cloud-free): an up-arrow into a tray — for "add your own recitation".
  upload: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M12 16V4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M7 9l5-5 5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Trash — delete an uploaded recitation.
  more: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18.5" cy="12" r="1.7"/></svg>`,
  trash: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  // Pencil — rename an uploaded recitation.
  pencil: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 20h4L18.5 9.5a2 2 0 0 0 0-2.83l-1.17-1.17a2 2 0 0 0-2.83 0L4 16v4z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M13.5 6.5l4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Playlist — stacked lines (a queue/list). Used for the Playlists tab + hub rows.
  playlist: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 7h12M4 12h12M4 17h7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="18" cy="16.5" r="3" stroke="currentColor" stroke-width="1.8"/><path d="M21 16.5V8.2c0-.6.5-1 1-1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Add-to-playlist — list lines with a plus. The primary "save to a list" action.
  addToPlaylist: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 7h13M4 12h9M4 17h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M17 14.5v6M14 17.5h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Plain plus — for "New playlist" / generic add affordances.
  plus: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Right chevron — affordance that a hub row drills into a detail screen.
  chevron: (w, rtl) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" style="transform:scaleX(${rtl ? -1 : 1});"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  // Drag handle — grip dots for reordering playlist entries.
  grip: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>`,
  // Home tab — simple house glyph.
  home: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4.5 10.5L12 4.2l7.5 6.3V19a1.4 1.4 0 0 1-1.4 1.4h-3.8V14.2H9.7v6.2H5.9A1.4 1.4 0 0 1 4.5 19v-8.5z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>`,
  // Volume speaker at three levels: high (two waves), low (one wave), muted (X).
  volHigh: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 9.3h3.1L11.6 5.4a.6.6 0 0 1 1 .46v12.28a.6.6 0 0 1-1 .46L7.1 14.7H4a.7.7 0 0 1-.7-.7v-4a.7.7 0 0 1 .7-.7z" fill="currentColor"/><path d="M15.4 8.9a4.4 4.4 0 0 1 0 6.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M18 6.3a8 8 0 0 1 0 11.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  volLow: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 9.3h3.1L11.6 5.4a.6.6 0 0 1 1 .46v12.28a.6.6 0 0 1-1 .46L7.1 14.7H4a.7.7 0 0 1-.7-.7v-4a.7.7 0 0 1 .7-.7z" fill="currentColor"/><path d="M15.4 8.9a4.4 4.4 0 0 1 0 6.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  volMute: (w) => `<svg width="${w}" height="${w}" viewBox="0 0 24 24" fill="none"><path d="M4 9.3h3.1L11.6 5.4a.6.6 0 0 1 1 .46v12.28a.6.6 0 0 1-1 .46L7.1 14.7H4a.7.7 0 0 1-.7-.7v-4a.7.7 0 0 1 .7-.7z" fill="currentColor"/><path d="M15.6 9.6l4.8 4.8M20.4 9.6l-4.8 4.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`
};
// Full app mark matching the extension icon: deep-green rounded square with a
// cream headphones arc + ear cups, gold crescent moon, gold audio-wave bars and
// a cream open book. Drawn on a 48 viewBox, scaled to `size`.
const APP_LOGO = (size, radius) => `<svg width="${size}" height="${size}" viewBox="0 0 48 48" fill="none" style="flex:none;display:block;">
  <rect x="0" y="0" width="48" height="48" rx="${(radius / size) * 48}" fill="#1d4036"/>
  <path d="M11.5 25 A12.5 12.5 0 0 1 36.5 25" stroke="#f3eee3" stroke-width="2.6" fill="none" stroke-linecap="round"/>
  <rect x="9.3" y="23.5" width="4.2" height="8.4" rx="2.1" fill="#f3eee3"/>
  <rect x="34.5" y="23.5" width="4.2" height="8.4" rx="2.1" fill="#f3eee3"/>
  <path d="M24 12.4 a3.6 3.6 0 1 0 2.7 6 a4.5 4.5 0 1 1 -2.7 -6z" fill="#d2a63e"/>
  <g fill="#d2a63e">
    <rect x="20.0" y="24.0" width="1.5" height="3.6" rx="0.75"/>
    <rect x="22.3" y="22.4" width="1.5" height="6.8" rx="0.75"/>
    <rect x="24.6" y="20.8" width="1.5" height="10.0" rx="0.75"/>
    <rect x="26.9" y="22.4" width="1.5" height="6.8" rx="0.75"/>
    <rect x="29.2" y="24.0" width="1.5" height="3.6" rx="0.75"/>
  </g>
  <path d="M24 29.8 L14.5 28.6 L16.3 33.8 L24 35.0 Z" fill="#f3eee3"/>
  <path d="M24 29.8 L33.5 28.6 L31.7 33.8 L24 35.0 Z" fill="#f3eee3"/>
</svg>`;

/* ----------------------------------------------------------------------------
 * refs — live nodes for in-place patching (reset on each full screen build)
 * -------------------------------------------------------------------------- */
let refs = {};

// `label` names the switch for screen readers (role=switch + aria-checked).
function makeToggle(on, onClick, label) {
  const c = T();
  // Knob slides via transform (so .qtoggle can animate it smoothly); track colour
  // eases too. Direction flips in RTL so "on" always slides toward the track end.
  const dir = L().rtl ? -1 : 1;
  const off = (v) => `translateX(${v ? 18 * dir : 0}px)`;
  const wrap = el('div', `width:44px;height:26px;border-radius:20px;cursor:pointer;padding:3px;display:flex;background:${on ? c.accent : c.track};`, { onClick, role: 'switch', 'aria-checked': String(!!on) });
  if (label) wrap.setAttribute('aria-label', label);
  wrap.classList.add('qtoggle');
  const knob = el('div', `width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.2);transform:${off(on)};`);
  wrap.appendChild(knob);
  wrap._setOn = (v) => { wrap.style.background = v ? c.accent : c.track; knob.style.transform = off(v); wrap.setAttribute('aria-checked', String(!!v)); };
  return wrap;
}

/* ----------------------------------------------------------------------------
 * Navigation / actions
 * -------------------------------------------------------------------------- */
// Track where we came from so the player's back button returns there (home /
// favorites / browse / surahs) instead of a hard-coded screen. Modal-ish screens
// don't become a "previous" target for themselves.
// Rough navigation depth per screen, so the screen-change animation can tell whether
// we're going "deeper" (slide in from the right) or "back" (slide in from the left).
// home is the root; the player/pickers/detail screens sit deeper than the lists.
const SCREEN_DEPTH = { home: 0, browse: 1, surahs: 1, playlists: 1, telawat: 1, settings: 1, radio: 1, favorites: 2, playlistDetail: 2, pickSurah: 2, pickReciter: 2, player: 3 };
function go(screen, extra) {
  if (screen !== state.screen) {
    state.prevScreen = state.screen;
    // Pick the transition direction from the depth delta; equal/unknown depths default
    // to a forward slide. Consumed once by the next buildScreen().
    const from = SCREEN_DEPTH[state.screen] != null ? SCREEN_DEPTH[state.screen] : 1;
    const to = SCREEN_DEPTH[screen] != null ? SCREEN_DEPTH[screen] : 1;
    state._navDir = to < from ? 'back' : 'fwd';
  }
  // Leaving a screen always exits multi-select, so it can never leak into another
  // screen (the select bar/checkboxes only make sense on the picker that opened it).
  if (screen !== state.screen) { state.selectMode = false; state.selKeys = []; selEntries = {}; }
  Object.assign(state, extra || {});
  state.screen = screen;
  buildScreen();
}
// Sensible back target for the player: wherever the user opened it from, falling
// back to home. (browse is a reasonable default for the search-then-play flow.)
function playerBackTarget() {
  const p = state.prevScreen;
  return (p === 'home' || p === 'favorites' || p === 'playlists' || p === 'playlistDetail' || p === 'surahs' || p === 'browse' || p === 'telawat' || p === 'radio') ? p : 'home';
}

// The background owns auto-advance/repeat/shuffle (it stays alive when the popup
// closes), so it needs the current settings, the ordered surah list, and — when
// shuffle is on — a fixed shuffled order to walk.
function playbackSettings() { return { autoplay: state.autoplay, repeat: state.repeat, shuffle: state.shuffle }; }
function surahNumList() { return chapters.map((c) => c.num); }

// A Fisher–Yates permutation of the current surah list. Computed ONCE when shuffle
// is switched on (see toggleShuffle) and then kept stable, so next/prev step
// through the same arrangement and "back" returns to the surah just played.
function makeShuffledOrder() {
  const a = surahNumList().slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
// Keep the saved shuffle order valid against the live surah list: same membership
// means we can reuse it; otherwise (e.g. the full 114 just loaded over the 4-surah
// fallback) regenerate so the order covers every surah.
function ensurePlayOrder() {
  const list = surahNumList();
  const cur = state.playOrder;
  const valid = Array.isArray(cur) && cur.length === list.length &&
    new Set(cur).size === list.length && list.every((n) => cur.indexOf(n) >= 0);
  if (!valid) state.playOrder = makeShuffledOrder();
  return state.playOrder;
}
// Localized surah display names ("سورة الفاتحة"), keyed by chapter number. Pushed
// to the background so it can label the OS media controls correctly when IT
// changes the track (auto-advance, hardware media keys) with the popup closed.
function surahNamesPayload() {
  const m = {};
  chapters.forEach((ch) => { m[ch.num] = L().surahLabel(chapterName(ch)); });
  return m;
}
// The settings bundle every popup->bg command carries, so the background always
// has fresh settings, the surah list, and the active shuffle order.
function settingsPayload() {
  return { settings: playbackSettings(), surahList: surahNumList(), playOrder: state.shuffle ? ensurePlayOrder() : null, surahNames: surahNamesPayload() };
}
function pushSettings() { sendCmd('settings', settingsPayload()); }

function play({ reciterId, surahNum }) {
  // Re-selecting the source that's ALREADY active (same reciter/upload + same surah)
  // should continue from where it stopped — not restart from 0. This matters when the
  // user taps the currently-playing surah in a list, or the same telawat again: the
  // "Last Played" card resumes, so selecting the same item elsewhere should too. Only
  // when something is actually loaded/playing and not errored; a fresh/errored source
  // still starts normally below.
  const sameReciter = !reciterId || reciterId === state.reciterId;
  const sameSurah = !surahNum || String(surahNum) === state.surahNum;
  if (sameReciter && sameSurah && !state.isLive && state.status !== 'error' && (state.playing || state.status === 'ready' || state.duration)) {
    if (!state.playing) sendCmd('resume');   // paused -> pick up where we left off
    state.hasPlayed = true;
    go('player');                            // already playing -> just open the player
    return;
  }
  if (reciterId) state.reciterId = reciterId;
  if (surahNum) state.surahNum = String(surahNum);
  state.elapsed = 0; state.duration = 0; state.curAyahKey = null; state.playing = true;
  // Starting a normal recitation leaves live-radio mode — without this the player
  // keeps rendering the LIVE layout (and feels like "nothing changed") when the
  // user picks a reciter straight from the live screen.
  state.isLive = false; state.lastRadio = false; state.listId = null;
  state.status = 'loading'; state.hasPlayed = true;
  savePersisted();
  sendSourceCmd('play', { reciterId: state.reciterId, surahNum: state.surahNum, meta: currentTrackMeta(), ...settingsPayload() });
  ensureVerses();
  go('player');
}
// Localized {title, artist} display strings for the CURRENT source, shown by the
// OS media controls (Chrome's global media widget / keyboard media overlay).
function currentTrackMeta() {
  if (isLocalId(state.reciterId)) {
    const u = uploadById(state.reciterId);
    return { title: u ? u.name : L().myTelawat, artist: L().myTelawat };
  }
  return { title: L().surahLabel(surahName()), artist: reciterName() };
}
// Open the surah picker for a reciter: the user chooses which surah to play instead
// of auto-starting surah 1. Resets the picker's own search each time it's opened.
function goPickSurah(reciterId) {
  state.pickReciterId = reciterId;
  state.pickSurahSearch = '';
  go('pickSurah');
}
// Mirror of goPickSurah: open the reciter picker for a chosen surah, so the user
// picks who recites it instead of defaulting to the current reciter.
function goPickReciter(surahNum) {
  state.pickSurahNum = String(surahNum);
  state.pickReciterSearch = '';
  go('pickReciter');
}
/* ----------------------------------------------------------------------------
 * Live radio stations (the list lives in catalog.js, shared with the background
 * and the offscreen document). A station either borrows a reciter's localized
 * name (24/7 reciter streams) or carries its own names.
 * -------------------------------------------------------------------------- */
const HAS_CATALOG = typeof QuranCatalog !== 'undefined' && !!QuranCatalog.STATIONS;
const STATIONS = HAS_CATALOG ? QuranCatalog.STATIONS : [{ id: 'cairo', group: 'stations', names: {} }];
function stationById(id) { return HAS_CATALOG ? QuranCatalog.stationById(id) : STATIONS[0]; }
function currentStation() { return stationById(state.stationId); }
function stationLabel(st) {
  st = st || currentStation();
  if (st.reciter != null && reciterExistsId(st.reciter)) return reciterLabel(reciterById(st.reciter));
  const key = ({ Arabic: 'ar', Urdu: 'ur', French: 'fr' })[state.appLang] || 'en';
  return (st.names && (st.names[key] || st.names.en)) || L().radioTitle;
}
// The station `dir` steps away in list order (wrapping) — the player's prev/next.
function adjacentStation(dir) {
  const i = Math.max(0, STATIONS.findIndex((s) => s.id === currentStation().id));
  return STATIONS[(i + dir + STATIONS.length) % STATIONS.length];
}

// Start a live radio station (the last one chosen by default). It's a continuous
// stream — no surah/reciter, no seek, no auto-advance — handled entirely by the
// background's radio path. (Also wired straight to onClick handlers, so a
// non-string argument — the click event — means "the current station".)
function playRadio(stationId) {
  const st = stationById(typeof stationId === 'string' ? stationId : state.stationId);
  // Picking the station that's already on air just opens the player.
  if (state.isLive && state.stationId === st.id && (state.playing || state.status === 'loading')) { go('player'); return; }
  state.stationId = st.id;
  state.elapsed = 0; state.duration = 0; state.curAyahKey = null; state.playing = true;
  state.status = 'loading'; state.isLive = true; state.lastRadio = true; state.hasPlayed = true; state.listId = null;
  savePersisted();
  // Station name + "live broadcast" line for the OS media controls, in the app's
  // language — so the widget names WHICH station is live, not just "live".
  sendSourceCmd('radio', { stationId: st.id, meta: { title: stationLabel(st), artist: L().radioSub } });
  go('player');
}
// Tapping the "Last Played" / "Quick start" card: open the player AND start/resume
// playback so the user doesn't have to press play again inside.
function openLastPlayed() {
  // If the last source was the live radio, the card represents the radio — open it.
  if (state.lastRadio) {
    if (state.playing && state.isLive) { go('player'); return; }
    playRadio();
    return;
  }
  // Resume an existing track without a fresh load; otherwise start fresh (play()
  // builds the player screen itself, so we avoid building it twice).
  if (state.playing) { go('player'); return; }
  if ((state.status === 'ready' || state.duration) && state.status !== 'error') { go('player'); sendCmd('resume'); }
  else play({});                             // nothing loaded / errored -> start fresh
}
// The home card's round button: toggle play/pause in place WITHOUT opening the
// player (only the rest of the card navigates). Mirrors togglePlay()'s status logic.
function toggleLastPlayed() {
  // A load error retries the SAME source the card represents (radio or reciter).
  if (state.status === 'error') { state.lastRadio ? playRadio() : play({}); return; }
  if (state.status === 'loading') return;          // start pending — ignore the tap
  if (state.playing) { sendCmd('pause'); return; }
  // Paused with a source loaded -> resume (works for the live stream too, which is
  // 'ready' with duration 0); nothing loaded yet -> start via the card's target.
  if (state.status === 'ready' || state.duration) sendCmd('resume');
  else openLastPlayed();
}
// Render the home card button: pause when playing, spinner while loading, else play.
// Kept in sync from snapshots via patchHomeLastPlayed().
// Spoken name of a play/pause control for its current glyph.
function playLabel(key) { const t = L(); return key === 'load' ? t.loading : key === 'err' ? t.retry : key === 'pause' ? t.aPause : t.aPlay; }
function renderHomeBtn() {
  const btn = refs.homeBtn; if (!btn) return;
  const key = state.status === 'loading' ? 'load' : state.playing ? 'pause' : 'play';
  // Called on every snapshot (~4×/s) — only touch the DOM when the glyph changes.
  if (btn._ik === key) return;
  btn._ik = key;
  btn.innerHTML = '';
  if (key === 'load') btn.appendChild(svg(ICON.spinner(18, '#fff')));
  else btn.appendChild(svg(key === 'pause' ? ICON.pauseWhite(16) : ICON.playWhite(16)));
  btn.setAttribute('aria-label', playLabel(key));
}

/* ----------------------------------------------------------------------------
 * Mini-player — a persistent now-playing bar shown above the bottom on every
 * screen EXCEPT the full player, so playback is always visible and controllable
 * without opening the player. Tapping the bar (not its button) opens the player;
 * the button toggles play/pause in place. It live-patches from snapshots.
 * -------------------------------------------------------------------------- */
// True when there's an active/known source worth showing the mini bar for. Excludes
// the player (has its own transport) and home (its hero "Last Played" card already
// shows what's playing — a mini bar there would be redundant).
function miniPlayerVisible() {
  if (state.screen === 'player' || state.screen === 'home') return false;
  if (state.selectMode) return false;              // the select bar owns the bottom
  if (!state.hasPlayed) return false;              // nothing has ever played
  return true;
}
// Build the now-playing bar. Sits on a raised panel with a slim progress line at
// its top edge. Reflects live radio, local uploads, and built-in reciter+surah.
function miniPlayerBar() {
  const c = T(), t = L();
  const isLocal = isLocalId(state.reciterId);
  const localU = isLocal ? uploadById(state.reciterId) : null;
  const bar = el('div', `position:relative;display:flex;align-items:center;gap:12px;padding:9px 12px;background:${miniGradient()};border-top:1px solid ${c.line2};box-shadow:0 -8px 22px -12px ${c.shadow};cursor:pointer;`, { onClick: () => go('player') });
  bar.classList.add('hoverable');
  // Slim progress line pinned to the very top edge of the bar (hidden for live radio).
  const track = el('div', `position:absolute;top:0;left:0;right:0;height:2px;background:${c.track};`);
  const fillPct = (!state.isLive && state.duration ? Math.min(100, state.elapsed / state.duration * 100) : 0).toFixed(2) + '%';
  const fill = el('div', `height:100%;background:${c.accent};width:${fillPct};transition:width .25s linear;`);
  track.appendChild(fill); if (!state.isLive) bar.appendChild(track);
  refs.miniFill = state.isLive ? null : fill;

  // Avatar — matches the player's visual grammar (circle for reciters, squircle for
  // uploads, red broadcast for radio).
  let av;
  if (state.isLive) { av = el('div', `width:40px;height:40px;border-radius:11px;background:#c0473c;display:flex;align-items:center;justify-content:center;color:#fff;flex:none;`); av.appendChild(svg(ICON.radio(20))); }
  else if (isLocal) { av = el('div', `width:40px;height:40px;border-radius:11px;background:${c.accentSoft};display:flex;align-items:center;justify-content:center;color:${c.accentText};flex:none;`); av.appendChild(svg(ICON.upload(19))); }
  else { av = avatarArtNode(reciterIndex(state.reciterId), 40, 14, reciterInitials()); }
  refs.miniAvatar = av;
  bar.appendChild(av);

  const mid = el('div', 'flex:1;min-width:0;');
  const title = state.isLive ? stationLabel() : (isLocal ? (localU ? localU.name : t.myTelawat) : reciterName());
  const sub = state.isLive ? t.radioSub : (isLocal ? t.myTelawat : L().surahLabel(surahName()));
  const titleEl = el('div', `font-size:13.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: title });
  const subEl = el('div', `font-size:11.5px;color:${c.sub};margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: sub });
  mid.appendChild(titleEl); mid.appendChild(subEl);
  refs.miniTitle = titleEl; refs.miniSub = subEl;
  bar.appendChild(mid);

  // Play/pause button — toggles in place (el()'s onClick stops propagation so it
  // doesn't also open the player).
  const btn = el('div', `width:40px;height:40px;border-radius:50%;background:${c.accent};display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;box-shadow:0 4px 12px -3px ${c.glow};`, { onClick: toggleLastPlayed });
  btn.classList.add('hoverable', 'qplay');
  refs.miniBtn = btn;
  bar.appendChild(btn);
  renderMiniBtn();
  return bar;
}
// A quiet accent-tinted gradient for the mini bar, so it reads as a raised surface
// distinct from the content above it (theme-tuned like heroGradient).
function miniGradient() {
  const c = T();
  return state.theme === 'dark'
    ? `linear-gradient(180deg, ${c.panel2} 0%, ${c.panel} 100%)`
    : `linear-gradient(180deg, ${c.panel} 0%, ${c.panel2} 100%)`;
}
function renderMiniBtn() {
  const btn = refs.miniBtn; if (!btn) return;
  const iconKey = state.status === 'loading' ? 'load' : state.playing ? 'pause' : 'play';
  // Called on every snapshot (~4×/s) — only touch the DOM when the glyph changes.
  if (btn._ik === iconKey) return;
  const icon = iconKey === 'load' ? svg(ICON.spinner(17, '#fff')) : svg(state.playing ? ICON.pauseWhite(15) : ICON.playWhite(15));
  if (btn._ik) icon.classList.add('qpopicon');   // springy glyph morph
  btn._ik = iconKey;
  btn.innerHTML = '';
  btn.appendChild(icon);
  btn.setAttribute('aria-label', playLabel(iconKey));
}
// Live-patch the mini bar from a snapshot without a full rebuild. Bails to a rebuild
// when the identity (live/local flip) changes shape, mirroring the player's approach.
function patchMiniPlayer() {
  if (!refs.miniBtn) return;
  renderMiniBtn();
  if (refs.miniFill && state.duration) refs.miniFill.style.width = Math.min(100, state.elapsed / state.duration * 100).toFixed(2) + '%';
  const isLocal = isLocalId(state.reciterId);
  if (state.isLive || isLocal) return;   // radio/upload labels are static; only the button/progress move
  if (refs.miniTitle) refs.miniTitle.textContent = reciterName();
  if (refs.miniSub) refs.miniSub.textContent = L().surahLabel(surahName());
  if (refs.miniAvatar) updateAvatarArt(refs.miniAvatar, reciterIndex(state.reciterId), reciterInitials());
}
/* ----------------------------------------------------------------------------
 * Favorites — each entry pins either a built-in reciter+surah pair OR a local
 * upload. Two shapes:
 *   built-in : { kind:'builtin', reciterId:<number>, surahNum:'1' }
 *   local    : { kind:'local',   uploadId:'u_...' }
 * Older builds stored bare { reciterId, surahNum } with no kind — migrated on
 * load (migrateFavorites). A local upload's playable "reciterId" is its uploadId
 * string ("u_..."), so the existing play/playlist plumbing carries it unchanged.
 * -------------------------------------------------------------------------- */
// True when an id refers to a local upload (string "u_..."), not a built-in (number).
function isLocalId(reciterId) { return typeof reciterId === 'string' && reciterId.indexOf('u_') === 0; }
// Does favorite entry `f` match what's currently playing?
function curFavMatch(f) {
  if (isLocalId(state.reciterId)) return f.kind === 'local' && f.uploadId === state.reciterId;
  return f.kind !== 'local' && f.reciterId === state.reciterId && String(f.surahNum) === String(state.surahNum);
}
function favIndexCurrent() { return state.favorites.findIndex(curFavMatch); }
function isFavoriteCurrent() { return favIndexCurrent() >= 0; }
// Toggle the CURRENTLY-playing item in/out of favorites. Returns the new on/off state.
function toggleFavorite() {
  const i = favIndexCurrent();
  const t = L();
  const added = i < 0;
  if (i >= 0) { state.favorites.splice(i, 1); flash(t.removedFavorite); }
  else {
    if (isLocalId(state.reciterId)) state.favorites.push({ kind: 'local', uploadId: state.reciterId });
    else state.favorites.push({ kind: 'builtin', reciterId: state.reciterId, surahNum: String(state.surahNum) });
    flash(t.addedFavorite);
  }
  savePersisted();
  patchFavoriteBtn();
  if (added) popHeart(); // celebratory little pop only when saving
  return isFavoriteCurrent();
}
// Retrigger the heart-pop keyframe by removing and re-adding the class.
function popHeart() {
  const b = refs.favBtn; if (!b) return;
  b.classList.remove('qpop');
  void b.offsetWidth; // force reflow so the animation restarts
  b.classList.add('qpop');
}
// Remove a specific favorite entry by reference (the actual object in the list).
function removeFavoriteEntry(f) {
  const i = state.favorites.indexOf(f);
  if (i >= 0) { state.favorites.splice(i, 1); savePersisted(); }
}
// Normalise legacy favorites to the tagged shape, and drop any local favorite
// whose upload no longer exists (deleted). Mutates state.favorites in place.
// `existingIds`: Set of the upload ids that exist, or null when the uploads DB
// couldn't be read. With null nothing is pruned — a transient IndexedDB failure at
// boot used to strip every My Telawat entry from favorites, permanently.
async function migrateFavorites(existingIds) {
  let changed = false;
  const raw = state.favorites || [];
  state.favorites = raw.filter((f) => f && typeof f === 'object').map((f) => {
    if (f.kind) return f;
    changed = true; // legacy bare {reciterId, surahNum} -> builtin
    return { kind: 'builtin', reciterId: f.reciterId, surahNum: String(f.surahNum) };
  });
  if (state.favorites.length !== raw.length) changed = true;   // dropped corrupt entries
  if (existingIds) {
    const before = state.favorites.length;
    state.favorites = state.favorites.filter((f) => f.kind !== 'local' || existingIds.has(f.uploadId));
    if (state.favorites.length !== before) changed = true;
  }
  if (changed) savePersisted();
}
// Resolve a favorite entry to the bits the player/playlist need. Returns null if
// a local upload it points to has gone missing.
function favToPlayItem(f) {
  // Each item carries its localized display strings so the background can label
  // the OS media controls as the playlist advances (popup may be closed by then).
  if (f.kind === 'local') {
    const u = uploadById(f.uploadId);
    if (!u) return null;
    return { reciterId: f.uploadId, surahNum: '0', title: u.name, artist: L().myTelawat };
  }
  const ch = chapterByNum(f.surahNum);
  return {
    reciterId: f.reciterId, surahNum: String(f.surahNum),
    title: ch ? L().surahLabel(chapterName(ch)) : 'Surah ' + f.surahNum,
    artist: reciterLabel(reciterById(f.reciterId))
  };
}
// Display name for a favorite row (built-in reciter name, or upload name).
function favEntryName(f) {
  if (f.kind === 'local') { const u = uploadById(f.uploadId); return u ? u.name : L().telawaMissing; }
  return reciterLabel(reciterById(f.reciterId));
}

/* ----------------------------------------------------------------------------
 * Playlists — user-created collections of recitations. Each playlist is
 *   { id: 'pl_...', name, items: [<entry>] }
 * where an <entry> uses the SAME tagged shape as favorites:
 *   { kind: 'builtin', reciterId, surahNum }  or  { kind: 'local', uploadId }
 *
 * Favorites (state.favorites) is treated as a special, always-present playlist
 * that can't be renamed or deleted — the heart everywhere keeps writing to it
 * directly. The FAVORITES_ID sentinel lets shared code (the add-to sheet, the
 * playlist detail screen, playback) address favorites like any other list.
 * -------------------------------------------------------------------------- */
const FAVORITES_ID = '__favorites__';

// Build a playable entry from what's currently playing (or an explicit pair).
// Returns null for things that can't be pinned (a live stream).
function entryForCurrent() {
  if (state.isLive) return null;
  if (isLocalId(state.reciterId)) return { kind: 'local', uploadId: state.reciterId };
  return { kind: 'builtin', reciterId: state.reciterId, surahNum: String(state.surahNum) };
}
// A stable string key for an entry — used to track multi-select membership and
// to dedupe. Built-ins key on reciter+surah; locals on the upload id.
function entryKey(e) { return e.kind === 'local' ? 'l:' + e.uploadId : 'b:' + e.reciterId + ':' + e.surahNum; }

/* ---- Multi-select (pick several, add at once) -----------------------------
 * selKeys stores entryKey() strings; selEntries the entries themselves keyed by
 * that string, so we can rebuild the actual entry list when the user hits "Add".
 * The set lives only for the lifetime of one selection session.
 * ------------------------------------------------------------------------- */
let selEntries = {};
function enterSelectMode(context) { state.selectMode = true; state.selContext = context || null; state.selKeys = []; selEntries = {}; buildScreen(); }
function exitSelectMode() { state.selectMode = false; state.selKeys = []; selEntries = {}; buildScreen(); }
function toggleSelectEntry(entry) {
  const k = entryKey(entry);
  const i = state.selKeys.indexOf(k);
  if (i >= 0) { state.selKeys.splice(i, 1); delete selEntries[k]; }
  else { state.selKeys.push(k); selEntries[k] = entry; }
  // Patch just the select bar count + the tapped row's background, no full rebuild,
  // so scrolling position is kept while toggling many items.
  if (refs.selBar) updateSelectBar();
  // Lightweight: rebuild the list region only (keeps the search box + scroll bar).
  if (refs.selListFill) refs.selListFill();
}
// The selected entries, in selection order, still resolvable (drops dead ones).
function selectedEntries() { return state.selKeys.map((k) => selEntries[k]).filter(Boolean); }
// Two entries refer to the same recitation?
function sameEntry(a, b) {
  if (!a || !b) return false;
  if (a.kind === 'local' || b.kind === 'local') return a.kind === 'local' && b.kind === 'local' && a.uploadId === b.uploadId;
  return String(a.reciterId) === String(b.reciterId) && String(a.surahNum) === String(b.surahNum);
}
// Resolve a playlist id (or FAVORITES_ID) to its backing entry array. Returns
// null for an unknown id. Favorites maps to state.favorites.
function playlistItems(id) {
  if (id === FAVORITES_ID) return state.favorites;
  const p = playlistById(id);
  return p ? p.items : null;
}
function playlistById(id) { return (state.playlists || []).find((p) => p.id === id) || null; }
// Does the playlist already contain this entry?
function playlistHas(id, entry) { const items = playlistItems(id); return !!items && items.some((e) => sameEntry(e, entry)); }
// Display name for a playlist id (Favorites is localized).
function playlistName(id) { if (id === FAVORITES_ID) return L().favorites; const p = playlistById(id); return p ? p.name : ''; }
// How many *playable* entries a playlist has (drops local entries whose upload
// was deleted), used for the "N recitations" subline.
function playlistCount(id) { const items = playlistItems(id) || []; return items.filter((e) => e.kind !== 'local' || uploadById(e.uploadId)).length; }

// Add an entry to a playlist if not already present. Returns true if it was
// actually added (false = already there). Favorites also refreshes the heart.
function addEntryToPlaylist(id, entry) {
  const items = playlistItems(id); if (!items || !entry) return false;
  if (items.some((e) => sameEntry(e, entry))) return false;
  items.push(entry);
  savePlaylists();
  if (id === FAVORITES_ID && refs.favBtn) patchFavoriteBtn();
  return true;
}
// Remove an entry from a playlist if present. Returns true if removed.
function removeEntryFromPlaylist(id, entry) {
  const items = playlistItems(id); if (!items || !entry) return false;
  const i = items.findIndex((e) => sameEntry(e, entry));
  if (i < 0) return false;
  items.splice(i, 1);
  savePlaylists();
  if (id === FAVORITES_ID && refs.favBtn) patchFavoriteBtn();
  return true;
}
// Toggle membership; returns the new on/off state.
function toggleEntryInPlaylist(id, entry) {
  if (playlistHas(id, entry)) { removeEntryFromPlaylist(id, entry); return false; }
  addEntryToPlaylist(id, entry); return true;
}
// Both favorites and user playlists live in chrome.storage; one save covers both.
function savePlaylists() { savePersisted(); }

// Create a new playlist with a (trimmed) name; returns it. Names aren't forced
// unique, but a blank name falls back to a default "Playlist N".
let _plSeq = 0;
function createPlaylist(name) {
  const clean = (name || '').trim() || defaultPlaylistName();
  // Unique even across deletes/restarts: time + a session counter + randomness.
  const id = 'pl_' + Date.now().toString(36) + '_' + (_plSeq++) + '_' + Math.floor(Math.random() * 1e6).toString(36);
  const p = { id, name: clean, items: [] };
  state.playlists.push(p);
  savePlaylists();
  return p;
}
// "Playlist N" using the lowest free number, so deleting and re-adding doesn't
// produce confusing duplicate default names.
function defaultPlaylistName() {
  const base = L().playlistDefault;
  for (let n = 1; ; n++) { const nm = base(n); if (!state.playlists.some((p) => p.name === nm)) return nm; }
}
function renamePlaylist(id, name) {
  const p = playlistById(id); if (!p) return;
  const clean = (name || '').trim(); if (!clean) return;
  p.name = clean; savePlaylists();
}
function deletePlaylist(id) {
  const i = state.playlists.findIndex((p) => p.id === id);
  if (i >= 0) { state.playlists.splice(i, 1); savePlaylists(); }
}
// Move an entry within a playlist (reorder). from/to are indices.
function movePlaylistEntry(id, from, to) {
  const items = playlistItems(id); if (!items) return;
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return;
  const [e] = items.splice(from, 1); items.splice(to, 0, e); savePlaylists();
}

// Normalise/prune playlists on load: ensure shape, coerce surahNum to string,
// upgrade legacy bare entries, and drop local entries whose upload is gone.
// Same contract as migrateFavorites: existingIds null = keep every local entry.
async function migratePlaylists(existingIds) {
  const before = JSON.stringify(state.playlists);
  if (!Array.isArray(state.playlists)) state.playlists = [];
  const existing = existingIds || null;
  state.playlists = state.playlists
    .filter((p) => p && typeof p === 'object')
    .map((p) => {
      const items = (Array.isArray(p.items) ? p.items : [])
        .map((e) => (e && e.kind) ? e : (e && e.uploadId ? { kind: 'local', uploadId: e.uploadId } : { kind: 'builtin', reciterId: e && e.reciterId, surahNum: String(e && e.surahNum) }))
        .filter((e) => e.kind !== 'local' || !existing || existing.has(e.uploadId));
      return { id: String(p.id || ('pl_' + Math.max(1, state.playlists.length))), name: String(p.name || L().playlistDefault(1)), items };
    });
  if (JSON.stringify(state.playlists) !== before) savePlaylists();   // no write on every open
}

/* ----------------------------------------------------------------------------
 * My Telawat — user-uploaded recitations (local MP3s). Metadata lives in
 * state.uploads; audio blobs live in IndexedDB (TelawatDB) and are streamed by
 * the offscreen doc. An upload's playable id is its string id ("u_...").
 * -------------------------------------------------------------------------- */
function uploadById(id) { return state.uploads.find((u) => u.id === id) || null; }
async function refreshUploads() {
  if (typeof TelawatDB === 'undefined') { state.uploads = []; return; }
  try { state.uploads = await TelawatDB.listUploads(); } catch (_) { state.uploads = []; }
}
// Play a local upload by id, routed through the normal player (play() carries the
// string id straight through to the offscreen doc's local-blob path).
function playUpload(id) {
  if (!uploadById(id)) {
    flash(L().telawaMissing);
    refreshUploads().then(() => { if (state.screen === 'telawat') buildScreen(); });
    return;
  }
  play({ reciterId: id });
}
// Resolve true if an <audio> can load metadata for this file — a cheap validity
// check so we reject junk before storing ~25MB of it.
function canDecode(file) {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { URL.revokeObjectURL(url); } catch (_) {} resolve(v); };
    a.onloadedmetadata = () => finish(true);
    a.onerror = () => finish(false);
    setTimeout(() => finish(false), 8000); // don't hang on a weird file
    a.src = url;
  });
}
// Add a picked File as an upload. Validates audio-ness + decodability first.
// Validate + store ONE file in IndexedDB. Returns { ok } or { ok:false, code }.
// No toasts / refresh / rebuild here — callers decide how to report (single vs batch).
async function storeOneUpload(file, customName) {
  if (!file) return { ok: false, code: 'NOT_AUDIO' };
  const looksAudio = (file.type && file.type.indexOf('audio') === 0) || /\.(mp3|m4a|aac|ogg|wav|opus)$/i.test(file.name || '');
  if (!looksAudio) return { ok: false, code: 'NOT_AUDIO' };
  const decodable = await canDecode(file).catch(() => false);
  if (!decodable) return { ok: false, code: 'NOT_AUDIO' };
  const name = (customName && customName.trim()) || (file.name || 'Recitation').replace(/\.[^.]+$/, '');
  try {
    await TelawatDB.addUpload({ name, blob: file, mime: file.type, sizeBytes: file.size });
    return { ok: true };
  } catch (e) {
    return { ok: false, code: (e && e.code === 'QUOTA') ? 'QUOTA' : 'SAVE' };
  }
}
async function addUploadFile(file, customName) {
  const t = L();
  if (!file) return;
  flash(t.telawaAdding);
  const r = await storeOneUpload(file, customName);
  if (r.ok) {
    await refreshUploads();
    flash(t.telawaAdded);
    if (state.screen === 'telawat') buildScreen();
  } else {
    flash(r.code === 'QUOTA' ? t.telawaStorageFull : r.code === 'SAVE' ? t.telawaSaveFailed : t.telawaNotAudio);
  }
}
// Batch add: store each file in turn, then report a single summary toast. One bad
// file (not audio / too big) is skipped without aborting the rest. Stops early only
// when storage fills up (no point trying more) and reports what got in.
async function addUploadFiles(files) {
  const t = L();
  if (!files || !files.length) return;
  if (files.length === 1) { addUploadFile(files[0]); return; }   // single -> existing path
  flash(t.telawaAddingN(files.length));
  let added = 0, failed = 0, quotaHit = false;
  for (const f of files) {
    const r = await storeOneUpload(f);
    if (r.ok) added++;
    else { failed++; if (r.code === 'QUOTA') { quotaHit = true; break; } }
  }
  await refreshUploads();
  if (state.screen === 'telawat') buildScreen();
  // Summary: prefer the storage-full message when that's what stopped us; else a
  // clear added/skipped tally (or a plain success when everything went in).
  if (quotaHit && added) flash(t.telawaSomeFailed(added, failed));
  else if (quotaHit) flash(t.telawaStorageFull);
  else if (added && failed) flash(t.telawaSomeFailed(added, failed));
  else if (added) flash(t.telawaAddedN(added));
  else flash(t.telawaNoneAdded);
}
async function deleteUploadById(id) {
  // If we're deleting the upload that's currently the active source, the background
  // unloads it completely (a mere pause left the deleted recording resumable, and a
  // later load or SW restart hit the missing blob); it also drops the upload from
  // any playlist it is walking.
  sendCmd('dropUpload', { uploadId: id });
  if (isLocalId(state.reciterId) && state.reciterId === id) {
    state.playing = false; state.status = 'idle';
    state.elapsed = 0; state.duration = 0; state.curAyahKey = null;
    // Point "last played" back at a real reciter so the home card and play
    // buttons don't keep targeting a recording that no longer exists.
    const recent = (state.recentReciters || []).find((r) => !isLocalId(r) && reciterExistsId(r));
    state.reciterId = recent != null ? recent : 7;
    state.prevReciterId = state.reciterId;
    if (!chapterByNum(state.surahNum)) state.surahNum = '1';
    state.hasPlayed = true;
  }
  if (typeof TelawatDB !== 'undefined') await TelawatDB.deleteUpload(id);
  // Drop any favorite that pointed at it, so no dangling hearts remain.
  state.favorites = state.favorites.filter((f) => !(f.kind === 'local' && f.uploadId === id));
  // Same for every user playlist — purge entries that pointed at the deleted upload.
  (state.playlists || []).forEach((p) => { p.items = p.items.filter((e) => !(e.kind === 'local' && e.uploadId === id)); });
  savePersisted();
  await refreshUploads();
  if (state.screen === 'telawat') buildScreen();
}
function reciterExistsId(id) { return RECITERS.some((r) => r.id === id); }
async function renameUploadById(id, newName) {
  if (!newName || !newName.trim() || typeof TelawatDB === 'undefined') return;
  await TelawatDB.updateMeta(id, { name: newName.trim() }); // in place, blob preserved
  await refreshUploads();
  if (state.screen === 'telawat') buildScreen();
}
// Play favorites (the special Favorites list) — thin wrapper over playPlaylist.
function playFavorites(startIndex) { playPlaylist(FAVORITES_ID, startIndex); }
// Play any list (FAVORITES_ID or a user playlist id) as a playlist starting at
// `startIndex` (default 0). The background advances through reciter AND surah for
// each entry. Generalizes the original favorites-only flow.
function playPlaylist(id, startIndex) {
  const entries = playlistItems(id);
  if (!entries || !entries.length) { flash(L().emptyFavoritesMsg); return; }
  const idx = Math.min(Math.max(0, startIndex || 0), entries.length - 1);
  // Resolve each entry (built-in or local upload) to its playable {reciterId,
  // surahNum}, dropping any local entry whose upload was deleted. Keep the clicked
  // index aligned to the resolved list.
  let resolved = [], startAt = 0;
  entries.forEach((f, i) => {
    const it = favToPlayItem(f);
    if (!it) return;            // dead local upload — skip
    if (i === idx) startAt = resolved.length;
    resolved.push(it);
  });
  if (!resolved.length) { flash(L().emptyFavoritesMsg); return; }
  // With shuffle on, fix a single shuffled arrangement now (the clicked entry first)
  // so the background can walk it forward/back consistently — same as surah shuffle.
  let list = resolved;
  if (state.shuffle) {
    const rest = resolved.filter((_, i) => i !== startAt);
    for (let i = rest.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    list = [resolved[startAt], ...rest];
    startAt = 0;
  }
  const it = list[startAt];
  // Tapping the favorite that's ALREADY the active source should continue from where
  // it stopped, not restart from 0 — same behavior as re-selecting a surah/upload
  // elsewhere (see play()). Only when something is loaded/playing and not errored.
  if (it.reciterId === state.reciterId && String(it.surahNum) === state.surahNum
      && !state.isLive && state.status !== 'error' && (state.playing || state.status === 'ready' || state.duration)) {
    // Still enter playlist mode (without restarting this track), so the LIST — not
    // the next surah — continues when it ends.
    sendCmd('adoptPlaylist', { playlist: list, index: startAt, listId: id, ...settingsPayload() });
    state.listId = id;
    if (!state.playing) sendCmd('resume');   // paused -> pick up where we left off
    state.hasPlayed = true;
    go('player');                            // already playing -> just open the player
    return;
  }
  state.reciterId = it.reciterId; state.surahNum = String(it.surahNum);
  state.elapsed = 0; state.duration = 0; state.curAyahKey = null; state.playing = true;
  state.isLive = false; state.lastRadio = false;
  state.status = 'loading'; state.hasPlayed = true;
  savePersisted();
  state.listId = id;
  sendSourceCmd('playPlaylist', { playlist: list, index: startAt, listId: id, ...settingsPayload() });
  ensureVerses();
  go('player');
}

/* ----------------------------------------------------------------------------
 * Volume — the background owns the canonical value (it must survive the popup
 * closing and be reachable from the global shortcuts); we mirror it locally for
 * instant UI feedback and push changes with a lightly-throttled setVolume cmd.
 * -------------------------------------------------------------------------- */
let volSendTimer = null, volLastSent = 0;
function sendVolumeCmd(v) {
  // Dragging the slider fires many times a second; cap the message rate at ~12/s
  // with a trailing send so the final position always lands in the background.
  if (volSendTimer) { clearTimeout(volSendTimer); volSendTimer = null; }
  const now = Date.now();
  const fire = () => { volLastSent = Date.now(); sendCmd('setVolume', { value: v }); };
  if (now - volLastSent >= 80) fire();
  else volSendTimer = setTimeout(fire, 85 - (now - volLastSent));
}
function setVol(v) {
  v = Math.max(0, Math.min(1, Math.round(v * 100) / 100));
  if (v > 0) state.prevVolume = v;
  state.volume = v;
  sendVolumeCmd(v);
  patchVolume();
}
// Keyboard nudge (↑/↓ in the popup): step + a toast naming the new level, so the
// change is visible even on screens without the slider.
function nudgeVol(delta) { setVol(state.volume + delta); flash(L().volume + ' ' + Math.round(state.volume * 100) + '%'); }
function toggleMuteVol() {
  setVol(state.volume > 0 ? 0 : (state.prevVolume || 1));
  flash(state.volume === 0 ? L().mutedMsg : L().volume + ' ' + Math.round(state.volume * 100) + '%');
}
// The speaker icon tracks the level: muted / low / high.
function volIcon(w) { return state.volume === 0 ? ICON.volMute(w) : (state.volume < 0.5 ? ICON.volLow(w) : ICON.volHigh(w)); }
function patchVolume() {
  if (refs.volBtn) { refs.volBtn.innerHTML = ''; refs.volBtn.appendChild(svg(volIcon(19))); }
  const p = Math.round(state.volume * 100) + '%';
  if (refs.volFill) refs.volFill.style.width = p;
  if (refs.volKnob) refs.volKnob.style.left = p;
  if (refs.volPct) refs.volPct.textContent = p;
  if (refs.volSlider) { refs.volSlider.setAttribute('aria-valuenow', String(Math.round(state.volume * 100))); refs.volSlider.setAttribute('aria-valuetext', p); }
}

function togglePlay() {
  // After a load error the big button becomes a Retry control. Retry the source
  // this player actually shows: the live stream stays the live stream (play({})
  // would silently swap it for the last reciter recitation).
  if (state.status === 'error') { state.isLive ? playRadio() : play({}); return; }
  // While loading, the source isn't ready — sending 'toggle' would pause the
  // pending start and confuse the user. Ignore the tap (the spinner already shows
  // something is happening) rather than risk a restart.
  if (state.status === 'loading') return;
  // 'ready' or a known duration means a track is loaded — toggle play/pause.
  if (state.status === 'ready' || state.duration) sendCmd('toggle');
  else play({}); // first press with nothing loaded
}
function skip(delta) { if (state.status === 'error' || !state.duration) return; sendCmd('skip', { delta }); }
function seekTo(ratio) {
  // The offscreen ignores seeks before duration is known; tell the user instead of
  // silently doing nothing.
  if (state.status === 'error') return;
  if (!state.duration) { flash(L().seekWaitMsg); return; }
  sendCmd('seek', { ratio });
}
// Manual surah nav. Optimistically reset progress and flip to the player; the
// background loads the adjacent surah and broadcasts the truth.
function gotoSurah(dir) {
  state.elapsed = 0; state.duration = 0; state.curAyahKey = null; state.playing = true;
  state.isLive = false; state.lastRadio = false;
  state.status = 'loading';
  // Carry the track the user is LOOKING AT: a restarted background would otherwise
  // step from its own defaults (and jump to a different reciter).
  sendSourceCmd(dir > 0 ? 'nextSurah' : 'prevSurah', { reciterId: state.reciterId, surahNum: state.surahNum });
  if (state.screen !== 'player') go('player'); else { patchProgress(); renderPlayButton(); renderSeekEnabled(); patchAyahCard(); }
}

// The sleep timer lives in the background service worker (chrome.alarms), so it
// keeps running after the popup closes. We just hand it the chosen value; 0 = off,
// -1 = end of surah, >0 = minutes.
function applySleepTimer() {
  sendCmd('setSleep', { sleepMin: state.sleepMin });
}

/* ----------------------------------------------------------------------------
 * Screen builders (run once per screen change)
 * -------------------------------------------------------------------------- */
function appRoot() { return document.getElementById('app'); }

/* ----------------------------------------------------------------------------
 * Persistent bottom tab bar — Home / Browse / Playlists / My Telawat on every
 * primary AND detail screen (real app navigation, not nested back-flows). The
 * player and the pickers stay full-focus, and select mode hands the bottom edge
 * to the select bar. Detail screens light up their parent tab (e.g. a playlist's
 * detail keeps Playlists active), so you always know where you are.
 * -------------------------------------------------------------------------- */
const TAB_OF_SCREEN = { home: 'home', browse: 'browse', surahs: 'browse', playlists: 'playlists', playlistDetail: 'playlists', favorites: 'playlists', telawat: 'telawat', settings: 'none', radio: 'home' };
function tabBarVisible() { return !state.selectMode && TAB_OF_SCREEN[state.screen] !== undefined; }
function tabBarNode() {
  const c = T(), t = L();
  const active = TAB_OF_SCREEN[state.screen];
  const bar = el('div', `display:flex;gap:4px;padding:7px 10px calc(8px + env(safe-area-inset-bottom));border-top:1px solid ${c.line};background:${c.panel};box-shadow:0 -6px 18px -12px ${c.shadow};`);
  bar.classList.add('qfooternav');   // marker: buildScreen docks the mini-player above this
  const item = (key, icon, label, onClick) => {
    const on = active === key;
    const f = el('div', `flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:5px 2px 4px;border-radius:13px;cursor:pointer;color:${on ? c.accentText : c.sub};font-size:10.5px;font-weight:${on ? 700 : 600};`, { onClick: () => { if (!on) onClick(); } });
    f.classList.add('hoverable', 'qrow');
    // Active tab: a pill-shaped accent chip behind the icon (the moving highlight
    // of a real tab bar); inactive icons sit on nothing.
    const ic = el('div', `display:flex;align-items:center;justify-content:center;width:46px;height:30px;border-radius:15px;background:${on ? c.accentSoft : 'transparent'};transition:background-color .18s ease;`);
    ic.appendChild(svg(icon));
    f.appendChild(ic);
    f.appendChild(el('span', 'white-space:nowrap;letter-spacing:0.1px;', { text: label }));
    return f;
  };
  bar.appendChild(item('home', ICON.home(20), t.home || 'Home', () => go('home')));
  bar.appendChild(item('browse', ICON.books, t.browse, () => go('browse', { tab: 'reciters', search: '', browseCat: 'all' })));
  bar.appendChild(item('playlists', ICON.playlist(20), t.playlists, () => go('playlists')));
  bar.appendChild(item('telawat', ICON.upload(19), t.myTelawat, () => go('telawat')));
  return bar;
}

function buildScreen() {
  refs = {};
  const app = appRoot();
  const c = T(), t = L();
  app.style.background = c.bg;
  // Hover brightness: lighten on dark theme, gently darken on the (near-white)
  // light theme so the hover is visible either way.
  app.style.setProperty('--hoverAmt', state.theme === 'dark' ? '1.14' : '0.96');
  // Theme-following chrome: scrollbar thumb + the keyboard focus ring colour
  // (consumed by the .qscroll / :focus-visible rules in popup.html).
  app.style.setProperty('--scrollThumb', state.theme === 'dark' ? '#33433f' : '#c9d1c8');
  app.style.setProperty('--focusRing', c.accent);
  app.dir = t.rtl ? 'rtl' : 'ltr';
  // Screen readers pick their voice from <html lang>.
  if (document.documentElement) document.documentElement.lang = APP_LANG_CODES[state.appLang] || 'en';
  // theme-boot.js paints this colour before popup.js even runs, so a light-theme
  // user no longer sees the dark default flash on every open.
  try { localStorage.setItem('quranifyBootBg', c.bg); } catch (_) {}
  app.innerHTML = '';

  // A screen-change transition class is applied only when navigation set a direction
  // hint (via go()). Snapshot-driven rebuilds and theme flips call buildScreen()
  // directly with no hint, so they don't animate — only real navigation does.
  app.classList.remove('qscreen-fwd', 'qscreen-back', 'qthemefade');
  const navDir = state._navDir; state._navDir = null;
  if (navDir) app.classList.add(navDir === 'back' ? 'qscreen-back' : 'qscreen-fwd');
  // A theme/accent/language change rebuilds in place — cross-fade the new paint
  // instead of snapping (only when no directional transition is running).
  else if (state._fadeBuild) app.classList.add('qthemefade');
  state._fadeBuild = false;

  let node;
  if (state.screen === 'browse') node = browseScreen();
  else if (state.screen === 'pickSurah') node = pickSurahScreen();
  else if (state.screen === 'pickReciter') node = pickReciterScreen();
  else if (state.screen === 'player') node = playerScreen();
  else if (state.screen === 'surahs') node = surahsScreen();
  else if (state.screen === 'favorites') node = (state.openPlaylist = FAVORITES_ID, playlistDetailScreen());
  else if (state.screen === 'playlists') node = playlistsScreen();
  else if (state.screen === 'playlistDetail') node = playlistDetailScreen();
  else if (state.screen === 'telawat') node = telawatScreen();
  else if (state.screen === 'settings') node = settingsScreen();
  else if (state.screen === 'radio') node = radioScreen();
  else node = homeScreen();
  app.appendChild(node);

  // Persistent tab bar on every primary + detail screen (see tabBarNode). Appended
  // before the mini-player logic so the bar below can dock right above it.
  if (tabBarVisible()) node.appendChild(tabBarNode());

  // Mini-player: a persistent now-playing bar docked above the tab bar (tagged
  // .qfooternav) — or at the very bottom on tabless screens. The player screen
  // shows its own full transport, so it's skipped there (miniPlayerVisible()).
  refs.miniBtn = null; refs.miniFill = null; refs.miniAvatar = null; refs.miniTitle = null; refs.miniSub = null;
  if (miniPlayerVisible()) {
    const bar = miniPlayerBar();
    const footer = node.querySelector('.qfooternav');
    if (footer) node.insertBefore(bar, footer);
    else node.appendChild(bar);
  }

  // toast layer (persistent across patches) — a polite live region, so confirmations,
  // errors and volume changes are announced by screen readers too.
  const toast = el('div', '', { role: 'status', 'aria-live': 'polite' });
  toast.id = 'toast';
  app.appendChild(toast);
  refs.toast = toast;
  patchToast();
}

// r is a raw RECITERS entry; colorIdx selects the avatar colour. By DEFAULT tapping a
// reciter opens the surah picker FOR that reciter (choose a surah, then play) — picking
// "Sheikh X reciting Al-Kahf" in two clear steps; a trailing chevron signals "opens a
// list". When `onTap` is given (the reciter PICKER, where the surah is already chosen)
// the tap plays directly and the trailing glyph becomes a play icon instead.
// `unavailable`: this reciter has no audio for the picker's surah (catalog.js) —
// dimmed and inert like the surah picker's gap rows.
function reciterRowNode(r, colorIdx, big, onTap, addEntry, unavailable) {
  // One row style across every list: 40px lead, 14.5/600 title, 34px trailing zone.
  const c = T(), size = 40, fs = 14;
  if (unavailable) addEntry = null;
  // In multi-select mode an addable row toggles selection on tap instead of playing.
  const selecting = state.selectMode && addEntry;
  const selected = selecting && state.selKeys.indexOf(entryKey(addEntry)) >= 0;
  const tap = unavailable ? (() => flash(L().notAvailable)) : selecting ? (() => toggleSelectEntry(addEntry)) : (onTap ? (() => onTap(r)) : (() => goPickSurah(r.id)));
  const row = el('div', `display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:4px;border-radius:13px;cursor:${unavailable ? 'default' : 'pointer'};background:${selected ? c.accentSoft : (r.id === state.reciterId ? c.accentSoft : 'transparent')};${unavailable ? 'opacity:0.45;' : ''}`, { onClick: tap });
  if (unavailable) row.setAttribute('aria-disabled', 'true');
  else row.classList.add('hoverable', 'qrow');
  row.appendChild(avatarArtNode(colorIdx, size, fs, reciterInitialsFor(r)));
  row.appendChild(el('div', `flex:1;min-width:0;font-size:14.5px;font-weight:600;color:${c.text};`, { text: reciterLabel(r) }));
  if (unavailable) { row.appendChild(el('div', `flex:none;font-size:11.5px;font-weight:600;color:${c.faint};`, { text: L().unavailableShort })); return row; }
  if (selecting) { row.appendChild(checkboxNode(selected)); return row; }
  // Addable rows (a concrete reciter+surah) get a small "+" before the play/chevron.
  if (addEntry) row.appendChild(addEntryButton(addEntry));
  const trail = el('div', `width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex:none;color:${onTap ? c.accent : c.faint};`);
  // The active reciter's row shows the now-playing bars; otherwise a play icon
  // when tapping plays now (reciter picker) or a forward chevron when it opens
  // the surah list. ICON.back flipped (flip=true in LTR) points right; RTL leaves it left.
  if (r.id === state.reciterId && !isLocalId(state.reciterId)) trail.appendChild(nowPlayingGlyph());
  else trail.appendChild(svg(onTap ? ICON.playFill(15) : ICON.back(!L().rtl)));
  row.appendChild(trail);
  return row;
}
// A "+" button that opens the add-to-playlist picker for a single concrete entry.
function addEntryButton(entry) {
  const c = T();
  const b = el('div', `width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;color:${c.sub};`, { title: L().tipAddToPlaylist, onClick: (e) => { e.stopPropagation(); addToPlaylistSheet([entry]); } });
  b.classList.add('hoverable', 'qact'); b.appendChild(svg(ICON.addToPlaylist(20)));
  return b;
}
// Square checkbox used by multi-select rows.
function checkboxNode(on) {
  const c = T();
  const box = el('div', `width:26px;height:26px;border-radius:8px;display:flex;align-items:center;justify-content:center;flex:none;border:1.8px solid ${on ? c.accent : c.line2};background:${on ? c.accent : 'transparent'};`);
  if (on) box.appendChild(svg(ICON.check('#fff')));
  return box;
}
// onPlay (optional): overrides the tap action. The surah PICKER passes one to play
// {pickedReciter, surahNum} directly. With no override (browse Surahs tab, all-surahs
// list, recents) a tap opens the RECITER picker for this surah — the mirror of the
// reciter→surah flow, so "I want <surah> by some reciter" is also two clear steps.
// `unavailable`: the picker's reciter has no audio for this surah (catalog.js) —
// the row is dimmed and inert (a tap explains why) instead of offering a choice
// that can only end in an error; it can't be selected or added to a playlist.
function surahRowNode(ch, onPlay, addEntry, unavailable) {
  const c = T();
  if (unavailable) addEntry = null;
  const selecting = state.selectMode && addEntry;
  const selected = selecting && state.selKeys.indexOf(entryKey(addEntry)) >= 0;
  const onTap = unavailable ? (() => flash(L().notAvailable)) : selecting ? (() => toggleSelectEntry(addEntry)) : (onPlay ? (() => onPlay(ch)) : (() => goPickReciter(ch.num)));
  const row = el('div', `display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:4px;border-radius:13px;cursor:${unavailable ? 'default' : 'pointer'};background:${selected ? c.accentSoft : 'transparent'};${unavailable ? 'opacity:0.45;' : ''}`, { onClick: onTap });
  if (unavailable) row.setAttribute('aria-disabled', 'true');
  else row.classList.add('hoverable', 'qrow');
  row.appendChild(surahMedallion(ch.num, 40));
  const mid = el('div', 'flex:1;min-width:0;');
  mid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};`, { text: chapterName(ch) }));
  mid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;`, { text: unavailable ? L().unavailableShort : L().ayahsLabel(ch.ayahs) }));
  row.appendChild(mid);
  if (selecting) { row.appendChild(checkboxNode(selected)); return row; }
  // Right-side Arabic name is redundant when the title is already shown in Arabic.
  if (state.appLang !== 'Arabic') row.appendChild(el('div', `font-family:'Amiri Quran','Amiri',serif;font-size:21px;color:${c.accentText};flex:none;`, { text: ch.arabic, lang: 'ar' }));
  if (addEntry) row.appendChild(addEntryButton(addEntry));
  return row;
}

// Card for the live radio (the last station chosen). Red broadcast avatar + station name + a
// pulsing "live" dot, and an "All stations" link along the bottom. Reused both as
// a standalone home entry and as the "Last Played" card when the radio was the
// last thing played. `opts.lastPlayed` tints it like the last-played card.
function radioCardNode(opts) {
  const c = T(), t = L();
  const o = opts || {};
  // As the hero card it carries the same khatam-lattice texture as the recitation
  // hero, tinted the radio's broadcast red.
  const bg = o.lastPlayed ? `${geoTileBg('#c0473c' + (state.theme === 'dark' ? '22' : '18'))}, ${heroGradient()}` : c.panel2;
  const pad = o.lastPlayed ? 14 : 12, rad = o.lastPlayed ? 18 : 16;
  // As the hero it carries hero elevation; as the discovery card it sits a level
  // lower than the Last Played hero, so home has ONE clear loudest element.
  const card = el('div', `position:relative;overflow:hidden;display:flex;flex-direction:column;padding:${pad}px;border-radius:${rad}px;background:${bg};border:1px solid ${c.line2};box-shadow:${cardShadow(o.lastPlayed ? 1.2 : 0.6)};cursor:pointer;`, { onClick: o.lastPlayed ? openLastPlayed : () => playRadio() });
  card.classList.add('hoverable');
  // As the hero (last-played) card it carries the same corner ornament as the
  // recitation hero, tinted the radio's broadcast red.
  if (o.lastPlayed) card.appendChild(heroOrnament('#c0473c'));
  const avS = o.lastPlayed ? 50 : 44;
  const av = el('div', `width:${avS}px;height:${avS}px;border-radius:${o.lastPlayed ? 13 : 11}px;background:#c0473c;display:flex;align-items:center;justify-content:center;color:#fff;flex:none;`); av.appendChild(svg(ICON.radio(o.lastPlayed ? 24 : 22)));
  const mid = el('div', 'flex:1;min-width:0;');
  // Title line (the NEW badge was retired once the radio stopped being new —
  // the pulsing live dot below already marks it as special).
  const titleRow = el('div', 'display:flex;align-items:center;gap:8px;min-width:0;');
  titleRow.appendChild(el('div', `font-size:${o.lastPlayed ? 16 : 13.5}px;font-weight:${o.lastPlayed ? 700 : 600};color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;`, { text: stationLabel() }));
  mid.appendChild(titleRow);
  // Sub line: a pulsing red dot + "Live broadcast" (small).
  const subRow = el('div', 'display:flex;align-items:center;gap:6px;margin-top:3px;');
  subRow.appendChild(el('span', 'width:7px;height:7px;border-radius:50%;background:#e0483b;flex:none;animation:qpulse 1.4s ease-in-out infinite;'));
  subRow.appendChild(el('span', `font-size:11.5px;color:${c.sub};`, { text: t.radioSub }));
  mid.appendChild(subRow);
  // Button: as the last-played card it toggles play/pause in place (does NOT open
  // the player); as the standalone discovery card it just starts the stream.
  const btn = el('div', `width:40px;height:40px;border-radius:50%;background:${c.accent};display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;box-shadow:0 4px 12px -3px ${c.glow};`,
    o.lastPlayed ? { onClick: toggleLastPlayed } : { onClick: () => playRadio() });
  btn.classList.add('hoverable');
  // The last-played card's button reflects live play/pause state (via renderHomeBtn);
  // the standalone discovery card's button is always a static "play" to start radio.
  if (o.lastPlayed) { refs.homeBtn = btn; renderHomeBtn(); }
  else { btn.appendChild(svg(ICON.playWhite(16))); btn.setAttribute('aria-label', t.aPlay); }
  const row = el('div', 'display:flex;align-items:center;gap:12px;');
  row.appendChild(av); row.appendChild(mid); row.appendChild(btn);
  card.appendChild(row);
  // "All stations": the card itself plays the last station, so without this the
  // most visible radio entry on home never led to the other stations.
  const all = el('div', `position:relative;display:flex;align-items:center;gap:6px;margin-top:${pad - 2}px;padding-top:${pad - 4}px;border-top:1px solid ${c.line2};font-size:12.5px;font-weight:600;color:${c.accentText};cursor:pointer;`, { onClick: () => go('radio') });
  all.appendChild(el('span', 'flex:none;', { text: t.allStations }));
  if (!state.stationsSeen) all.appendChild(newBadge());
  all.appendChild(el('span', 'flex:1;'));
  const chev = svg(ICON.back(!t.rtl)); chev.setAttribute('width', '16'); chev.setAttribute('height', '16');
  all.appendChild(chev);
  card.appendChild(all);
  refs.radioAllLink = all;
  return card;
}

// The station list: broadcast stations, 24/7 reciter streams, then tafsir and
// translation. Opened from home's Radio tile and the live player's chip; a tap
// plays the station and opens the player.
const STATION_GROUPS = [['stations', 'radioGroupStations'], ['reciters', 'radioGroupReciters'], ['tafsir', 'radioGroupTafsir']];
function radioScreen() {
  const t = L();
  if (!state.stationsSeen) { state.stationsSeen = true; savePersisted(); }   // retires the NEW badges
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(headerSimple(t.radioSection, () => go('home')));
  const scroll = el('div', 'flex:1;overflow-y:auto;padding:4px 18px 12px;'); scroll.className = 'qscroll qfademask qstagger';
  STATION_GROUPS.forEach(([group, key], gi) => {
    const list = STATIONS.filter((s) => s.group === group);
    if (!list.length) return;
    scroll.appendChild(catHeading(t[key], gi ? '18px 0 6px' : '12px 0 6px'));
    list.forEach((st) => scroll.appendChild(stationRowNode(st)));
  });
  root.appendChild(scroll);
  return root;
}
function stationRowNode(st) {
  const c = T(), t = L();
  const onAir = state.isLive && currentStation().id === st.id;
  const row = el('div', `display:flex;align-items:center;gap:12px;padding:9px 12px;margin-bottom:4px;border-radius:13px;cursor:pointer;background:${onAir ? c.accentSoft : 'transparent'};`, { onClick: () => playRadio(st.id) });
  row.classList.add('hoverable', 'qrow');
  // A reciter's stream wears that reciter's avatar art (with a small red live dot);
  // other stations get the red broadcast tile the radio uses everywhere else.
  let av;
  if (st.reciter != null && reciterExistsId(st.reciter)) {
    av = el('div', 'position:relative;flex:none;');
    av.appendChild(avatarArtNode(reciterIndex(st.reciter), 40, 14, reciterInitialsFor(reciterById(st.reciter))));
    av.appendChild(el('span', `position:absolute;bottom:-1px;inset-inline-end:-1px;width:11px;height:11px;border-radius:50%;background:#e0483b;border:2px solid ${c.bg};`));
  } else {
    av = el('div', 'width:40px;height:40px;border-radius:11px;background:#c0473c;display:flex;align-items:center;justify-content:center;color:#fff;flex:none;');
    av.appendChild(svg(ICON.radio(20)));
  }
  row.appendChild(av);
  row.appendChild(el('div', `flex:1;min-width:0;font-size:14.5px;font-weight:600;color:${c.text};`, { text: stationLabel(st) }));
  const trail = el('div', `width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex:none;color:${c.accent};`);
  trail.appendChild(onAir ? nowPlayingGlyph() : svg(ICON.playFill(15)));
  row.appendChild(trail);
  return row;
}

// A small red NEW / جديد pill, for the radio entries until the stations list has
// been opened once (state.stationsSeen).
function newBadge() {
  return el('span', 'flex:none;padding:2px 7px;border-radius:10px;background:#e0483b;color:#fff;font-size:10.5px;font-weight:800;letter-spacing:0.4px;line-height:1.45;', { text: L().radioBadge });
}

// A single shortcut tile: icon chip + label side by side, on a soft card (one
// compact row on home — the old tall tiles took a third of the first screen).
// `tint` is an optional colour for the icon chip (defaults to the theme accent).
function quickTile(icon, label, onClick, tint) {
  const c = T();
  const tile = el('div', `flex:1;min-width:0;display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:14px;background:${c.panel2};border:1px solid ${c.line2};box-shadow:${cardShadow(0.5)};cursor:pointer;`, { onClick });
  tile.classList.add('hoverable', 'qrow');
  const chip = el('div', `width:32px;height:32px;border-radius:10px;display:flex;align-items:center;justify-content:center;background:${tint ? (tint + '22') : c.accentSoft};color:${tint || c.accentText};flex:none;`);
  chip.appendChild(svg(icon));
  tile.appendChild(chip);
  tile.appendChild(el('div', `flex:1;min-width:0;font-size:13.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: label }));
  return tile;
}
// One row of the destinations the tab bar DOESN'T carry (Browse and My Telawat
// moved into the persistent tabs, so the old 2×2 grid decluttered to Radio +
// Favorites — everything on home is now one tap, nothing twice).
function homeQuickActions() {
  const t = L();
  const row = el('div', 'display:flex;gap:10px;');
  const radioTile = quickTile(ICON.radio(18), t.radioSection, () => go('radio'), '#c0473c');
  if (!state.stationsSeen) {
    // On the tile's top corner, so it never squeezes the label in the half-width tile.
    radioTile.style.position = 'relative';
    const b = newBadge(); b.style.cssText += `position:absolute;top:-8px;inset-inline-end:10px;box-shadow:0 2px 6px -1px rgba(0,0,0,0.35);`;
    radioTile.appendChild(b);
  }
  row.appendChild(radioTile);
  row.appendChild(quickTile(ICON.heart(18), t.favorites, () => go('favorites')));
  return row;
}

/* ----------------------------------------------------------------------------
 * Friday Surah Al-Kahf card — reading Al-Kahf on Jumu'ah is an established
 * Sunnah, so on Fridays home offers it as a one-tap play with the user's own
 * reciter. Dismissible per-Friday: the X hides it for that day only, and it
 * returns the following week (kahfDismissedOn stores the dismissal's day key).
 * -------------------------------------------------------------------------- */
function fridayKahfVisible() {
  if (new Date().getDay() !== 5) return false;   // 5 = Friday
  return state.kahfDismissedOn !== streakDayKey(0);
}
// Play Al-Kahf with the reciter the user already listens to (falling back to
// the default when the current source is a local upload, which has no catalog).
function playKahf() {
  // 7 = the app's default reciter — also used when the current one has no Al-Kahf.
  const rid = isLocalId(state.reciterId) || !surahAvailable(state.reciterId, 18) ? 7 : state.reciterId;
  play({ reciterId: rid, surahNum: '18' });
}
function fridayKahfNode() {
  const c = T(), t = L();
  const ch = chapterByNum('18') || { num: '18', name: 'Al-Kahf', arabic: 'الكهف' };
  const card = el('div', `position:relative;overflow:hidden;display:flex;align-items:center;gap:12px;margin:0 0 8px;padding:12px 13px;border-radius:16px;background:${geoTileBg()}, ${heroGradient()};border:1px solid ${c.line2};box-shadow:${cardShadow()};cursor:pointer;`, { onClick: playKahf });
  card.classList.add('hoverable');
  card.appendChild(heroOrnament(c.accentText));
  card.appendChild(surahMedallion(18, 44));
  const mid = el('div', 'flex:1;min-width:0;');
  const titleRow = el('div', 'display:flex;align-items:center;gap:8px;min-width:0;');
  titleRow.appendChild(el('div', `font-size:14.5px;font-weight:700;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;`, { text: t.surahLabel(chapterName(ch)) }));
  titleRow.appendChild(el('span', `flex:none;padding:2px 8px;border-radius:20px;background:${c.accent};color:#fff;font-size:10.5px;font-weight:700;letter-spacing:0.4px;`, { text: t.kahfBadge }));
  mid.appendChild(titleRow);
  mid.appendChild(el('div', `font-size:11.5px;color:${c.sub};margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: t.kahfSub }));
  card.appendChild(mid);
  const btn = el('div', `width:40px;height:40px;border-radius:50%;background:${c.accent};display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;box-shadow:0 4px 12px -3px ${c.glow};`, { onClick: playKahf, 'aria-label': t.aPlay });
  btn.classList.add('hoverable', 'qplay');
  btn.appendChild(svg(ICON.playWhite(15)));
  card.appendChild(btn);
  // Dismiss for THIS Friday only — removes the card in place, no rebuild.
  const x = el('div', `width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;color:${c.faint};`, { title: t.kahfHide, onClick: () => { state.kahfDismissedOn = streakDayKey(0); savePersisted(); card.remove(); } });
  x.classList.add('hoverable');
  x.appendChild(svg(ICON.close));
  card.appendChild(x);
  return card;
}

/* ----------------------------------------------------------------------------
 * Listening streak. Data: seconds listened per local day, tracked by the
 * BACKGROUND (audio plays with the popup closed) and persisted in
 * chrome.storage.local — survives browser restarts, laptop sleep and extension
 * updates. A day "counts" once STREAK_GOAL_SEC of real listening accumulated.
 * UI: a slim misbaha-bead strip on home (last 7 days + streak count with a soft
 * glow that grows with the streak) that opens a sheet with a 12-week grid of
 * 8-point stars filling by minutes listened. Deliberately quiet: no nags, no
 * broken-streak guilt — a missed day is just an unlit bead.
 * -------------------------------------------------------------------------- */
const STREAK_GOAL_SEC = 300;   // 5 minutes of listening lights a day
function streakDayKey(offsetDays) {
  const d = new Date(); d.setDate(d.getDate() + (offsetDays || 0));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function listenSec(key) { const m = state.listenDays; return m && typeof m[key] === 'number' ? m[key] : 0; }
function dayCounted(key) { return listenSec(key) >= STREAK_GOAL_SEC; }
// Consecutive counted days ending today — or ending yesterday while today's goal
// isn't reached YET (mid-day the streak isn't "broken"; the today bead shows the
// in-progress fill instead).
function currentStreak() {
  const start = dayCounted(streakDayKey(0)) ? 0 : -1;
  let n = 0;
  while (dayCounted(streakDayKey(start - n))) n++;
  return n;
}
function parseDayKey(k) { const p = k.split('-'); return Date.UTC(+p[0], +p[1] - 1, +p[2]); }
function longestStreak() {
  const m = state.listenDays || {};
  const keys = Object.keys(m).filter((k) => m[k] >= STREAK_GOAL_SEC).sort();
  let best = 0, run = 0, prevTs = null;
  keys.forEach((k) => {
    const ts = parseDayKey(k);
    run = (prevTs !== null && ts - prevTs === 86400000) ? run + 1 : 1;
    prevTs = ts; if (run > best) best = run;
  });
  return best;
}
function totalListenSec() { const m = state.listenDays || {}; return Object.keys(m).reduce((s, k) => s + m[k], 0); }
// "3h 12m" style duration with localized unit letters.
function fmtDur(sec) {
  const t = L();
  // Round to whole minutes FIRST, then split — rounding the remainder alone
  // produced "1h 60m" for 7170 s.
  const totalMin = Math.round(Math.max(0, sec) / 60);
  const h = Math.floor(totalMin / 60), m = totalMin % 60;
  return h ? h + t.hourShort + ' ' + m + t.minShort : m + t.minShort;
}
// Pull the log from the background. Throttled so the applySnapshot call while
// playing on home refreshes today's bead about every 10s, not per timeupdate.
let listenLogFetchedAt = 0;
function refreshListenLog(force) {
  if (!hasRuntime) return;
  const now = Date.now();
  if (!force && now - listenLogFetchedAt < 10000) return;
  listenLogFetchedAt = now;
  chrome.runtime.sendMessage({ to: 'bg', cmd: 'getListenLog' }, (r) => {
    if (chrome.runtime.lastError || !r || !r.days) return;
    state.listenDays = r.days;
    patchStreakStrip();
    maybeCelebrateStreak();
    patchRateCard();   // the rate-us card waits for this log (engagement gate)
  });
}
// One understated toast per milestone, ever (persisted). Just the plain count.
const STREAK_MILESTONES = [7, 30, 100, 365];
function maybeCelebrateStreak() {
  const cur = currentStreak();
  const hit = STREAK_MILESTONES.filter((n) => n <= cur).pop() || 0;
  if (hit && hit > (state.streakCelebrated || 0)) {
    state.streakCelebrated = hit; savePersisted();
    flash(L().streakCount(hit));
  }
}
function todaySubline() {
  const t = L();
  const sec = listenSec(streakDayKey(0)), m = Math.floor(sec / 60);
  return sec >= STREAK_GOAL_SEC ? t.todayMinutes(m) : t.todayProgress(m);
}
// One day-bead: solid + glow once counted, a conic progress fill toward the 5-min
// goal otherwise. Today is ringed, and pulses while audio is playing right now.
function streakBeadNode(off) {
  const c = T();
  const sec = listenSec(streakDayKey(off)), frac = Math.min(1, sec / STREAK_GOAL_SEC);
  const done = frac >= 1, today = off === 0;
  const b = el('div', 'position:relative;width:12px;height:12px;border-radius:50%;flex:none;');
  if (done) { b.style.background = c.accent; b.style.boxShadow = `0 0 7px ${c.glow}`; }
  else if (frac > 0) { b.style.background = `conic-gradient(${c.accent} ${(frac * 360).toFixed(0)}deg, ${c.track} 0deg)`; }
  else { b.style.background = c.track; b.style.opacity = '0.55'; }
  if (today) {
    b.style.outline = `1.6px solid ${done ? c.accent : c.accentText}`;
    b.style.outlineOffset = '1.5px';
    if (state.playing) b.style.animation = 'qpulse 1.6s ease-in-out infinite';
  }
  return b;
}
// The 7 beads threaded on a string (chronological left→right even in RTL — the
// container forces LTR so "today" is always the ringed rightmost bead).
function fillStreakBeads(container) {
  const c = T();
  container.innerHTML = '';
  container.appendChild(el('div', `position:absolute;left:2px;right:2px;top:50%;height:1.6px;background:${c.line2};transform:translateY(-50%);`));
  for (let i = -6; i <= 0; i++) container.appendChild(streakBeadNode(i));
}
function streakStripNode() {
  const c = T(), t = L();
  const strip = el('div', `display:flex;align-items:center;gap:12px;padding:11px 14px;margin:2px 0 6px;border-radius:15px;background:${c.panel2};border:1px solid ${c.line2};box-shadow:${cardShadow(0.4)};cursor:pointer;`, { onClick: openStreakSheet, title: t.streakTitle });
  strip.classList.add('hoverable', 'qrow');
  const beads = el('div', 'position:relative;display:flex;align-items:center;gap:8px;direction:ltr;flex:none;');
  fillStreakBeads(beads);
  strip.appendChild(beads);
  const mid = el('div', 'flex:1;min-width:0;');
  const n = currentStreak();
  const label = el('div', `font-size:13.5px;font-weight:700;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: n > 0 ? t.streakCount(n) : t.streakStart });
  // The "noor": a soft accent glow behind the count that grows with the streak.
  label.style.textShadow = n > 0 ? `0 0 ${Math.min(6 + n, 18)}px ${c.glow}` : 'none';
  const sub = el('div', `font-size:11.5px;color:${c.faint};margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: todaySubline() });
  mid.appendChild(label); mid.appendChild(sub);
  strip.appendChild(mid);
  const chev = el('div', `display:flex;align-items:center;color:${c.faint};flex:none;`);
  chev.appendChild(svg(ICON.chevron(15, t.rtl)));
  strip.appendChild(chev);
  refs.streakBeads = beads; refs.streakLabel = label; refs.streakSub = sub;
  return strip;
}
function patchStreakStrip() {
  if (!refs.streakBeads) return;
  const t = L(), n = currentStreak();
  fillStreakBeads(refs.streakBeads);
  if (refs.streakLabel) {
    refs.streakLabel.textContent = n > 0 ? t.streakCount(n) : t.streakStart;
    refs.streakLabel.style.textShadow = n > 0 ? `0 0 ${Math.min(6 + n, 18)}px ${T().glow}` : 'none';
  }
  if (refs.streakSub) refs.streakSub.textContent = todaySubline();
}
// The detail sheet: current/longest/total stats + a 12-week grid of tiny 8-point
// stars (columns = weeks, rows = weekdays, today in the last column) whose fill
// deepens with minutes listened — the app's Islamic-geometry take on a
// contribution graph.
function starCellNode(off) {
  const c = T();
  const key = streakDayKey(off), sec = listenSec(key);
  const lvl = sec <= 0 ? 0 : sec < STREAK_GOAL_SEC ? 1 : sec < 1200 ? 2 : sec < 3600 ? 3 : 4;
  // Level is encoded twice so it reads at a glance: discrete colour steps (dark
  // theme brightens past the accent toward accentText2; light theme deepens from
  // a pale wash to the full accent) AND star size — empty days shrink to a faint
  // dot while heavy days fill the whole cell and glow.
  // Blends are computed here rather than with CSS color-mix(), which needs Chrome
  // 111 — the extension itself runs on 109+ (the last Chrome for Windows 7/8.1).
  const ramp = state.theme === 'dark'
    ? [c.track, mixHex(c.accent, c.panel, 0.6), c.accent, c.accentText, c.accentText2]
    : [c.track, mixHex(c.accent, '#ffffff', 0.35), mixHex(c.accent, '#ffffff', 0.6), mixHex(c.accent, '#ffffff', 0.85), c.accent];
  const scale = [0.28, 0.58, 0.72, 0.86, 1][lvl];
  const cell = el('div', `width:18px;height:18px;flex:none;color:${ramp[lvl]};opacity:${lvl ? 1 : 0.5};${lvl === 4 ? `filter:drop-shadow(0 0 4px ${c.glow});` : ''}`, { title: key + ' · ' + fmtDur(sec) });
  // viewBox cropped to the star's bounds (it spans ~15.6 of units 4-20) so at
  // scale 1 the star truly fills the cell instead of floating in icon padding.
  cell.innerHTML = `<svg viewBox="4 4 16 16" width="18" height="18" style="display:block;"><g fill="currentColor" transform="translate(12 12) scale(${scale}) translate(-12 -12)"><rect x="6.5" y="6.5" width="11" height="11"/><rect x="6.5" y="6.5" width="11" height="11" transform="rotate(45 12 12)"/></g></svg>`;
  return cell;
}
function openStreakSheet() {
  const c = T(), t = L();
  const app = appRoot();
  closeModalSheet();
  const overlay = el('div', 'position:absolute;inset:0;background:rgba(5,15,10,0.5);display:flex;align-items:flex-end;z-index:21;animation:qfade .15s ease;', { onClick: closeModalSheet, tabbable: false });
  overlay.classList.add('qdim');
  const sheet = el('div', `width:100%;background:${c.panel};border-radius:20px 20px 0 0;padding:20px 18px 22px;box-shadow:0 -8px 30px rgba(0,0,0,0.4);`, { onClick: (e) => e.stopPropagation(), tabbable: false });
  sheet.classList.add('qsheet');
  sheet.appendChild(el('div', `width:38px;height:4px;border-radius:4px;background:${c.line2};margin:0 auto 16px;`));
  sheet.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};`, { text: t.streakTitle }));

  const stats = el('div', 'display:flex;gap:8px;margin-top:14px;');
  const statCell = (value, labelTxt) => {
    const cell = el('div', `flex:1;padding:11px 6px 10px;border-radius:12px;background:${c.chipBg};border:1px solid ${c.line2};text-align:center;`);
    cell.appendChild(el('div', `font-size:14.5px;font-weight:700;color:${c.accentText};white-space:nowrap;`, { text: value }));
    cell.appendChild(el('div', `font-size:10.5px;color:${c.faint};margin-top:2px;white-space:nowrap;`, { text: labelTxt }));
    return cell;
  };
  stats.appendChild(statCell(t.streakDays(currentStreak()), t.streakCurrent));
  stats.appendChild(statCell(t.streakDays(longestStreak()), t.streakLongest));
  stats.appendChild(statCell(fmtDur(totalListenSec()), t.streakTotal));
  sheet.appendChild(stats);

  // Weekday-aligned columns: the sequence starts 11 weeks back on a Sunday, so
  // column-major fill puts each row on a fixed weekday and today lands last.
  const grid = el('div', 'display:flex;gap:4px;justify-content:center;margin-top:16px;direction:ltr;');
  const dow = new Date().getDay();            // 0 = Sunday
  const total = 77 + dow + 1;                 // 11 full weeks + the current partial one
  for (let w = 0; w < 12; w++) {
    const col = el('div', 'display:flex;flex-direction:column;gap:4px;');
    for (let d = 0; d < 7; d++) {
      const idx = w * 7 + d;
      if (idx >= total) break;
      col.appendChild(starCellNode(idx - (total - 1)));
    }
    grid.appendChild(col);
  }
  sheet.appendChild(grid);
  sheet.appendChild(el('div', `font-size:10.5px;color:${c.faint};text-align:center;margin-top:12px;`, { text: t.streakGoalNote }));

  overlay.appendChild(sheet); mountSheet(overlay, sheet, t.streakTitle, 'modalSheet');
}

/* ----------------------------------------------------------------------------
 * Rate-us card — a quiet, inline nudge on home:
 *   - shown once a listener is clearly engaged (3+ counted listening days AND
 *     1+ hour total, from the streak log) — never on first launch;
 *   - a passive card, never a modal, never interrupts playback;
 *   - each dismissal snoozes it 14 days; it comes back up to 5 times in all,
 *     and tapping Rate retires it for good;
 *   - one nudge at a time: skipped on Fridays while the Al-Kahf card shows.
 * The card fills a placeholder slot AFTER the listen log arrives (home builds
 * before the async fetch), via patchRateCard from refreshListenLog's callback.
 * -------------------------------------------------------------------------- */
const RATE_MIN_DAYS = 3, RATE_MIN_SEC = 3600, RATE_SNOOZE_MS = 14 * 86400000, RATE_MAX_DISMISS = 5;
function rateCardEligible() {
  if (state.rateDone || (state.rateDismissCount || 0) >= RATE_MAX_DISMISS) return false;
  if (state.rateSnoozedUntil && Date.now() < state.rateSnoozedUntil) return false;
  if (!state.listenDays) return false;                      // log not loaded yet
  const counted = Object.keys(state.listenDays).filter((k) => state.listenDays[k] >= STREAK_GOAL_SEC).length;
  return counted >= RATE_MIN_DAYS && totalListenSec() >= RATE_MIN_SEC;
}
// The Chrome Web Store listing's Reviews tab, by the PUBLISHED id. Building it
// from chrome.runtime.id only worked in store installs: an unpacked or
// side-loaded copy has a different id, and that link opened a dead store page.
// The full canonical path (slug + id + /reviews) also skips a redirect.
const CWS_ID = 'heagmjbabogideokhokpdlkdkbkdfffl';
const CWS_REVIEWS_URL = 'https://chromewebstore.google.com/detail/quranify-quran-player-rec/' + CWS_ID + '/reviews';
// Installed from Microsoft Edge Add-ons (its updates come from
// edge.microsoft.com), the runtime id IS that store's id; anywhere else the
// Chrome Web Store reviews page is the one to send people to.
function storeReviewUrl() {
  const rt = (typeof chrome !== 'undefined' && chrome.runtime) || {};
  let updateUrl = '';
  try { updateUrl = (rt.getManifest && rt.getManifest().update_url) || ''; } catch (_) {}
  if (rt.id && /(^|\.)edge\.microsoft\.com\//.test(updateUrl.replace(/^https?:\/\//, ''))) return 'https://microsoftedge.microsoft.com/addons/detail/' + rt.id;
  return CWS_REVIEWS_URL;
}
function openStoreReview() {
  const url = storeReviewUrl();
  try { if (chrome.tabs && chrome.tabs.create) { chrome.tabs.create({ url }); return; } } catch (_) {}
  try { window.open(url, '_blank'); } catch (_) {}
}
function rateCardNode() {
  const c = T(), t = L();
  const card = el('div', `display:flex;align-items:center;gap:12px;margin:22px 0 0;padding:12px 13px;border-radius:15px;background:${c.panel2};border:1px solid ${c.line2};box-shadow:${cardShadow(0.4)};`);
  card.classList.add('qcardrise');
  // The app's octagram as the card mark — same visual family as the medallions.
  const star = el('div', `width:38px;height:38px;border-radius:11px;background:${c.accentSoft};display:flex;align-items:center;justify-content:center;color:${c.accentText};flex:none;`);
  star.innerHTML = `<svg viewBox="0 0 24 24" width="19" height="19"><g fill="none" stroke="currentColor" stroke-width="1.8"><rect x="6.5" y="6.5" width="11" height="11"/><rect x="6.5" y="6.5" width="11" height="11" transform="rotate(45 12 12)"/></g></svg>`;
  card.appendChild(star);
  const mid = el('div', 'flex:1;min-width:0;');
  mid.appendChild(el('div', `font-size:13.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: t.rateTitle }));
  mid.appendChild(el('div', `font-size:11.5px;color:${c.sub};margin-top:2px;line-height:1.4;`, { text: t.rateSub }));
  card.appendChild(mid);
  const rate = el('div', `flex:none;padding:8px 15px;border-radius:20px;background:${c.accent};color:#fff;font-size:12.5px;font-weight:600;cursor:pointer;`, { text: t.rateBtn, onClick: () => {
    state.rateDone = true; savePersisted();
    openStoreReview();
    card.remove();
  }});
  rate.classList.add('hoverable');
  card.appendChild(rate);
  const x = el('div', `width:28px;height:28px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;color:${c.faint};`, { title: t.rateHide, onClick: () => {
    state.rateDismissCount = (state.rateDismissCount || 0) + 1;
    state.rateSnoozedUntil = Date.now() + RATE_SNOOZE_MS;
    savePersisted();
    card.remove();
  }});
  x.classList.add('hoverable');
  x.appendChild(svg(ICON.close));
  card.appendChild(x);
  return card;
}
// Fill/clear the home slot from the current eligibility. Safe to call anytime.
function patchRateCard() {
  const slot = refs.rateSlot; if (!slot) return;
  if (!rateCardEligible() || fridayKahfVisible()) { slot.innerHTML = ''; return; }
  if (!slot.childElementCount) slot.appendChild(rateCardNode());
}

function homeScreen() {
  const c = T(), t = L();
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');

  const head = el('div', 'display:flex;align-items:center;gap:12px;padding:18px 18px 14px;');
  head.appendChild(frag(APP_LOGO(42, 11)).firstChild);
  const ht = el('div', 'flex:1;');
  ht.appendChild(el('div', `font-size:20px;font-weight:800;color:${c.text};letter-spacing:-0.4px;`, { text: 'Quranify' }));
  ht.appendChild(el('div', `font-size:12.5px;color:${c.faint};margin-top:1px;`, { text: t.subtitle }));
  head.appendChild(ht);
  const gear = el('div', `width:34px;height:34px;border-radius:12px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};background:${c.chipBg};border:1px solid ${c.line2};`, { title: t.tipSettings, onClick: () => go('settings') }); gear.classList.add('hoverable'); gear.appendChild(svg(ICON.gear(20)));
  head.appendChild(gear);
  root.appendChild(head);

  // A real, full-width search bar (not a hidden icon). It LOOKS like an input and
  // names what it searches, so the search affordance is impossible to miss — tapping
  // anywhere on it opens the browse screen focused on its live search field.
  const searchWrap = el('div', 'padding:0 18px 6px;');
  const searchBar = el('div', `display:flex;align-items:center;gap:10px;height:42px;background:${c.panel2};border:1px solid ${c.line2};border-radius:12px;padding:0 14px;cursor:text;`, { onClick: () => go('browse', { tab: 'reciters', search: '', browseCat: 'all' }) });
  searchBar.classList.add('hoverable');
  searchBar.appendChild(svg(ICON.search(c.faint)));
  searchBar.appendChild(el('div', `flex:1;font-size:14.5px;color:${c.faint};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: t.searchBar }));
  searchWrap.appendChild(searchBar);
  root.appendChild(searchWrap);

  // Top padding ≥ the qfademask's 14px top fade zone, so the streak card (the
  // first child) sits fully below the fade instead of having its top edge
  // permanently dimmed — that dim read as a "shadow" cast by the search bar.
  const scroll = el('div', 'flex:1;overflow-y:auto;padding:14px 18px 8px;'); scroll.className = 'qscroll qfademask qstagger';
  const sectionHeading = (txt, mt) => catHeading(txt, mt); // same mushaf-style rule everywhere

  // Order: what you were listening to comes FIRST (it's why most people open the
  // popup), then the Friday Al-Kahf card, one compact row of shortcuts, the
  // streak strip, the radio card, and the reciter list.

  // The "Last Played" card reflects the LAST source the user started. If that was
  // the live radio, the card itself IS the radio — so we render only the radio
  // version here (no second card) to avoid showing two entries as "last played".
  const lastWasRadio = state.hasPlayed && state.lastRadio;

  // Before the first play this is a "Quick start" suggestion, not real history.
  const lpHeading = sectionHeading(state.hasPlayed ? t.lastPlayed : t.quickStart, '2px 0 10px');
  // Ref the LABEL, not the row: the row also holds the mushaf diamond + hairline,
  // and writing textContent on it wiped them (leaving unstyled black text).
  scroll.appendChild(lpHeading); refs.homeHeading = lpHeading.firstChild;

  if (lastWasRadio) {
    // Last-played card == the live radio.
    scroll.appendChild(radioCardNode({ lastPlayed: true }));
  } else {
    // Last played / quick-start card (live-updating reciter+surah, or a local upload).
    const lpLocal = isLocalId(state.reciterId);
    const lpU = lpLocal ? uploadById(state.reciterId) : null;
    const lp = el('div', `position:relative;overflow:hidden;display:flex;align-items:center;gap:12px;padding:14px;border-radius:18px;background:${geoTileBg()}, ${heroGradient()};border:1px solid ${c.line2};box-shadow:${cardShadow(1.2)};cursor:pointer;`, { onClick: openLastPlayed }); lp.classList.add('hoverable');
    lp.appendChild(heroOrnament(c.accentText));
    const lpAv = lpLocal
      ? el('div', `width:50px;height:50px;border-radius:13px;background:${c.panel2};display:flex;align-items:center;justify-content:center;color:${c.accentText};flex:none;`)
      : avatarArtNode(reciterIndex(state.reciterId), 50, 17, reciterInitials(), '13px');
    if (lpLocal) lpAv.appendChild(svg(ICON.upload(20)));
    const lpMid = el('div', 'flex:1;min-width:0;');
    const lpName = el('div', `font-size:16px;font-weight:700;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;letter-spacing:-0.2px;`, { text: lpLocal ? (lpU ? lpU.name : t.myTelawat) : reciterName() });
    const lpSurah = el('div', `font-size:13.5px;color:${c.sub};margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: lpLocal ? t.myTelawat : L().surahLabel(surahName()) });
    lpMid.appendChild(lpName); lpMid.appendChild(lpSurah);
    // The button toggles play/pause in place (it does NOT open the player — only
    // tapping the rest of the card does). el()'s onClick stops propagation for us.
    const lpBtn = el('div', `width:44px;height:44px;border-radius:50%;background:${c.accent};display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;box-shadow:0 4px 12px -3px ${c.glow};`, { onClick: toggleLastPlayed }); lpBtn.classList.add('hoverable');
    lp.appendChild(lpAv); lp.appendChild(lpMid); lp.appendChild(lpBtn);
    // Slim live progress line along the card's bottom edge — home mirrors playback
    // at a glance the way the mini bar does (width 0 when nothing is loaded).
    const lpTrack = el('div', 'position:absolute;left:0;right:0;bottom:0;height:3px;pointer-events:none;');
    const lpFill = el('div', `height:100%;background:${c.accent};width:${(state.duration ? Math.min(100, state.elapsed / state.duration * 100) : 0).toFixed(2)}%;transition:width .25s linear;`);
    lpTrack.appendChild(lpFill); lp.appendChild(lpTrack);
    refs.homeFill = lpFill;
    scroll.appendChild(lp);
    refs.homeAvatar = lpAv; refs.homeName = lpName; refs.homeSurah = lpSurah; refs.homeBtn = lpBtn;
    // Record which source this freshly-built card represents, so the next snapshot
    // patches in place instead of triggering a spurious rebuild (see patchHomeLastPlayed).
    homeCardReciterId = state.reciterId;
    renderHomeBtn();

  }

  // Friday-only: the Surah Al-Kahf suggestion card (see fridayKahfNode).
  if (fridayKahfVisible()) { const kahf = fridayKahfNode(); kahf.style.margin = '12px 0 0'; scroll.appendChild(kahf); }

  // Shortcuts the tab bar doesn't carry (Live radio, Favorites), as one compact row.
  const quick = homeQuickActions(); quick.style.marginTop = '12px';
  scroll.appendChild(quick);

  // Listening-streak strip (7 misbaha beads + streak count) — glanceable, one tap
  // to the full sheet. Forced fetch: the strip must be current the moment you
  // look at it, never a throttled-stale zero.
  const streak = streakStripNode(); streak.style.margin = '12px 0 0';
  scroll.appendChild(streak);
  refreshListenLog(true);

  // Standalone live-radio section — only when it isn't already the card above.
  if (!lastWasRadio) {
    scroll.appendChild(sectionHeading(t.radioSection, '22px 0 8px'));
    scroll.appendChild(radioCardNode());
  }

  // Rate-us slot — empty until the listen log confirms an engaged user (see
  // patchRateCard; filled from refreshListenLog's callback).
  const rateSlot = el('div');
  scroll.appendChild(rateSlot);
  refs.rateSlot = rateSlot;
  patchRateCard();   // fills immediately when the log is already in memory

  scroll.appendChild(sectionHeading(t.reciters, '22px 0 4px'));
  // The full 120-reciter list is ~90% of home's build cost and sits below the
  // fold, so it fills in right after the first paint instead of delaying it.
  const recWrap = el('div');
  recWrap.appendChild(skeletonRows(4));   // placeholders for the frame before the list fills in
  scroll.appendChild(recWrap);
  afterPaint(() => { if (recWrap.isConnected !== false && state.screen === 'home') { recWrap.innerHTML = ''; fillReciterSections(recWrap, null, false); } });
  scroll.appendChild(kofiButton());
  root.appendChild(scroll);

  // No local footer — buildScreen appends the shared persistent tab bar.
  return root;
}

// Ko-fi "Support me!" button. The official widget's draw() uses document.writeln
// (parse-time only), so we init once and inject its getHTML() into our own node.
// vendor/kofi-widget2.js is loaded locally because MV3 blocks Ko-fi's remote script.
function kofiButton(margin) {
  const c = T(), t = L();
  const wrap = el('div', `display:flex;flex-direction:column;align-items:center;gap:8px;margin:${margin || '20px 0 6px'};`);
  // dir=ltr keeps "Support me!" rendering left-to-right even when the app
  // language is RTL (otherwise the trailing "!" jumps to the front).
  const btn = el('div', 'display:flex;justify-content:center;direction:ltr;', { dir: 'ltr' });
  try {
    if (typeof kofiwidget2 !== 'undefined') {
      kofiwidget2.init('Support me!', '#e3642d', 'R3W621MU5V');
      btn.innerHTML = kofiwidget2.getHTML();
    }
  } catch (_) {}
  wrap.appendChild(btn);
  wrap.appendChild(el('div', `font-size:11.5px;line-height:1.4;color:${c.faint};text-align:center;max-width:280px;`, { text: t.kofiNote }));
  wrap.appendChild(el('div', `font-size:10.5px;line-height:1.4;color:${c.faint};text-align:center;max-width:280px;`, { text: t.suggestNote }));
  // Contact email — clicking the line copies the address.
  // dir=ltr keeps the address readable when the app language is RTL.
  const copyEmail = () => {
    (navigator.clipboard && navigator.clipboard.writeText
      ? navigator.clipboard.writeText(CONTACT_EMAIL)
      : Promise.reject()
    ).catch(() => {
      const ta = el('textarea'); ta.value = CONTACT_EMAIL;
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (_) {}
      ta.remove();
    }).then(() => flash(t.emailCopied));
  };
  const emailRow = el('div',
    `display:flex;align-items:center;gap:4px;direction:ltr;margin-top:-4px;cursor:pointer;color:${c.sub};`,
    { dir: 'ltr', title: t.copyEmail, onClick: copyEmail });
  emailRow.appendChild(el('span', 'font-size:10.5px;font-weight:500;', { text: CONTACT_EMAIL }));
  const copyIcon = el('span', `display:flex;color:${c.faint};`);
  copyIcon.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  emailRow.appendChild(copyIcon);
  wrap.appendChild(emailRow);
  return wrap;
}

// The reciterId reflected by the home card the LAST time we patched it. Lets us
// patch in place when the upload is unchanged (the common case during playback) and
// rebuild ONLY when the card's identity actually changes (a different upload).
let homeCardReciterId = null;
function patchHomeLastPlayed() {
  renderHomeBtn();           // play/pause icon tracks live playback state
  if (!refs.homeName) return;
  if (refs.homeHeading) {
    const heading = state.hasPlayed ? L().lastPlayed : L().quickStart;
    if (refs.homeHeading.textContent !== heading) refs.homeHeading.textContent = heading;
  }
  // Progress line along the card's bottom edge (applies to uploads too).
  if (refs.homeFill) refs.homeFill.style.width = (state.duration ? Math.min(100, state.elapsed / state.duration * 100) : 0).toFixed(2) + '%';
  // A local upload's card has a different shape (glyph + name, no reciter colour).
  // It was built fresh by homeScreen(); during playback the background streams a
  // snapshot several times a second, so we must NOT rebuild on every one — that
  // wipes app.innerHTML mid-interaction and swallows clicks (the "click twice" bug).
  // Only rebuild when the card now represents a DIFFERENT source than it was built
  // for (e.g. one upload → another); otherwise leave the existing card untouched.
  if (isLocalId(state.reciterId)) {
    if (state.screen === 'home' && state.reciterId !== homeCardReciterId) { buildScreen(); }
    homeCardReciterId = state.reciterId;
    return;
  }
  homeCardReciterId = state.reciterId;
  refs.homeName.textContent = reciterName();
  refs.homeSurah.textContent = L().surahLabel(surahName());
  updateAvatarArt(refs.homeAvatar, reciterIndex(state.reciterId), reciterInitials());
}

function headerSimple(title, onBack, actions) {
  const c = T(), t = L();
  // Design system v2 header: bigger, heavier title with a faint accent wash and a
  // tactile bordered back chip. No close-X — the persistent tab bar's Home tab is
  // always one tap away, so a second "leave" affordance is just clutter.
  // The khatam lattice tiles over the wash — quiet Islamic texture on every header.
  const head = el('div', `display:flex;align-items:center;gap:12px;padding:15px 16px 13px;border-bottom:1px solid ${c.line};background:${geoTileBg()}, linear-gradient(180deg, ${c.accentSoft} -40%, transparent 92%);`);
  const back = el('div', `width:34px;height:34px;border-radius:12px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.accentText};background:${c.accentSoft};border:1px solid ${c.line2};flex:none;`, { title: t.tipBack, onClick: onBack }); back.classList.add('hoverable'); back.appendChild(svg(ICON.back(t.rtl)));
  head.appendChild(back);
  head.appendChild(el('div', `flex:1;font-size:18.5px;font-weight:800;letter-spacing:-0.3px;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: title }));
  (actions || []).forEach((a) => head.appendChild(a));
  return head;
}

// A right-side icon action chip for headerSimple — same bordered-chip look as the
// back button so header actions read as one family across screens.
function headerActionChip(iconNode, tip, onClick) {
  const c = T();
  const chip = el('div', `width:34px;height:34px;border-radius:12px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};background:${c.accentSoft};border:1px solid ${c.line2};flex:none;`, { title: tip, onClick });
  chip.classList.add('hoverable'); chip.appendChild(iconNode);
  return chip;
}

// A header that supports a multi-select mode: normally shows back + title + a
// "Select" text action; while selecting, shows a Cancel action + count + an
// "all/clear" toggle. `context` identifies the screen so Select knows what to
// re-enter. Used by the surah/reciter pickers.
function selectableHeader(title, onBack, context) {
  const c = T(), t = L();
  const head = el('div', `display:flex;align-items:center;gap:10px;padding:16px 12px 14px;border-bottom:1px solid ${c.line};background:${geoTileBg()}, linear-gradient(180deg, ${c.accentSoft} -40%, transparent 92%);`);
  if (state.selectMode) {
    const cancel = el('div', `padding:6px 10px;border-radius:9px;cursor:pointer;color:${c.sub};font-size:13.5px;font-weight:600;`, { text: t.cancel, onClick: exitSelectMode }); cancel.classList.add('hoverable');
    head.appendChild(cancel);
    head.appendChild(el('div', `flex:1;text-align:center;font-size:14.5px;font-weight:700;color:${c.text};`, { text: t.selectToAdd }));
    const clear = el('div', `padding:6px 10px;border-radius:9px;cursor:pointer;color:${state.selKeys.length ? c.accentText : c.faint};font-size:13.5px;font-weight:600;`, { text: t.clearSelection, onClick: () => { if (state.selKeys.length) { state.selKeys = []; selEntries = {}; buildScreen(); } } }); clear.classList.add('hoverable');
    head.appendChild(clear);
    return head;
  }
  const back = el('div', `width:34px;height:34px;border-radius:12px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.accentText};background:${c.accentSoft};border:1px solid ${c.line2};flex:none;`, { title: t.tipBack, onClick: onBack }); back.classList.add('hoverable'); back.appendChild(svg(ICON.back(t.rtl)));
  head.appendChild(back);
  head.appendChild(el('div', `flex:1;font-size:18.5px;font-weight:800;letter-spacing:-0.3px;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: title }));
  const sel = el('div', `padding:7px 13px;border-radius:18px;cursor:pointer;color:${c.accentText};background:${c.accentSoft};border:1px solid ${c.line2};font-size:13.5px;font-weight:600;flex:none;`, { text: t.select, onClick: () => enterSelectMode(context) }); sel.classList.add('hoverable');
  head.appendChild(sel);
  const close = el('div', `width:34px;height:34px;border-radius:12px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.faint};flex:none;`, { title: t.tipClose, onClick: () => go('home') }); close.classList.add('hoverable'); close.appendChild(svg(ICON.close));
  head.appendChild(close);
  return head;
}

// Bottom action bar shown while selecting: a count + a primary "Add to playlist"
// button that opens the add sheet with all selected entries. Stays pinned above
// the (hidden in select mode) footer.
function selectBar(context) {
  const c = T(), t = L();
  const bar = el('div', `display:flex;align-items:center;gap:12px;padding:12px 16px calc(12px + env(safe-area-inset-bottom));border-top:1px solid ${c.line};background:${c.panel};box-shadow:0 -6px 20px -8px ${c.shadow};`);
  refs.selBar = bar;
  const label = el('div', `flex:1;font-size:13.5px;font-weight:600;color:${c.sub};`, { text: state.selKeys.length ? t.selectedCount(state.selKeys.length) : t.selectToAdd });
  refs.selBarLabel = label;
  bar.appendChild(label);
  const add = el('div', `padding:11px 18px;border-radius:12px;font-size:14.5px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:8px;background:${state.selKeys.length ? c.accent : c.chipBg};color:${state.selKeys.length ? '#fff' : c.faint};border:1px solid ${state.selKeys.length ? 'transparent' : c.line2};`, { onClick: () => {
    const items = selectedEntries(); if (!items.length) { flash(t.selectNonePrompt); return; }
    addToPlaylistSheet(items, { onChange: () => {} });
  }});
  add.classList.add('hoverable'); add.appendChild(svg(ICON.addToPlaylist(18))); add.appendChild(el('span', '', { text: t.addSelected }));
  refs.selBarBtn = add;
  bar.appendChild(add);
  return bar;
}
// Patch the select bar's count + button enabled-look without a full rebuild.
function updateSelectBar() {
  const c = T(), t = L(), n = state.selKeys.length;
  if (refs.selBarLabel) refs.selBarLabel.textContent = n ? t.selectedCount(n) : t.selectToAdd;
  if (refs.selBarBtn) { refs.selBarBtn.style.background = n ? c.accent : c.chipBg; refs.selBarBtn.style.color = n ? '#fff' : c.faint; refs.selBarBtn.style.borderColor = n ? 'transparent' : c.line2; }
}

function browseScreen() {
  const c = T(), t = L();
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(headerSimple(t.browse, () => go('home')));

  const tabs = el('div', `display:flex;padding:0 16px;border-bottom:1px solid ${c.line};`);
  const tabR = el('div', `flex:1;text-align:center;padding:12px 0 13px;font-size:14.5px;font-weight:600;cursor:pointer;color:${state.tab === 'reciters' ? c.accentText : c.label};border-bottom:2.5px solid ${state.tab === 'reciters' ? c.accentText : 'transparent'};`, { text: t.reciters, onClick: () => { state.tab = 'reciters'; state.search = ''; buildScreen(); } });
  const tabS = el('div', `flex:1;text-align:center;padding:12px 0 13px;font-size:14.5px;font-weight:600;cursor:pointer;color:${state.tab === 'surahs' ? c.accentText : c.label};border-bottom:2.5px solid ${state.tab === 'surahs' ? c.accentText : 'transparent'};`, { text: t.surahs, onClick: () => { state.tab = 'surahs'; state.search = ''; buildScreen(); } });
  tabs.appendChild(tabR); tabs.appendChild(tabS); root.appendChild(tabs);

  const sb = el('div', 'padding:14px 16px 8px;');
  const sbox = el('div', `display:flex;align-items:center;gap:10px;height:44px;background:${c.panel2};border:1px solid ${c.line2};border-radius:12px;padding:0 14px;`);
  sbox.appendChild(svg(ICON.search(c.faint)));
  const refill = debounce(() => { if (refs.browseList) refs.browseList.classList.remove('qstagger'); patchBrowseList(); }, 120);
  const input = el('input', `flex:1;border:none;outline:none;background:transparent;font-family:inherit;font-size:14.5px;color:${c.text};`, { value: state.search, placeholder: state.tab === 'reciters' ? t.searchReciter : t.searchSurah, 'aria-label': state.tab === 'reciters' ? t.searchReciter : t.searchSurah, onInput: (e) => { state.search = e.target.value; refill(); } });
  sbox.appendChild(input); sb.appendChild(sbox); root.appendChild(sb);

  // Category filter chips (Reciters tab only) — a horizontally-scrollable row of
  // pills (All / Haramain / Egypt / …) to narrow the long reciter list by region.
  if (state.tab === 'reciters') root.appendChild(catChipRow());

  const list = el('div', 'flex:1;overflow-y:auto;padding:4px 16px 12px;'); list.className = 'qscroll qfademask qstagger';
  root.appendChild(list);
  refs.browseList = list; refs.browseInput = input;
  fillBrowseList();
  // keep focus/caret on the search box without rebuilding
  setTimeout(() => { input.focus(); const val = input.value; input.value = ''; input.value = val; }, 0);
  return root;
}
// Wrap a built browse row so tapping it ALSO records the pick in recent history
// (the row's own onClick — which calls play() — still fires; we just add to it).
function recordOnPick(node, kind, value) {
  node.addEventListener('click', () => pushRecent(kind, value));
  return node;
}
// Horizontal, scrollable category chips for the browse Reciters tab. Selecting one
// filters the list to that category; "All" clears the filter. A tap rebuilds the
// list in place (not the whole screen) so the search box keeps focus/caret.
function catChipRow() {
  const c = T(), t = L();
  const wrap = el('div', 'display:flex;gap:8px;overflow-x:auto;padding:2px 16px 10px;'); wrap.className = 'qscroll';
  wrap.style.scrollbarWidth = 'none';
  const mkChip = (key, label) => {
    const active = state.browseCat === key;
    // Active chip is always white-on-accent: the light theme's accents are dark
    // enough for white, and its accentText on the accent fill was near-invisible.
    const chip = el('div', `flex:none;padding:7px 14px;border-radius:18px;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;border:1.5px solid ${active ? c.accentText : c.chipBorder};color:${active ? '#fff' : c.sub};background:${active ? c.accent : c.chipBg};`, { text: label, onClick: () => { state.browseCat = key; refs.catChips && refreshCatChips(); patchBrowseList(); } });
    chip.classList.add('qchip');
    return chip;
  };
  wrap.appendChild(mkChip('all', t.catAll));
  CATS.forEach((cat) => wrap.appendChild(mkChip(cat.key, (t.catShort && t.catShort[cat.key]) || t[cat.t])));
  refs.catChips = wrap;
  return wrap;
}
// Recolor the chips in place after a selection (no rebuild — keeps search focus).
function refreshCatChips() {
  const wrap = refs.catChips; if (!wrap) return;
  const c = T(), t = L();
  const keys = ['all', ...CATS.map((x) => x.key)];
  Array.from(wrap.children).forEach((chip, i) => {
    const active = state.browseCat === keys[i];
    chip.style.border = `1.5px solid ${active ? c.accentText : c.chipBorder}`;
    chip.style.color = active ? '#fff' : c.sub;
    chip.style.background = active ? c.accent : c.chipBg;
  });
}
function fillBrowseList() {
  const list = refs.browseList; if (!list) return;
  const q = normSearch(state.search.trim());
  const cat = state.tab === 'reciters' ? state.browseCat : 'all';
  list.innerHTML = '';
  // With an empty search box AND no category filter, lead with the user's recent
  // picks so they can jump straight back to a reciter/surah — no need to search again.
  if (!q && cat === 'all') fillRecentSection(list);
  const before = list.childElementCount;
  if (state.tab === 'reciters') {
    fillReciterSections(list, (r) => (cat === 'all' || r.cat === cat) && reciterMatches(r, q), true,
      (node, r) => recordOnPick(node, 'reciter', r.id));
  } else {
    chapters.filter((s) => surahMatches(s, q))
      .forEach((ch) => list.appendChild(recordOnPick(surahRowNode(ch), 'surah', ch.num)));
  }
  // Searching but nothing matched: show a quiet empty state instead of a blank list.
  if (q && list.childElementCount === before) list.appendChild(searchEmptyState());
}
// One empty-state component for every screen: a soft tile with the screen's
// icon, a title, a line of guidance, and (optionally) the action that fills it.
// `muted` uses the neutral tile (search: nothing is "wrong", just no match).
function emptyState({ icon, title, sub, actionLabel, onAction, muted, pad }) {
  const c = T();
  const wrap = el('div', `display:flex;flex-direction:column;align-items:center;text-align:center;padding:${pad || '40px 26px'};`); wrap.classList.add('qcardrise');
  const ring = el('div', `position:relative;width:68px;height:68px;border-radius:22px;background:${muted ? c.panel2 : c.accentSoft};border:1px solid ${c.line2};display:flex;align-items:center;justify-content:center;color:${muted ? c.faint : c.accentText};margin-bottom:16px;overflow:hidden;`);
  // The same faint 8-point star the avatars carry, behind the icon.
  const orn = el('div', `position:absolute;inset:4px;pointer-events:none;opacity:0.22;color:${muted ? c.faint : c.accentText};`);
  orn.innerHTML = '<svg viewBox="0 0 100 100" width="100%" height="100%"><g fill="none" stroke="currentColor" stroke-width="2.4"><rect x="20" y="20" width="60" height="60"/><rect x="20" y="20" width="60" height="60" transform="rotate(45 50 50)"/></g></svg>';
  ring.appendChild(orn);
  const ic = svg(icon); if (ic && ic.style) ic.style.position = 'relative';
  ring.appendChild(ic);
  wrap.appendChild(ring);
  wrap.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};letter-spacing:-0.2px;`, { text: title }));
  if (sub) wrap.appendChild(el('div', `font-size:13.5px;color:${c.sub};margin-top:6px;line-height:1.55;max-width:260px;`, { text: sub }));
  if (actionLabel && onAction) {
    const btn = el('div', `margin-top:18px;padding:10px 20px;border-radius:22px;background:${accentGradient()};color:#fff;font-size:13.5px;font-weight:600;cursor:pointer;box-shadow:0 6px 16px -6px ${c.glow};`, { text: actionLabel, onClick: onAction });
    btn.classList.add('hoverable');
    wrap.appendChild(btn);
  }
  return wrap;
}
// Centered "no matches" block for an empty search result.
function searchEmptyState() {
  const t = L();
  return emptyState({ icon: ICON.search(T().faint), title: t.noResults, sub: t.noResultsSub, muted: true });
}
// Loading placeholders: neutral bars with a sweeping sheen (.qskel).
function skelBar(width, height, extra) {
  const c = T();
  // mixHex weights its FIRST colour: 0.94 = 6% of the text colour over the panel.
  const base = mixHex(c.panel2, c.text, state.theme === 'dark' ? 0.94 : 0.95);
  const hi = mixHex(c.panel2, c.text, state.theme === 'dark' ? 0.87 : 0.9);
  const b = el('div', `width:${width};height:${height}px;border-radius:${Math.ceil(height / 2)}px;background:linear-gradient(90deg, ${base} 0%, ${hi} 50%, ${base} 100%);${extra || ''}`);
  b.classList.add('qskel');
  return b;
}
function skeletonRows(n) {
  const wrap = el('div', '', { 'aria-hidden': 'true' });
  for (let i = 0; i < n; i++) {
    const row = el('div', 'display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:4px;');
    row.appendChild(skelBar('40px', 40, 'flex:none;'));
    row.appendChild(skelBar((48 + (i * 17) % 34) + '%', 12));
    wrap.appendChild(row);
  }
  return wrap;
}

// "Recent" block at the top of the browse list (current tab only). Shows recent
// reciters on the Reciters tab and recent surahs on the Surahs tab, with a "Clear"
// action. Renders nothing when there's no history for the active tab.
function fillRecentSection(list) {
  const c = T(), t = L();
  const isReciters = state.tab === 'reciters';
  const key = isReciters ? 'recentReciters' : 'recentSurahs';
  let ids = (state[key] || []);
  // Drop any stale ids (a reciter that no longer exists / a bad surah num).
  ids = ids.filter((id) => isReciters ? RECITERS.some((r) => r.id === id) : !!chapterByNum(id));
  if (!ids.length) return;

  const hdr = el('div', 'display:flex;align-items:center;justify-content:space-between;margin:6px 0 4px;');
  hdr.appendChild(el('div', `font-size:12.5px;font-weight:700;color:${c.label};text-transform:uppercase;letter-spacing:0.6px;`, { text: t.recent }));
  const clear = el('div', `font-size:12.5px;font-weight:600;color:${c.accentText};cursor:pointer;padding:2px 4px;`, { text: t.clearRecent, title: t.tipClearRecent, onClick: () => { state[key] = []; savePersisted(); flash(t.recentCleared); fillBrowseList(); } });
  clear.classList.add('hoverable');
  hdr.appendChild(clear);
  list.appendChild(hdr);

  if (isReciters) {
    ids.forEach((id) => { const r = reciterById(id); list.appendChild(recordOnPick(reciterRowNode(r, reciterIndex(id), true), 'reciter', id)); });
  } else {
    ids.forEach((num) => { const ch = chapterByNum(num); list.appendChild(recordOnPick(surahRowNode(ch), 'surah', num)); });
  }
  // Thin divider so the recent block reads as distinct from the full list below.
  list.appendChild(el('div', `height:1px;background:${c.line};margin:12px 4px 2px;`));
}
function patchBrowseList() { fillBrowseList(); }

function surahsScreen() {
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(headerSimple(L().allSurahs, () => go('home')));
  const list = el('div', 'flex:1;overflow-y:auto;padding:10px 16px 14px;'); list.className = 'qscroll qfademask qstagger';
  chapters.forEach((ch) => list.appendChild(surahRowNode(ch)));
  root.appendChild(list);
  return root;
}

// Surah picker for a chosen reciter: pick "Sheikh X reciting <surah>" in two clear
// steps instead of auto-starting surah 1. Shows who you're picking for, a live
// search, and the surah list; tapping a surah plays {that reciter, that surah}.
function pickSurahScreen() {
  const c = T(), t = L();
  const r = reciterById(state.pickReciterId);
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(selectableHeader(t.chooseSurah, () => go(pickSurahBackTarget()), 'pickSurah'));

  // Reciter banner — confirms whose recitation you're about to choose a surah from.
  const banner = el('div', `display:flex;align-items:center;gap:12px;margin:12px 16px 4px;padding:11px 12px;border-radius:16px;background:${c.accentSoft};border:1px solid ${c.line2};box-shadow:${cardShadow(0.8)};`);
  banner.appendChild(avatarArtNode(reciterIndex(r.id), 42, 14, reciterInitialsFor(r)));
  const bMid = el('div', 'flex:1;min-width:0;');
  bMid.appendChild(el('div', `font-size:11.5px;font-weight:600;color:${c.label};text-transform:uppercase;letter-spacing:0.5px;`, { text: t.chooseSurahFor }));
  bMid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;`, { text: reciterLabel(r) }));
  banner.appendChild(bMid);
  root.appendChild(banner);

  // Search box (mirrors the browse surah search).
  const sb = el('div', 'padding:10px 16px 6px;');
  const sbox = el('div', `display:flex;align-items:center;gap:10px;height:44px;background:${c.panel2};border:1px solid ${c.line2};border-radius:12px;padding:0 14px;`);
  sbox.appendChild(svg(ICON.search(c.faint)));
  const refill = debounce(() => { if (refs.pickSurahList) refs.pickSurahList.classList.remove('qstagger'); fillPickSurahList(); }, 120);
  const input = el('input', `flex:1;border:none;outline:none;background:transparent;font-family:inherit;font-size:14.5px;color:${c.text};`, { value: state.pickSurahSearch, placeholder: t.searchSurah, 'aria-label': t.searchSurah, onInput: (e) => { state.pickSurahSearch = e.target.value; refill(); } });
  sbox.appendChild(input); sb.appendChild(sbox); root.appendChild(sb);

  const list = el('div', 'flex:1;overflow-y:auto;padding:4px 16px 14px;'); list.className = 'qscroll qfademask qstagger';
  root.appendChild(list); refs.pickSurahList = list;
  refs.selListFill = fillPickSurahList;
  fillPickSurahList();
  if (state.selectMode) root.appendChild(selectBar('pickSurah'));
  if (!state.selectMode) setTimeout(() => { input.focus(); const v = input.value; input.value = ''; input.value = v; }, 0);
  return root;
}
function fillPickSurahList() {
  const list = refs.pickSurahList; if (!list) return;
  const rid = state.pickReciterId;
  const q = normSearch(state.pickSurahSearch.trim());
  list.innerHTML = '';
  chapters
    .filter((s) => surahMatches(s, q))
    .forEach((ch) => list.appendChild(recordOnPick(surahRowNode(ch, (c2) => play({ reciterId: rid, surahNum: c2.num }), { kind: 'builtin', reciterId: rid, surahNum: String(ch.num) }, !surahAvailable(rid, ch.num)), 'reciter', rid)));
}
// Where the picker's Back goes: the screen the user came from (browse/home), else home.
function pickSurahBackTarget() {
  const p = state.prevScreen;
  // 'player': the picker opened from the player's surah chip returns there.
  return (p === 'browse' || p === 'home' || p === 'favorites' || p === 'surahs' || p === 'player') ? p : 'home';
}

// Reciter picker for a chosen surah (mirror of pickSurahScreen): the user picks who
// recites the surah they selected. Shows the surah banner, a reciter search, and the
// grouped reciter list; tapping a reciter plays {that reciter, that surah}.
function pickReciterScreen() {
  const c = T(), t = L();
  const ch = chapterByNum(state.pickSurahNum) || { num: state.pickSurahNum, name: state.pickSurahNum, arabic: '', ayahs: 0 };
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(selectableHeader(t.chooseReciter, () => go(pickSurahBackTarget()), 'pickReciter'));

  // Surah banner — confirms which surah you're about to pick a reciter for.
  const banner = el('div', `display:flex;align-items:center;gap:12px;margin:12px 16px 4px;padding:11px 12px;border-radius:16px;background:${c.accentSoft};border:1px solid ${c.line2};`);
  banner.appendChild(surahMedallion(ch.num, 42));
  const bMid = el('div', 'flex:1;min-width:0;');
  bMid.appendChild(el('div', `font-size:11.5px;font-weight:600;color:${c.label};text-transform:uppercase;letter-spacing:0.5px;`, { text: t.chooseReciterFor }));
  bMid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;`, { text: L().surahLabel(chapterName(ch)) }));
  banner.appendChild(bMid);
  root.appendChild(banner);

  // Search box (mirrors the browse reciter search).
  const sb = el('div', 'padding:10px 16px 6px;');
  const sbox = el('div', `display:flex;align-items:center;gap:10px;height:44px;background:${c.panel2};border:1px solid ${c.line2};border-radius:12px;padding:0 14px;`);
  sbox.appendChild(svg(ICON.search(c.faint)));
  const refill = debounce(() => { if (refs.pickReciterList) refs.pickReciterList.classList.remove('qstagger'); fillPickReciterList(); }, 120);
  const input = el('input', `flex:1;border:none;outline:none;background:transparent;font-family:inherit;font-size:14.5px;color:${c.text};`, { value: state.pickReciterSearch, placeholder: t.searchReciter, 'aria-label': t.searchReciter, onInput: (e) => { state.pickReciterSearch = e.target.value; refill(); } });
  sbox.appendChild(input); sb.appendChild(sbox); root.appendChild(sb);

  const list = el('div', 'flex:1;overflow-y:auto;padding:4px 16px 14px;'); list.className = 'qscroll';
  root.appendChild(list); refs.pickReciterList = list;
  refs.selListFill = fillPickReciterList;
  fillPickReciterList();
  if (state.selectMode) root.appendChild(selectBar('pickReciter'));
  if (!state.selectMode) setTimeout(() => { input.focus(); const v = input.value; input.value = ''; input.value = v; }, 0);
  return root;
}
function fillPickReciterList() {
  const list = refs.pickReciterList; if (!list) return;
  const sNum = state.pickSurahNum;
  const q = normSearch(state.pickReciterSearch.trim());
  list.innerHTML = '';
  fillReciterSections(
    list,
    (r) => reciterMatches(r, q),
    true,
    (node) => recordOnPick(node, 'surah', sNum),                 // record the picked surah
    (r) => play({ reciterId: r.id, surahNum: sNum }),            // tap plays this reciter + the chosen surah
    (r) => ({ kind: 'builtin', reciterId: r.id, surahNum: String(sNum) }),  // addable entry
    (r) => !surahAvailable(r.id, sNum)                           // dim reciters without this surah
  );
}

/* ----------------------------------------------------------------------------
 * Playlists hub — lists Favorites (pinned) + every user playlist, plus a
 * "New playlist" action. Tapping a row opens its detail screen.
 * -------------------------------------------------------------------------- */
function playlistsScreen() {
  const c = T(), t = L();
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(headerSimple(t.playlists, () => go('home')));

  const scroll = el('div', 'flex:1;overflow-y:auto;padding:14px 16px 16px;'); scroll.className = 'qscroll qfademask qstagger';

  // Favorites — pinned at the top, heart-themed, drills into the favorites detail.
  scroll.appendChild(playlistHubRow(FAVORITES_ID, true));

  if (state.playlists.length) {
    state.playlists.forEach((p) => scroll.appendChild(playlistHubRow(p.id, false)));
  } else {
    // Gentle hint under Favorites when no user playlists exist yet.
    scroll.appendChild(emptyState({ icon: ICON.playlist(28), title: t.noPlaylists, sub: t.noPlaylistsSub, pad: '28px 24px 16px' }));
  }

  // New playlist — creates an empty list and opens it.
  const add = el('div', `display:flex;align-items:center;gap:12px;margin-top:8px;padding:14px 12px;border-radius:16px;background:${c.accentSoft};border:1.5px dashed ${c.accent};color:${c.accentText};cursor:pointer;`, { onClick: () => {
    promptSheet({ title: t.createPlaylist, placeholder: t.playlistNamePlaceholder, onSubmit: (name) => { const p = createPlaylist(name); flash(t.playlistCreated(p.name)); go('playlistDetail', { openPlaylist: p.id }); } });
  }});
  add.classList.add('hoverable');
  const aplus = el('div', `width:42px;height:42px;border-radius:11px;background:${c.accentSoft};display:flex;align-items:center;justify-content:center;flex:none;`); aplus.appendChild(svg(ICON.plus(21)));
  add.appendChild(aplus);
  add.appendChild(el('div', `font-size:14.5px;font-weight:600;`, { text: t.newPlaylist }));
  scroll.appendChild(add);

  root.appendChild(scroll);
  return root;
}

// Stable avatar-palette index for any entry, so mosaic cells keep the same
// colours as the avatars of what's inside. Built-ins reuse the reciter's global
// index; local uploads hash their id into the same palette.
function entryGradIndex(e) {
  if (e.kind !== 'local') return reciterIndex(e.reciterId);
  let h = 0; const s = String(e.uploadId);
  for (let i = 0; i < s.length; i++) h = (h + s.charCodeAt(i) * (i + 1)) % 997;
  return h;
}
// Mosaic cover for a playlist: a squircle composed of the two-tone gradients of
// its first entries (full / split / 2×2 as the list grows), overlaid with the
// same interlaced 8-point-star ornament as the reciter avatars — each playlist
// gets distinctive Islamic-geometric cover art with zero user effort. An empty
// playlist keeps the plain glyph tile.
function playlistCoverNode(id, size) {
  const c = T();
  const rad = Math.round(size * 0.28);
  const items = (playlistItems(id) || []).filter((e) => e.kind !== 'local' || uploadById(e.uploadId));
  const wrap = el('div', `position:relative;width:${size}px;height:${size}px;border-radius:${rad}px;overflow:hidden;flex:none;background:${c.accentSoft};`);
  if (!items.length) {
    wrap.style.display = 'flex'; wrap.style.alignItems = 'center'; wrap.style.justifyContent = 'center';
    wrap.style.color = c.accentText;
    wrap.appendChild(svg(ICON.playlist(Math.round(size * 0.5))));
    return wrap;
  }
  const cells = items.slice(0, 4);
  const grid = el('div', 'position:absolute;inset:0;display:grid;grid-template-columns:1fr 1fr;grid-template-rows:1fr 1fr;');
  cells.forEach((e, i) => {
    const cell = el('div', `background:${avatarGrad(entryGradIndex(e))};`);
    if (cells.length === 1) cell.style.gridArea = '1 / 1 / 3 / 3';                       // one entry fills the tile
    else if (cells.length === 2) cell.style.gridArea = i === 0 ? '1 / 1 / 3 / 2' : '1 / 2 / 3 / 3'; // two vertical halves
    else if (cells.length === 3 && i === 2) cell.style.gridArea = '2 / 1 / 3 / 3';       // third spans the bottom
    grid.appendChild(cell);
  });
  wrap.appendChild(grid);
  // One star rosette across the whole tile (not per cell) so the mosaic reads as
  // a single composed cover, plus the avatars' soft top-light sheen.
  const orn = el('div', 'position:absolute;inset:0;pointer-events:none;'); orn.innerHTML = AVATAR_STAR;
  wrap.appendChild(orn);
  wrap.appendChild(el('div', 'position:absolute;inset:0;pointer-events:none;background:radial-gradient(circle at 32% 26%, rgba(255,255,255,0.16), transparent 60%);'));
  return wrap;
}

// One hub row representing a whole playlist (not an entry). Shows the mosaic
// cover, name, count, and a chevron. Tapping opens detail.
function playlistHubRow(id, isFav) {
  const c = T(), t = L();
  const count = playlistCount(id);
  const row = el('div', `display:flex;align-items:center;gap:12px;padding:11px 12px;margin-bottom:4px;border-radius:14px;cursor:pointer;background:${isFav ? c.accentSoft : c.panel2};border:1px solid ${isFav ? c.line2 : c.line};`, { onClick: () => go('playlistDetail', { openPlaylist: id }) });
  row.classList.add('hoverable', 'qrow');
  // Favorites keeps its signature heart tile; user playlists get the mosaic.
  let tile;
  if (isFav) {
    tile = el('div', `width:46px;height:46px;border-radius:13px;background:${c.accent};display:flex;align-items:center;justify-content:center;color:#fff;flex:none;`);
    tile.appendChild(svg(ICON.heartFill(22)));
  } else {
    tile = playlistCoverNode(id, 46);
  }
  row.appendChild(tile);
  const mid = el('div', 'flex:1;min-width:0;');
  mid.appendChild(el('div', `font-size:14.5px;font-weight:700;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: playlistName(id) }));
  mid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:2px;`, { text: isFav ? (count ? t.playlistCount(count) : t.favoritesDesc) : t.playlistCount(count) }));
  row.appendChild(mid);
  const chev = el('div', `color:${c.faint};flex:none;display:flex;align-items:center;`); chev.appendChild(svg(ICON.chevron(20, t.rtl)));
  row.appendChild(chev);
  return row;
}

/* ----------------------------------------------------------------------------
 * Playlist detail — the list of recitations inside ONE playlist (or Favorites).
 * Mirrors the old favorites screen: play-all banner + rows. User playlists also
 * get rename / delete actions and per-row "remove from this list".
 * -------------------------------------------------------------------------- */
// One entry row inside a playlist detail. `id` is the owning list.
function playlistEntryRow(id, f, idx) {
  const c = T(), t = L();
  const isFav = id === FAVORITES_ID;
  const isLocal = f.kind === 'local';
  const row = el('div', `display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:4px;border-radius:13px;cursor:pointer;`, { onClick: () => playPlaylist(id, idx) });
  row.classList.add('hoverable', 'qrow');
  const mid = el('div', 'flex:1;min-width:0;');
  if (isLocal) {
    const u = uploadById(f.uploadId);
    const av = el('div', `width:40px;height:40px;border-radius:11px;background:${c.panel2};display:flex;align-items:center;justify-content:center;color:${c.accentText};flex:none;`); av.appendChild(svg(ICON.upload(19)));
    row.appendChild(av);
    mid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: u ? u.name : L().telawaMissing }));
    mid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;`, { text: L().myTelawat }));
  } else {
    const r = reciterById(f.reciterId);
    const ch = chapterByNum(f.surahNum) || { num: f.surahNum, name: f.surahNum, arabic: '' };
    row.appendChild(avatarArtNode(reciterIndex(f.reciterId), 40, 14, reciterInitialsFor(r)));
    mid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: L().surahLabel(chapterName(ch)) }));
    mid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: reciterLabel(r) }));
  }
  row.appendChild(mid);
  // The entry that's currently the active source gets the now-playing bars.
  if (curFavMatch(f)) row.appendChild(nowPlayingGlyph());
  if (curFavMatch(f)) row.style.background = c.accentSoft;
  // Remove control. Favorites uses the filled heart (unfavorite); user playlists
  // use a subtle minus/trash so it reads as "remove from THIS list" (not delete).
  // Removal is immediate but recoverable: the toast carries an Undo that puts the
  // entry back at its original position.
  const rm = el('div', `width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;color:${isFav ? c.accent : c.sub};`, { title: isFav ? t.tipUnfavorite : t.removeFromPlaylist, onClick: (e) => {
    e.stopPropagation();
    const items = playlistItems(id);
    const at = items ? items.indexOf(f) : -1;
    if (!removeEntryFromPlaylist(id, f)) return;
    fillPlaylistDetail(id);
    flashUndo(t.removedFromList(playlistName(id)), () => {
      const arr = playlistItems(id);
      if (!arr || arr.some((x) => sameEntry(x, f))) return;   // list deleted / re-added meanwhile
      arr.splice(Math.min(Math.max(0, at), arr.length), 0, f);
      savePlaylists();
      if (id === FAVORITES_ID && refs.favBtn) patchFavoriteBtn();
      if ((state.screen === 'playlistDetail' || state.screen === 'favorites') && state.openPlaylist === id) fillPlaylistDetail(id);
    });
  }});
  rm.classList.add('hoverable', 'qact'); rm.appendChild(svg(isFav ? ICON.heartFill(18) : ICON.trash(17)));
  row.appendChild(rm);
  return row;
}

function fillPlaylistDetail(id) {
  const list = refs.plList; if (!list) return;
  const c = T(), t = L();
  const items = playlistItems(id) || [];
  list.innerHTML = '';
  if (refs.plPlayAll) refs.plPlayAll.style.display = items.length ? 'flex' : 'none';
  if (!items.length) {
    const isFav = id === FAVORITES_ID;
    list.appendChild(emptyState({
      icon: isFav ? ICON.heart(30) : ICON.playlist(30),
      title: isFav ? t.noFavorites : t.playlistEmpty, sub: isFav ? t.noFavoritesSub : t.playlistEmptySub,
      actionLabel: t.browseReciters, onAction: () => go('browse', { tab: 'reciters', search: '', browseCat: 'all' })
    }));
    return;
  }
  items.forEach((f, i) => list.appendChild(playlistEntryRow(id, f, i)));
}

function playlistDetailScreen() {
  const c = T(), t = L();
  const id = state.openPlaylist || FAVORITES_ID;
  const isFav = id === FAVORITES_ID;
  // If a user playlist was deleted out from under us, bounce back to the hub.
  if (!isFav && !playlistById(id)) { state.screen = 'playlists'; return playlistsScreen(); }
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');

  // Header: back to hub, title = playlist name, and (user lists only) a pair of
  // rename/delete action chips on the right. Uses the shared design-v2 header so
  // the detail screen matches the hub / browse / telawat headers.
  const actions = [];
  if (!isFav) {
    actions.push(headerActionChip(svg(ICON.pencil(17)), t.renamePlaylist, () => {
      promptSheet({ title: t.renamePlaylist, value: playlistName(id), placeholder: t.playlistName, onSubmit: (v) => { if (v && v.trim()) { renamePlaylist(id, v); flash(t.playlistRenamed); buildScreen(); } } });
    }));
    // Deleting a playlist is one tap with an Undo toast instead of a confirm
    // sheet — the list only holds references (its recitations stay in the
    // library), so recovery-by-undo is both faster and safer than a modal.
    actions.push(headerActionChip(svg(ICON.trash(17)), t.deletePlaylist, () => {
      const at = state.playlists.findIndex((p) => p.id === id);
      const pl = state.playlists[at];
      if (!pl) return;
      deletePlaylist(id);
      go('playlists');
      flashUndo(t.playlistDeleted, () => {
        if (state.playlists.some((p) => p.id === pl.id)) return;
        state.playlists.splice(Math.min(Math.max(0, at), state.playlists.length), 0, pl);
        savePlaylists();
        if (state.screen === 'playlists') buildScreen();
      });
    }));
  }
  root.appendChild(headerSimple(playlistName(id), () => go('playlists'), actions));

  // "Play all" banner.
  const banner = el('div', `display:flex;align-items:center;gap:12px;margin:12px 16px 6px;padding:12px;border-radius:16px;background:${c.accentSoft};border:1px solid ${c.line2};box-shadow:${cardShadow()};cursor:pointer;`, { onClick: () => playPlaylist(id, 0) });
  banner.classList.add('hoverable');
  const bBtn = el('div', `width:40px;height:40px;border-radius:50%;background:${c.accent};display:flex;align-items:center;justify-content:center;flex:none;box-shadow:0 4px 12px -3px ${c.glow};`); bBtn.appendChild(svg(ICON.playWhite(17)));
  const bMid = el('div', 'flex:1;min-width:0;');
  bMid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};`, { text: t.playAll }));
  bMid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;`, { text: t.playlistCount(playlistCount(id)) }));
  banner.appendChild(bBtn); banner.appendChild(bMid);
  root.appendChild(banner); refs.plPlayAll = banner;

  const list = el('div', 'flex:1;overflow-y:auto;padding:14px 16px 14px;'); list.className = 'qscroll qfademask qstagger';
  root.appendChild(list); refs.plList = list;
  fillPlaylistDetail(id);
  return root;
}

/* ----------------------------------------------------------------------------
 * My Telawat screen — list + add/rename/delete local uploads.
 * -------------------------------------------------------------------------- */
function telawatScreen() {
  const c = T(), t = L();
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(headerSimple(t.myTelawat, () => go('home')));

  const scroll = el('div', 'flex:1;overflow-y:auto;padding:14px 0 16px;'); scroll.className = 'qscroll qfademask qstagger';

  // Hidden file input + an "Add a recitation" button. `multiple` lets the user pick
  // several MP3s at once; they're added one after another (see addUploadFiles).
  const fileInput = el('input', 'display:none;', { type: 'file', multiple: 'multiple', accept: 'audio/*,.mp3,.m4a,.aac,.ogg,.wav,.opus' });
  fileInput.addEventListener('change', (e) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = ''; // allow re-picking the same file(s) later
    if (files.length) addUploadFiles(files);
  });
  scroll.appendChild(fileInput);
  if (!state.uploads.length) {
    // Empty: ONE block that explains the screen and carries the add action (it
    // used to stack an intro, a dashed button and a second "nothing here" block).
    scroll.appendChild(emptyState({ icon: ICON.upload(28), title: t.noTelawat, sub: t.telawaIntro, actionLabel: t.addTelawa, onAction: () => fileInput.click(), pad: '34px 26px 14px' }));
  } else {
    // With uploads, a slim add row heads the list.
    const addBtn = el('div', `display:flex;align-items:center;gap:12px;margin:6px 16px 8px;padding:10px 12px;border-radius:14px;background:${c.accentSoft};border:1.5px dashed ${c.accent};color:${c.accentText};cursor:pointer;`, { onClick: () => fileInput.click() });
    addBtn.classList.add('hoverable');
    const plus = el('div', `width:40px;height:40px;border-radius:11px;display:flex;align-items:center;justify-content:center;flex:none;background:${c.accentSoft};`); plus.appendChild(svg(ICON.upload(19)));
    addBtn.appendChild(plus);
    const at = el('div', 'flex:1;min-width:0;');
    at.appendChild(el('div', 'font-size:14.5px;font-weight:600;', { text: t.addTelawa }));
    at.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;`, { text: t.addTelawaHint }));
    addBtn.appendChild(at);
    scroll.appendChild(addBtn);
    const list = el('div', 'padding:0 16px;');
    state.uploads.forEach((u) => list.appendChild(telawaRowNode(u)));
    scroll.appendChild(list);
  }
  // Uploads are device-local — they don't sync across computers.
  scroll.appendChild(el('div', `font-size:11.5px;color:${c.faint};margin:${state.uploads.length ? 10 : 2}px 22px 8px;line-height:1.5;text-align:${state.uploads.length ? 'start' : 'center'};`, { text: t.telawaDeviceNote }));

  root.appendChild(scroll);
  return root;
}

function telawaRowNode(u) {
  const c = T(), t = L();
  const fav = state.favorites.some((f) => f.kind === 'local' && f.uploadId === u.id);
  const playing = isLocalId(state.reciterId) && state.reciterId === u.id;
  const row = el('div', `display:flex;align-items:center;gap:12px;padding:10px 12px;margin-bottom:4px;border-radius:13px;cursor:pointer;background:${playing ? c.accentSoft : 'transparent'};`, { onClick: () => playUpload(u.id) });
  row.classList.add('hoverable', 'qrow');
  const av = el('div', `width:40px;height:40px;border-radius:11px;background:${c.panel2};display:flex;align-items:center;justify-content:center;color:${c.accentText};flex:none;`); av.appendChild(svg(ICON.upload(19)));
  row.appendChild(av);
  const mid = el('div', 'flex:1;min-width:0;');
  mid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: u.name }));
  mid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;`, { text: fmtSize(u.sizeBytes) }));
  row.appendChild(mid);
  // The upload that's currently the active source gets the now-playing bars; a
  // favourited one shows a small filled heart (state, not a button).
  if (playing) row.appendChild(nowPlayingGlyph());
  if (fav) { const h = el('div', `display:flex;flex:none;color:${c.accent};`, { 'aria-hidden': 'true' }); h.appendChild(svg(ICON.heartFill(15))); row.appendChild(h); }
  // Every action (favourite, add to playlist, rename, delete) lives in one menu —
  // four always-visible icons squeezed the name into a few letters.
  const more = el('div', `width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;cursor:pointer;color:${c.sub};`, { title: t.moreActions, onClick: () => telawaActionsSheet(u) });
  more.classList.add('hoverable'); more.appendChild(svg(ICON.more(20)));
  row.appendChild(more);
  return row;
}
// The upload row's action menu, as a bottom sheet.
function telawaActionsSheet(u) {
  const c = T(), t = L();
  const fav = state.favorites.some((f) => f.kind === 'local' && f.uploadId === u.id);
  closeModalSheet();
  const overlay = el('div', 'position:absolute;inset:0;background:rgba(5,15,10,0.5);display:flex;align-items:flex-end;z-index:21;animation:qfade .15s ease;', { onClick: closeModalSheet, tabbable: false });
  overlay.classList.add('qdim');
  const sheet = el('div', `width:100%;background:${c.panel};border-radius:20px 20px 0 0;padding:20px 14px 18px;box-shadow:0 -8px 30px rgba(0,0,0,0.4);`, { onClick: (e) => e.stopPropagation(), tabbable: false });
  sheet.classList.add('qsheet');
  sheet.appendChild(el('div', `width:38px;height:4px;border-radius:4px;background:${c.line2};margin:0 auto 14px;`));
  sheet.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};margin:0 6px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: u.name }));
  const item = (icon, label, onPick, danger) => {
    const r = el('div', `display:flex;align-items:center;gap:14px;padding:12px;border-radius:12px;cursor:pointer;color:${danger ? '#d0493d' : c.text};font-size:14.5px;font-weight:500;`, { onClick: () => { closeModalSheet(); onPick(); } });
    r.classList.add('hoverable');
    const ic = el('div', `display:flex;flex:none;color:${danger ? '#d0493d' : c.sub};`); ic.appendChild(svg(icon));
    r.appendChild(ic); r.appendChild(el('span', '', { text: label }));
    sheet.appendChild(r);
  };
  item(fav ? ICON.heartFill(19) : ICON.heart(19), fav ? t.tipUnfavorite : t.tipFavorite, () => {
    const i = state.favorites.findIndex((f) => f.kind === 'local' && f.uploadId === u.id);
    if (i >= 0) { state.favorites.splice(i, 1); flash(t.removedFavorite); }
    else { state.favorites.push({ kind: 'local', uploadId: u.id }); flash(t.addedFavorite); }
    savePersisted(); buildScreen();
  });
  item(ICON.addToPlaylist(19), t.tipAddToPlaylist, () => addToPlaylistSheet([{ kind: 'local', uploadId: u.id }]));
  item(ICON.pencil(18), t.renameTelawa, () => promptSheet({ title: t.renameTelawa, value: u.name, placeholder: t.telawaNamePlaceholder, onSubmit: (name) => { if (name != null && name.trim()) renameUploadById(u.id, name); } }));
  item(ICON.trash(18), t.deleteTelawa, () => confirmSheet({ title: t.deleteTelawa, message: t.deleteTelawaConfirm(u.name), confirmLabel: t.delete, danger: true, onConfirm: () => deleteUploadById(u.id) }), true);
  overlay.appendChild(sheet); mountSheet(overlay, sheet, u.name, 'modalSheet');
}

function fmtSize(b) {
  if (!b) return '';
  const mb = b / (1024 * 1024);
  return mb >= 1 ? mb.toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
}

function playerScreen() {
  const c = T(), t = L();
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;position:relative;');

  // Immersive ambient stage: a soft colour wash radiating from behind the avatar
  // and dissolving down the screen, so Now Playing reads as a focal scene rather
  // than a flat list. Accent-tinted normally; warm red while the live radio plays.
  // Painted first (and pointer-transparent) so all content sits above it.
  const ambientTint = state.isLive ? 'rgba(192,71,60,0.18)' : c.glow;
  // The wash and the khatam lattice live INSIDE the scroll container (anchored to
  // its content top), so the whole now-playing scene — pattern, glow, avatar —
  // scrolls away as one piece. A screen-pinned pattern with content sliding over
  // it reads as the shapes drifting against the page.
  const ambient = el('div', `position:absolute;top:0;left:0;right:0;height:300px;pointer-events:none;background:radial-gradient(ellipse 350px 265px at 50% 56px, ${ambientTint} 0%, transparent 72%);`);
  // Khatam lattice woven into the ambient wash: the star tessellation shows only
  // inside a radial mask around the avatar, so the now-playing scene sits on a
  // halo of Islamic geometry that dissolves into the plain background.
  const geoMask = 'radial-gradient(ellipse 300px 230px at 50% 52px, #000 0%, transparent 74%)';
  const geoTint = state.isLive ? '#e0483b' + (state.theme === 'dark' ? '30' : '2e') : c.accentText + (state.theme === 'dark' ? '30' : '2a');
  const geo = el('div', `position:absolute;top:0;left:0;right:0;height:300px;pointer-events:none;background:${geoTileBg(geoTint)};-webkit-mask-image:${geoMask};mask-image:${geoMask};`);

  // Header: "Now playing" + where it's playing from (the surah's place in the
  // Quran, the playlist, My Telawat or the live radio) instead of the app logo —
  // the screen already says what plays; the header gives the context.
  const head = el('div', `display:flex;align-items:center;gap:8px;padding:12px 12px 11px;border-bottom:1px solid ${c.line};`);
  const back = el('div', `width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};flex:none;`, { title: t.tipBack, onClick: () => go(playerBackTarget()) }); back.classList.add('hoverable'); back.appendChild(svg(ICON.back(t.rtl)));
  head.appendChild(back);
  const ctx = playerContext();
  const ht = el('div', 'flex:1;min-width:0;padding-inline-start:2px;');
  const ctxLabel = el('div', `font-size:10.5px;font-weight:800;color:${c.label};text-transform:uppercase;letter-spacing:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: ctx.label });
  const ctxText = el('div', `font-size:13.5px;font-weight:600;color:${c.text};margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: ctx.text });
  ht.appendChild(ctxLabel); ht.appendChild(ctxText); head.appendChild(ht);
  refs.playerCtxLabel = ctxLabel; refs.playerCtxText = ctxText;
  // Favorite (heart) — pins the current reciter+surah pair. A live stream isn't a
  // reciter+surah pair, so there's nothing to favorite — hide the heart entirely.
  if (!state.isLive) {
    const fav = isFavoriteCurrent();
    // Action-oriented tooltip that flips with state, so hovering tells the user what
    // the tap will DO ("Save to favorites" vs "Remove from favorites").
    const favBtn = el('div', `width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${fav ? c.accent : c.sub};`, { onClick: toggleFavorite, title: fav ? t.tipUnfavorite : t.tipFavorite }); favBtn.classList.add('hoverable'); favBtn.appendChild(svg(fav ? ICON.heartFill(20) : ICON.heart(20)));
    head.appendChild(favBtn); refs.favBtn = favBtn;
    // Add-to-playlist — opens the picker for the current entry. Sits beside the
    // heart so the two "save" actions (quick favorite vs. choose a list) are together.
    const addBtn = el('div', `width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};`, { onClick: () => { const e = entryForCurrent(); if (e) addToPlaylistSheet([e], { onChange: () => patchFavoriteBtn() }); }, title: t.tipAddToPlaylist }); addBtn.classList.add('hoverable'); addBtn.appendChild(svg(ICON.addToPlaylist(21)));
    head.appendChild(addBtn);
  }
  const close = el('div', `width:34px;height:34px;border-radius:9px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.faint};`, { title: t.tipClose, onClick: () => go('home') }); close.classList.add('hoverable'); close.appendChild(svg(ICON.close)); head.appendChild(close);
  root.appendChild(head);

  // qfademask: same soft bottom-fade as every other scrollable screen, so the
  // content below the fold (ayah card, Support button, tools) reads as
  // scrollable instead of the screen looking finished at the volume row.
  const scroll = el('div', 'flex:1;overflow-y:auto;position:relative;'); scroll.className = 'qscroll qfademask';
  scroll.appendChild(ambient); scroll.appendChild(geo);

  // Sizing note: avatar 92 (was 104) + the tightened margins below pull the whole
  // now-playing stack up just enough that the ayah card's top edge peeks above
  // the fold — half-visible content is the scroll cue the fade mask alone wasn't.
  const top = el('div', 'position:relative;padding:8px 22px 8px;text-align:center;');
  const isLocal = isLocalId(state.reciterId);
  const localU = isLocal ? uploadById(state.reciterId) : null;
  // Avatar: live radio = red broadcast; local upload = upload glyph; else reciter initials.
  let av;
  if (state.isLive) {
    av = el('div', `width:86px;height:86px;border-radius:50%;margin:0 auto;background:#c0473c;display:flex;align-items:center;justify-content:center;color:#fff;box-shadow:0 12px 32px -8px rgba(192,71,60,0.45);`);
    av.appendChild(svg(ICON.radio(42)));
  } else if (isLocal) {
    // Rounded square (a "squircle") matches the upload tiles used in every list,
    // so a local recitation reads as the same kind of thing on the player as in
    // the list — circles are reserved for people (reciters).
    av = el('div', `width:86px;height:86px;border-radius:22px;margin:0 auto;background:${c.accentSoft};display:flex;align-items:center;justify-content:center;color:${c.accentText};box-shadow:0 12px 30px -8px ${c.glow};`);
    av.appendChild(svg(ICON.upload(40)));
  } else {
    av = avatarArtNode(reciterIndex(state.reciterId), 86, 28, reciterInitials());
    av.style.boxShadow = `0 12px 32px -8px ${c.shadow}`;
  }
  const title = state.isLive ? stationLabel() : (isLocal ? (localU ? localU.name : t.myTelawat) : reciterName());
  const subtitle = state.isLive ? t.radioSub : (isLocal ? t.myTelawat : L().surahLabel(surahName()));
  const rn = el('div', `font-size:${state.isLive ? 16 : 18}px;font-weight:700;color:${c.text};margin-top:8px;`, { text: title });
  // For a built-in reciter the surah line is a TAP TARGET: it opens the surah picker
  // for this reciter, so the user can switch surahs without going Back. On the live
  // radio the same chip opens the station list. Local uploads have neither, so
  // their line stays plain text.
  const surahTappable = !state.isLive && !isLocal;
  const chipCss = `display:inline-flex;align-items:center;gap:4px;margin-top:4px;padding:4px 12px;border-radius:20px;background:${c.chipBg};border:1px solid ${c.line2};font-size:13.5px;font-weight:600;color:${c.accentText};cursor:pointer;`;
  const sn = surahTappable
    ? el('div', chipCss, { onClick: () => goPickSurah(state.reciterId) })
    : state.isLive
      ? el('div', chipCss, { onClick: () => go('radio') })
      : el('div', `font-size:14.5px;color:${c.sub};margin-top:2px;`, { text: subtitle });
  let snName = null;
  if (surahTappable) { snName = el('span', '', { text: surahName() }); sn.appendChild(snName); sn.appendChild(svg(ICON.chevDown(14))); }
  else if (state.isLive) { sn.appendChild(el('span', '', { text: t.allStations })); sn.appendChild(svg(ICON.chevDown(14))); }
  // Wrap the avatar in a soft accent halo so the "now playing" art reads as the
  // clear focal point of the screen. The halo is a faint radial accent glow sized
  // a little larger than the avatar; av itself keeps its identity for in-place
  // patching (patchPlayerHeader still mutates refs.playerAvatar directly).
  const halo = el('div', `position:relative;width:104px;height:104px;margin:0 auto;display:flex;align-items:center;justify-content:center;`);
  const haloGlow = el('div', `position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at center, ${c.glow} 0%, transparent 68%);`);
  halo.appendChild(haloGlow);
  av.style.margin = '0';            // centering is now the halo's job
  halo.appendChild(av);
  top.appendChild(halo); top.appendChild(rn); top.appendChild(sn);
  refs.playerSurahName = snName;   // inner span for the tappable chip (null otherwise)
  // Always-visible chip when there's no verse-timing data (built-in noSync reciters
  // AND local uploads, which never have segment data), so the missing sync is explained.
  const noSyncOn = isLocal || (!state.isLive && reciterById(state.reciterId).noSync);
  const nosync = el('div', `display:${noSyncOn ? 'inline-flex' : 'none'};align-items:center;gap:4px;margin-top:8px;padding:4px 10px;border-radius:20px;background:${c.chipBg};border:1px solid ${c.line2};font-size:11.5px;font-weight:600;color:${c.faint};`, { text: t.noSyncBadge });
  top.appendChild(nosync);
  refs.playerAvatar = av; refs.playerReciter = rn; refs.playerSurah = sn; refs.playerNoSync = nosync;

  const wave = el('div', 'display:flex;align-items:flex-end;justify-content:center;gap:3px;height:30px;margin:8px 0 2px;');
  waveHeights.forEach((h, i) => wave.appendChild(el('span', `width:3px;border-radius:3px;background:${c.accent};height:${h}px;transform-origin:bottom;animation:qwave ${(0.8 + (i % 4) * 0.1).toFixed(2)}s ease-in-out infinite;animation-delay:${(-(i % 7) * 0.13).toFixed(2)}s;animation-play-state:${state.playing ? 'running' : 'paused'};`)));
  top.appendChild(wave); refs.wave = wave;

  // Force LTR for the scrubber: elapsed-left / duration-right and left-to-right fill
  // is the universal audio convention, even when the app UI is RTL.
  const prog = el('div', 'display:flex;align-items:center;gap:10px;margin-top:10px;direction:ltr;');
  const elapsed = el('span', `font-size:12.5px;color:${c.faint};width:34px;text-align:left;`, { text: fmt(state.elapsed) });
  // The visible track is thin (6px), but the interactive area is a taller transparent
  // wrapper so the seek target is easy to hit. Seek math uses the inner track's rect.
  const bar = el('div', `flex:1;height:6px;background:${c.track};border-radius:6px;position:relative;transition:height .12s ease;`);
  // A real slider for keyboard + screen-reader users: ←/→ (and ↑/↓) skip 15 s,
  // Home jumps to the start; value/valuetext are kept current by patchSeekAria.
  const hit = el('div', 'flex:1;height:24px;display:flex;align-items:center;cursor:pointer;touch-action:none;', { role: 'slider', tabindex: '0', 'aria-label': t.aSeek, 'aria-valuemin': '0' });
  hit.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 15, ArrowUp: 15, ArrowLeft: -15, ArrowDown: -15 }[e.key];
    if (step == null && e.key !== 'Home') return;
    e.preventDefault(); e.stopPropagation();   // don't also run the popup-wide arrow keys
    if (e.key === 'Home') seekTo(0); else skip(step);
  });
  const pct = (state.duration ? state.elapsed / state.duration * 100 : 0).toFixed(2) + '%';
  const fill = el('div', `height:100%;border-radius:6px;background:${c.accent};width:${pct};`);
  // The knob grows on hover/drag (set via CSS class) so grabbing it feels physical.
  const knob = el('div', `position:absolute;top:50%;transform:translate(-50%,-50%);left:${pct};width:14px;height:14px;border-radius:50%;background:#fff;border:3px solid ${c.accent};box-shadow:0 1px 4px rgba(0,0,0,0.3);transition:width .12s ease,height .12s ease;`);
  bar.appendChild(fill); bar.appendChild(knob); hit.appendChild(bar);
  const dur = el('span', `font-size:12.5px;color:${c.faint};width:34px;text-align:right;`, { text: fmt(state.duration) });
  prog.appendChild(elapsed); prog.appendChild(hit); prog.appendChild(dur);
  refs.elapsed = elapsed; refs.duration = dur; refs.fill = fill; refs.knob = knob;
  // --- Draggable scrubbing -------------------------------------------------
  // Pointer-drag the bar to scrub: while the pointer is down we preview the position
  // locally (fill/knob/elapsed follow the finger, snapshots are ignored — see
  // patchProgress) and only commit the real seek on release. A plain tap (down→up
  // without moving) still seeks, so the old click-to-seek behaviour is preserved.
  const ratioAt = (clientX) => { const r = bar.getBoundingClientRect(); return r.width ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0; };
  const previewAt = (ratio) => {
    const p = (ratio * 100).toFixed(2) + '%';
    fill.style.width = p; knob.style.left = p;
    if (state.duration) elapsed.textContent = fmt(ratio * state.duration);
  };
  const onDown = (e) => {
    if (!(state.duration > 0) || state.status === 'error') { seekTo(0); return; } // seekTo flashes the wait/err msg
    e.preventDefault();
    state.scrubbing = true;
    knob.style.width = '18px'; knob.style.height = '18px'; bar.style.height = '8px';
    previewAt(ratioAt(e.clientX));
    try { hit.setPointerCapture(e.pointerId); } catch (_) {}
  };
  const onMove = (e) => { if (state.scrubbing) previewAt(ratioAt(e.clientX)); };
  const onUp = (e) => {
    if (!state.scrubbing) return;
    state.scrubbing = false;
    knob.style.width = '14px'; knob.style.height = '14px'; bar.style.height = '6px';
    seekTo(ratioAt(e.clientX));
  };
  hit.addEventListener('pointerdown', onDown);
  hit.addEventListener('pointermove', onMove);
  hit.addEventListener('pointerup', onUp);
  hit.addEventListener('pointercancel', () => { state.scrubbing = false; knob.style.width = '14px'; knob.style.height = '14px'; bar.style.height = '6px'; patchProgress(); });
  // Live radio has no timeline — replace the scrubber with a "● LIVE" pill.
  if (state.isLive) {
    const live = el('div', 'display:flex;align-items:center;justify-content:center;gap:8px;margin-top:10px;');
    live.appendChild(el('span', 'width:8px;height:8px;border-radius:50%;background:#e0483b;animation:qpulse 1.4s ease-in-out infinite;'));
    live.appendChild(el('span', `font-size:13.5px;font-weight:700;letter-spacing:0.6px;color:#e0483b;`, { text: t.liveLabel }));
    top.appendChild(live);
  } else {
    top.appendChild(prog);
  }

  // Transport is conventionally LTR (prev on the left, next on the right) even when
  // the UI is RTL — so force LTR on the controls row.
  const ctrls = el('div', 'display:flex;align-items:center;justify-content:center;gap:16px;margin-top:10px;direction:ltr;');
  const prevSurahBtn = el('div', `width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};`, { onClick: () => gotoSurah(-1), title: t.aPrevSurah }); prevSurahBtn.classList.add('hoverable'); prevSurahBtn.appendChild(svg(ICON.prevTrack(22)));
  const sb1 = el('div', `width:46px;height:46px;border-radius:50%;border:1.6px solid ${c.line2};display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.text};position:relative;`, { onClick: () => skip(-15), title: t.aBack15 }); sb1.classList.add('hoverable'); sb1.appendChild(svg(ICON.skipBack)); sb1.appendChild(el('span', `position:absolute;font-size:8.5px;font-weight:700;color:${c.text};margin-top:2px;pointer-events:none;`, { text: '15', 'aria-hidden': 'true' }));
  const playBtn = el('div', `width:72px;height:72px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;box-shadow:0 10px 26px -6px ${c.glow}, 0 4px 12px -4px ${c.shadow};`, { onClick: togglePlay });
  const sf1 = el('div', `width:46px;height:46px;border-radius:50%;border:1.6px solid ${c.line2};display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.text};position:relative;`, { onClick: () => skip(15), title: t.aFwd15 }); sf1.classList.add('hoverable'); sf1.appendChild(svg(ICON.skipFwd)); sf1.appendChild(el('span', `position:absolute;font-size:8.5px;font-weight:700;color:${c.text};margin-top:2px;pointer-events:none;`, { text: '15', 'aria-hidden': 'true' }));
  const nextSurahBtn = el('div', `width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};`, { onClick: () => gotoSurah(1), title: t.aNextSurah }); nextSurahBtn.classList.add('hoverable'); nextSurahBtn.appendChild(svg(ICON.nextTrack(22)));
  // Live radio: play/pause with previous/next STATION either side — no seek or skip.
  // Local upload: a standalone file — keep seek/skip, but drop the surah next/prev
  // buttons (there's no surah list to walk).
  if (state.isLive) {
    const stBtn = (dir, icon, label) => { const b = el('div', `width:46px;height:46px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};`, { onClick: () => playRadio(adjacentStation(dir).id), title: label }); b.classList.add('hoverable'); b.appendChild(svg(icon)); return b; };
    ctrls.appendChild(stBtn(-1, ICON.prevTrack(22), t.aPrevStation)); ctrls.appendChild(playBtn); ctrls.appendChild(stBtn(1, ICON.nextTrack(22), t.aNextStation));
  } else if (isLocal) {
    ctrls.appendChild(sb1); ctrls.appendChild(playBtn); ctrls.appendChild(sf1);
  } else {
    ctrls.appendChild(prevSurahBtn); ctrls.appendChild(sb1); ctrls.appendChild(playBtn); ctrls.appendChild(sf1); ctrls.appendChild(nextSurahBtn);
  }
  top.appendChild(ctrls);

  // Volume — a speaker button that expands/collapses a draggable slider (the
  // open state survives in-session navigation via state.volOpen). The canonical
  // value lives in the background, so it also applies while the popup is closed
  // and follows the global Alt+Shift+↑/↓/M shortcuts. Forced LTR like the seek
  // bar: left-to-right growth is the universal volume convention.
  const volWrap = el('div', 'display:flex;align-items:center;justify-content:center;margin-top:6px;direction:ltr;min-height:36px;');
  const volBtn = el('div', `width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;color:${c.sub};flex:none;`, { title: t.tipVolume, 'aria-expanded': String(!!state.volOpen), onClick: () => { state.volOpen = !state.volOpen; renderVolPanel(); } });
  volBtn.classList.add('hoverable');
  volBtn.appendChild(svg(volIcon(19)));
  const volPanel = el('div', 'display:flex;align-items:center;overflow:hidden;transition:max-width .28s cubic-bezier(.22,1,.36,1), opacity .22s ease;');
  const vpct = Math.round(state.volume * 100) + '%';
  const vbar = el('div', `width:148px;height:5px;background:${c.track};border-radius:5px;position:relative;flex:none;`);
  // Keyboard: ←/↓ and →/↑ step 5 %, Home/End = 0/100 % (focusable only while open).
  const vhit = el('div', 'height:28px;display:flex;align-items:center;cursor:pointer;touch-action:none;flex:none;padding:0 8px 0 10px;', { role: 'slider', 'aria-label': t.volume, 'aria-valuemin': '0', 'aria-valuemax': '100' });
  vhit.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 0.05, ArrowUp: 0.05, ArrowLeft: -0.05, ArrowDown: -0.05 }[e.key];
    if (step == null && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault(); e.stopPropagation();   // don't also run the popup-wide arrow keys
    setVol(e.key === 'Home' ? 0 : e.key === 'End' ? 1 : state.volume + step);
  });
  const vfill = el('div', `height:100%;border-radius:5px;background:${c.accent};width:${vpct};`);
  const vknob = el('div', `position:absolute;top:50%;transform:translate(-50%,-50%);left:${vpct};width:12px;height:12px;border-radius:50%;background:#fff;border:2.5px solid ${c.accent};box-shadow:0 1px 4px rgba(0,0,0,0.3);`);
  vbar.appendChild(vfill); vbar.appendChild(vknob); vhit.appendChild(vbar);
  const vlabel = el('span', `font-size:11.5px;font-weight:600;color:${c.faint};width:34px;text-align:left;flex:none;`, { text: vpct });
  volPanel.appendChild(vhit); volPanel.appendChild(vlabel);
  // Drag-to-set: volume commits LIVE while dragging (audible feedback), unlike the
  // seek bar which previews locally and commits on release.
  const vRatioAt = (clientX) => { const r = vbar.getBoundingClientRect(); return r.width ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0; };
  vhit.addEventListener('pointerdown', (e) => { e.preventDefault(); state.volDragging = true; setVol(vRatioAt(e.clientX)); try { vhit.setPointerCapture(e.pointerId); } catch (_) {} });
  vhit.addEventListener('pointermove', (e) => { if (state.volDragging) setVol(vRatioAt(e.clientX)); });
  vhit.addEventListener('pointerup', (e) => { if (!state.volDragging) return; state.volDragging = false; setVol(vRatioAt(e.clientX)); });
  vhit.addEventListener('pointercancel', () => { state.volDragging = false; });
  const renderVolPanel = () => {
    volPanel.style.maxWidth = state.volOpen ? '210px' : '0';
    volPanel.style.opacity = state.volOpen ? '1' : '0';
    vhit.tabIndex = state.volOpen ? 0 : -1;          // a collapsed slider isn't a tab stop
    volBtn.setAttribute('aria-expanded', String(!!state.volOpen));
  };
  renderVolPanel();
  volWrap.appendChild(volBtn); volWrap.appendChild(volPanel);
  top.appendChild(volWrap);
  refs.volBtn = volBtn; refs.volFill = vfill; refs.volKnob = vknob; refs.volPct = vlabel; refs.volSlider = vhit;
  patchVolume();   // sets the slider's ARIA value

  // "Up next" chip — names what the background will play after this track (the
  // next playlist item or the next surah in the active order), so continuous
  // playback is announced rather than a surprise. Purely informational: the
  // next-track transport button is the action, this is just the label. Sits
  // BELOW the volume row so the primary controls stay above the fold. Hidden
  // whenever nothing follows (autoplay off, repeat-one, end-of-surah sleep, a
  // lone upload) — the background computes that truth (snapshot.upNext).
  refs.upNextWrap = null; refs.upNextName = null;
  if (!state.isLive) {
    const un = el('div', `display:${state.upNext ? 'inline-flex' : 'none'};align-items:center;gap:8px;margin:6px auto 0;padding:5px 13px;border-radius:20px;background:${c.chipBg};border:1px solid ${c.line2};max-width:88%;`);
    const ic = el('span', `display:flex;color:${c.accentText};flex:none;`); ic.appendChild(svg(ICON.nextTrack(13)));
    un.appendChild(ic);
    const nm = el('span', `font-size:11.5px;font-weight:600;color:${c.sub};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;`, { text: state.upNext ? t.upNext(state.upNext.title) : '' });
    un.appendChild(nm);
    top.appendChild(un);
    refs.upNextWrap = un; refs.upNextName = nm;
  }

  refs.playBtn = playBtn; refs.seekBar = bar; refs.seekHit = state.isLive ? null : hit; refs.skipBack = sb1; refs.skipFwd = sf1;
  renderPlayButton();   // status-aware (play / pause / loading spinner / retry)
  renderSeekEnabled();  // dim + disable the scrubber + skip buttons until seekable
  patchSeekAria(state.elapsed);
  scroll.appendChild(top);

  // The ayah card (live verse follow-along) is meaningless for a live broadcast (no
  // verse timing, no fixed surah) and for a local upload (no segment data), so skip
  // it in those modes. To change surah, the surah name above is a tappable chip that
  // opens the surah picker — so no separate quick-surah section is needed.
  if (!state.isLive && !isLocal) {
    const ayahCard = el('div', `margin:8px 18px 4px;padding:18px;background:${c.panel2};border:1px solid ${c.line2};border-radius:16px;box-shadow:${cardShadow(0.8)};`);
    scroll.appendChild(ayahCard); refs.ayahCard = ayahCard;
    fillAyahCard();
  }

  // Extra bottom margin: the scroll's qfademask dissolves the last 16px into the
  // pinned tools footer, so the email line needs clearance to stay fully legible.
  scroll.appendChild(kofiButton('14px 18px 22px'));

  // Tools — three pill-cards (Sleep / Repeat / Shuffle). Each shows a clear ON state:
  // an accent-soft fill, accent border and accent text/icon, so what's active reads
  // at a glance (the old flat row only changed the text colour).
  // Pinned footer (not part of the scroll): Sleep / Repeat / Shuffle stay reachable
  // no matter how far the ayah card or Support section scrolls. Opaque panel bg +
  // top shadow so scrolled content visibly slides underneath it.
  const tools = el('div', `display:flex;gap:8px;padding:11px 18px 12px;border-top:1px solid ${c.line};background:${c.panel};box-shadow:0 -6px 20px -8px ${c.shadow};`);
  const toolPill = (icon, labelText, active, onClick) => {
    const pill = el('div', `flex:1;display:flex;flex-direction:column;align-items:center;gap:6px;padding:12px 4px;border-radius:14px;cursor:pointer;border:1.5px solid ${active ? c.accentText : c.line2};background:${active ? c.accentSoft : c.chipBg};color:${active ? c.accentText : c.sub};`, { onClick });
    pill.classList.add('hoverable', 'qrow');
    pill.appendChild(svg(icon));
    const lbl = el('span', 'font-size:11.5px;font-weight:600;white-space:nowrap;', { text: labelText });
    pill.appendChild(lbl);
    pill._lbl = lbl;
    return pill;
  };
  const sleepBtn = toolPill(ICON.moon, state.sleepMin !== 0 ? t.timerOn : t.sleepTimer, state.sleepMin !== 0, () => { state.sleepOpen = true; openSleepSheet(); });
  const repeatBtn = toolPill(ICON.repeat, repeatLabel(), state.repeat !== 'off', toggleRepeat);
  const shufBtn = toolPill(ICON.shuffle, t.shuffle, state.shuffle, toggleShuffle);
  tools.appendChild(sleepBtn); tools.appendChild(repeatBtn); tools.appendChild(shufBtn);
  refs.sleepBtn = sleepBtn; refs.repeatBtn = repeatBtn; refs.repeatLbl = repeatBtn._lbl; refs.shufBtn = shufBtn;

  root.appendChild(scroll);
  root.appendChild(tools);
  return root;
}

function repeatLabel() { const t = L(); return state.repeat === 'one' ? t.repeat1 : state.repeat === 'all' ? t.repeatAll : t.repeat; }
// Re-apply a player tool-pill's ON/OFF styling in place (border + fill + text/icon).
function styleToolPill(pill, active) {
  if (!pill) return; const c = T();
  pill.style.border = `1.5px solid ${active ? c.accentText : c.line2}`;
  pill.style.background = active ? c.accentSoft : c.chipBg;
  pill.style.color = active ? c.accentText : c.sub;
}
function toggleRepeat() { const order = ['off', 'all', 'one']; state.repeat = order[(order.indexOf(state.repeat) + 1) % 3]; savePersisted(); pushSettings(); const t = L(); styleToolPill(refs.repeatBtn, state.repeat !== 'off'); if (refs.repeatLbl) refs.repeatLbl.textContent = repeatLabel(); flash(state.repeat === 'off' ? t.repeatOffMsg : state.repeat === 'all' ? t.repeatAllMsg : t.repeatOneMsg); }
function toggleShuffle() { state.shuffle = !state.shuffle; state.playOrder = state.shuffle ? makeShuffledOrder() : null; savePersisted(); pushSettings(); const t = L(); styleToolPill(refs.shufBtn, state.shuffle); flash(state.shuffle ? t.shuffleOn : t.shuffleOff); }

function fillAyahCard() {
  const card = refs.ayahCard; if (!card) return;
  const c = T(), t = L();
  // The card normally only shows when translations are on, but a load error is
  // always worth surfacing here — so keep it visible in the error state too.
  const visible = state.showTranslation || state.status === 'error';
  card.style.display = visible ? 'block' : 'none';
  if (!visible) { card.innerHTML = ''; return; }
  const v = currentVerse();
  const vlang = verseLangByName(state.verseLang);
  const total = state.verses.length;
  const label = total ? t.ayahOf(v ? v.n : 1, total) : (state.versesSurah === state.surahNum && !total ? t.loading : t.ayah);
  const dir = vlang.rtl ? 'rtl' : 'ltr', align = vlang.rtl ? 'right' : 'left';
  card.innerHTML = '';
  if (state.status === 'error') {
    // Audio failed to load — this card is the most prominent body element, so own
    // the whole error message here (with a retry). Skip the verse header entirely.
    const err = el('div', 'display:flex;align-items:center;gap:10px;');
    const ic = el('div', 'color:#c0473c;flex:none;display:flex;'); ic.appendChild(svg(ICON.alert(22)));
    err.appendChild(ic);
    const missing = state.errorKind === 'missing';
    const etxt = el('div', 'flex:1;min-width:0;');
    etxt.appendChild(el('div', `font-size:13.5px;font-weight:600;color:${c.text};`, { text: t.loadErrorTitle }));
    etxt.appendChild(el('div', `font-size:12.5px;color:${c.faint};margin-top:1px;`, { text: missing ? t.notAvailable : t.loadErrorNote }));
    err.appendChild(etxt);
    // Retrying a file the server doesn't have can't help — offer it for network errors only.
    if (!missing) {
      const retry = el('div', `flex:none;padding:7px 14px;border-radius:20px;background:${c.accent};color:#fff;font-size:12.5px;font-weight:600;cursor:pointer;`, { text: t.retry, onClick: () => play({}) });
      retry.classList.add('hoverable');
      err.appendChild(retry);
    }
    card.appendChild(err);
    return;
  }
  const noSync = !!reciterById(state.reciterId).noSync;
  const hdr = el('div', 'display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;');
  hdr.appendChild(el('span', `font-size:11.5px;font-weight:600;color:${c.label};text-transform:uppercase;letter-spacing:0.5px;`, { text: label }));
  hdr.appendChild(el('span', `font-size:11.5px;font-weight:600;color:${c.accentText};`, { text: state.verseLang }));
  card.appendChild(hdr);
  if (noSync) {
    const badge = el('div', `display:flex;align-items:center;gap:6px;margin-bottom:10px;padding:7px 10px;border-radius:9px;background:${c.chipBg};border:1px solid ${c.line2};`);
    badge.appendChild(el('span', `font-size:11.5px;font-weight:700;color:${c.accentText};white-space:nowrap;`, { text: t.noSyncBadge }));
    badge.appendChild(el('span', `font-size:11.5px;color:${c.faint};line-height:1.4;`, { text: t.noSyncNote }));
    card.appendChild(badge);
  }
  if (v && v.arabic) {
    // 'Amiri Quran' is the Amiri Arabic face declared WITHOUT a unicode-range (see
    // fonts.css): with the range split, a space + waqf-mark pair (in ~42 % of
    // verses) had no single face to shape in and fell back to Times New Roman.
    card.appendChild(el('div', `font-family:'Amiri Quran','Amiri',serif;font-size:23px;line-height:2.0;color:${c.text};text-align:right;direction:rtl;`, { text: v.arabic, lang: 'ar' }));
    if (vlang.tid && v.translation) {
      // Mushaf-style rule between the verse and its translation: hairlines meeting
      // at a small 8-point star, echoing the ayah-marker rosette.
      const rule = el('div', 'display:flex;align-items:center;gap:8px;margin:12px 0 10px;');
      const hair = (toDir) => el('div', `flex:1;height:1px;background:linear-gradient(to ${toDir}, transparent 0%, ${c.line2} 100%);`);
      const star = el('div', `width:11px;height:11px;flex:none;color:${c.accentText};opacity:0.7;`);
      star.innerHTML = `<svg viewBox="0 0 100 100" width="100%" height="100%"><g fill="none" stroke="currentColor" stroke-width="7"><rect x="22" y="22" width="56" height="56"/><rect x="22" y="22" width="56" height="56" transform="rotate(45 50 50)"/></g></svg>`;
      rule.appendChild(hair('right')); rule.appendChild(star); rule.appendChild(hair('left'));
      card.appendChild(rule);
      card.appendChild(el('div', `font-size:13.5px;color:${c.sub};line-height:1.6;text-align:${align};direction:${dir};`, { text: v.translation, lang: vlang.code }));
    }
  } else {
    // total>0 but no verse yet = waiting for sync; versesSurah matching but empty =
    // still fetching; otherwise nothing has played, so prompt to press play.
    const waiting = state.versesSurah === state.surahNum;
    if (!total && (state.status === 'loading' || waiting)) {
      // Placeholder lines shaped like a verse (right-aligned, Arabic) and, when a
      // translation is on, its translation line — instead of a bare "Loading…".
      const sk = el('div', 'display:flex;flex-direction:column;gap:10px;padding:4px 0 2px;', { role: 'status', 'aria-label': t.loadingVerses });
      sk.appendChild(skelBar('92%', 14, 'align-self:flex-end;'));
      sk.appendChild(skelBar('64%', 14, 'align-self:flex-end;'));
      if (vlang.tid) sk.appendChild(skelBar('78%', 10, `margin-top:6px;align-self:${vlang.rtl ? 'flex-end' : 'flex-start'};`));
      card.appendChild(sk);
    } else {
      card.appendChild(el('div', `font-size:13.5px;color:${c.faint};`, { text: total ? '' : t.pressPlay }));
    }
  }
}
function patchAyahCard() { if (state.screen === 'player') fillAyahCard(); }
function patchProgress() {
  if (!refs.fill) return;
  // While the user is dragging the scrubber the bar follows the finger locally;
  // ignore incoming snapshots so they don't yank the knob away mid-drag.
  if (state.scrubbing) return;
  const el2 = state.duration ? Math.min(state.elapsed, state.duration) : state.elapsed; // never show elapsed > duration
  const pct = (state.duration ? el2 / state.duration * 100 : 0).toFixed(2) + '%';
  refs.fill.style.width = pct; refs.knob.style.left = pct;
  refs.elapsed.textContent = fmt(el2); refs.duration.textContent = fmt(state.duration);
  patchSeekAria(el2);
}
// Keep the seek slider's ARIA value in step — in whole seconds, so the attributes
// change about once a second rather than on every ~4 Hz snapshot.
function patchSeekAria(sec) {
  const s = refs.seekHit; if (!s) return;
  const max = Math.round(state.duration || 0), now = Math.min(Math.round(sec || 0), max || Math.round(sec || 0));
  if (s._ariaNow === now && s._ariaMax === max) return;
  s._ariaNow = now; s._ariaMax = max;
  s.setAttribute('aria-valuemax', String(max));
  s.setAttribute('aria-valuenow', String(now));
  s.setAttribute('aria-valuetext', L().aPosOf(fmt(now), fmt(max)));
}
// The big transport button reflects the real status: a spinner while loading, a
// retry arrow (red) after a load error, otherwise play/pause. Built once and
// re-rendered in place on every snapshot so it never goes stale.
function renderPlayButton() {
  const btn = refs.playBtn; if (!btn) return;
  btn.classList.add('qplay'); // hover-lift / press-in animation
  const iconKey = state.status === 'error' ? 'err' : state.status === 'loading' ? 'load' : state.playing ? 'pause' : 'play';
  if (btn._ik !== iconKey) {
    btn.innerHTML = '';
    let icon;
    if (iconKey === 'err') {
      btn.style.background = 'linear-gradient(135deg, #d15347 0%, #b23a30 100%)';
      icon = svg(ICON.retry(28, '#fff'));
    } else if (iconKey === 'load') {
      btn.style.background = accentGradient();
      icon = svg(ICON.spinner(30, '#fff'));
    } else {
      btn.style.background = accentGradient();
      icon = svg(state.playing ? ICON.pauseWhite(26) : ICON.playWhite(28));
    }
    // Morph: when the glyph actually changes (play→pause etc.) the new icon pops in
    // with a springy scale instead of hard-swapping.
    if (btn._ik) icon.classList.add('qpopicon');
    btn._ik = iconKey;
    btn.appendChild(icon);
    btn.setAttribute('aria-label', playLabel(iconKey));
  }
  if (refs.wave) Array.from(refs.wave.children).forEach((s) => { s.style.animationPlayState = state.playing ? 'running' : 'paused'; });
}
// Backwards-compatible alias used by snapshot handling.
function patchPlayButton() { renderPlayButton(); }
// Seeking before the browser knows the duration silently no-ops in the offscreen,
// so reflect that: dim the scrubber and drop the pointer cursor until it's seekable.
function renderSeekEnabled() {
  const seekable = state.duration > 0 && state.status !== 'error';
  if (refs.seekHit) { refs.seekHit.style.cursor = seekable ? 'pointer' : 'default'; refs.seekHit.setAttribute('aria-disabled', String(!seekable)); }
  if (refs.seekBar) refs.seekBar.style.opacity = seekable ? '1' : '0.55';
  // ±15s skip buttons are meaningless without a loaded track — dim to match.
  [refs.skipBack, refs.skipFwd].forEach((b) => { if (b) { b.style.opacity = seekable ? '1' : '0.4'; b.style.cursor = seekable ? 'pointer' : 'default'; } });
}
function patchPlayerHeader() {
  // In live-radio mode the header shows the station, not a reciter — leave it alone.
  // For a local upload, the header (upload glyph + name) is built once and never
  // needs reciter-style patching; a switch to/from local triggers a full rebuild.
  if (!refs.playerReciter || state.isLive || isLocalId(state.reciterId)) return;
  refs.playerReciter.textContent = reciterName();
  // The surah line is a tappable chip (inner span + chevron) for built-in reciters;
  // patch just the name span so the chevron survives. Falls back to the plain line.
  if (refs.playerSurahName) refs.playerSurahName.textContent = surahName();
  else refs.playerSurah.textContent = L().surahLabel(surahName());
  updateAvatarArt(refs.playerAvatar, reciterIndex(state.reciterId), reciterInitials());
  if (refs.playerNoSync) refs.playerNoSync.style.display = reciterById(state.reciterId).noSync ? 'inline-flex' : 'none';
  patchFavoriteBtn();
}
// The player header's context: where the current track comes from.
function playerContext() {
  const t = L();
  if (!state.isLive && state.listId && (state.listId === FAVORITES_ID || playlistById(state.listId))) return { label: t.fromPlaylist, text: playlistName(state.listId) };
  if (state.isLive) return { label: t.nowPlaying, text: t.radioSection };
  if (isLocalId(state.reciterId)) return { label: t.nowPlaying, text: t.myTelawat };
  return { label: t.nowPlaying, text: t.surahOf(Number(state.surahNum) || 1, 114) };
}
function patchPlayerContext() {
  if (!refs.playerCtxText) return;
  const ctx = playerContext();
  if (refs.playerCtxLabel.textContent !== ctx.label) refs.playerCtxLabel.textContent = ctx.label;
  if (refs.playerCtxText.textContent !== ctx.text) refs.playerCtxText.textContent = ctx.text;
}
// Show/relabel/hide the "Up next" chip in place from the mirrored snapshot value.
function patchUpNext() {
  if (!refs.upNextWrap) return;
  if (state.upNext && state.upNext.title) {
    refs.upNextWrap.style.display = 'inline-flex';
    refs.upNextName.textContent = L().upNext(state.upNext.title);
  } else {
    refs.upNextWrap.style.display = 'none';
  }
}
function patchFavoriteBtn() {
  if (!refs.favBtn) return;
  const c = T(), t = L(), fav = isFavoriteCurrent();
  refs.favBtn.style.color = fav ? c.accent : c.sub;
  refs.favBtn.title = fav ? t.tipUnfavorite : t.tipFavorite;
  refs.favBtn.innerHTML = ''; refs.favBtn.appendChild(svg(fav ? ICON.heartFill(20) : ICON.heart(20)));
}

function openSleepSheet() {
  const c = T(), t = L();
  const app = appRoot();
  const overlay = el('div', 'position:absolute;inset:0;background:rgba(5,15,10,0.5);display:flex;align-items:flex-end;z-index:20;animation:qfade .15s ease;', { onClick: closeSleepSheet, tabbable: false });
  overlay.classList.add('qdim');
  const sheet = el('div', `width:100%;background:${c.panel};border-radius:20px 20px 0 0;padding:20px 18px 22px;box-shadow:0 -8px 30px rgba(0,0,0,0.4);`, { onClick: (e) => e.stopPropagation(), tabbable: false });
  sheet.classList.add('qsheet');
  sheet.appendChild(el('div', `width:38px;height:4px;border-radius:4px;background:${c.line2};margin:0 auto 16px;`));
  sheet.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};margin-bottom:14px;`, { text: t.sleepTimer }));
  sleepDefs.forEach(([_, m, key]) => {
    const active = state.sleepMin === m;
    const opt = el('div', `display:flex;align-items:center;justify-content:space-between;padding:13px 14px;border-radius:12px;cursor:pointer;background:${active ? c.accentSoft : 'transparent'};`, { onClick: () => pickSleep(m, t.sleepOpts[key]) }); opt.classList.add('hoverable');
    opt.appendChild(el('span', `font-size:14.5px;font-weight:500;color:${active ? c.accentText : c.text};`, { text: t.sleepOpts[key] }));
    if (active) opt.appendChild(svg(ICON.check(c.accent)));
    sheet.appendChild(opt);
  });
  overlay.appendChild(sheet);
  mountSheet(overlay, sheet, t.sleepTimer, 'sleepSheet');
}
function closeSleepSheet() { state.sleepOpen = false; const s = document.getElementById('sleepSheet'); if (s) { s.remove(); restoreSheetFocus(); } }
function pickSleep(m, label) {
  state.sleepMin = m; applySleepTimer(); savePersisted();
  closeSleepSheet();
  patchSleepPill();
  const t = L();
  flash(m === 0 ? t.sleepOff : t.sleepSet(label));
}
// Re-style the player's Sleep pill from state.sleepMin (also driven by snapshots,
// since the background clears the timer when it fires).
function patchSleepPill() {
  if (!refs.sleepBtn) return;
  const t = L();
  styleToolPill(refs.sleepBtn, state.sleepMin !== 0);
  if (refs.sleepBtn._lbl) refs.sleepBtn._lbl.textContent = state.sleepMin !== 0 ? t.timerOn : t.sleepTimer;
}

/* ----------------------------------------------------------------------------
 * In-popup confirm / prompt sheets. Native window.confirm()/prompt() do NOT work
 * reliably inside an MV3 extension popup (they can no-op or close the popup), so
 * destructive confirms and text input use these bottom sheets instead.
 * -------------------------------------------------------------------------- */
function closeModalSheet() { const s = document.getElementById('modalSheet'); if (s) { s.remove(); restoreSheetFocus(); } }
// Shared bottom-sheet wiring: dialog semantics for screen readers, focus moved into
// the sheet, and handed back to whatever opened it on close (Escape closes too — see
// the keydown handler). Backdrops and the sheet's click guard are tabbable:false.
let sheetReturnFocus = null;
function mountSheet(overlay, sheet, label, id) {
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  if (label) sheet.setAttribute('aria-label', label);
  overlay.id = id;
  sheetReturnFocus = document.activeElement || null;
  appRoot().appendChild(overlay);
  setTimeout(() => {
    if (!overlay.isConnected) return;
    const first = sheet.querySelector('input, [tabindex="0"]');
    try { if (first) first.focus(); } catch (_) {}
  }, 30);
}
function restoreSheetFocus() {
  const f = sheetReturnFocus; sheetReturnFocus = null;
  try { if (f && f.isConnected && f.focus) f.focus(); } catch (_) {}
}
// title, message, confirmLabel, onConfirm. `danger` tints the confirm button red.
function confirmSheet({ title, message, confirmLabel, onConfirm, danger }) {
  const c = T(), t = L();
  const app = appRoot();
  closeModalSheet();
  const overlay = el('div', 'position:absolute;inset:0;background:rgba(5,15,10,0.5);display:flex;align-items:flex-end;z-index:21;animation:qfade .15s ease;', { onClick: closeModalSheet, tabbable: false });
  overlay.classList.add('qdim');
  const sheet = el('div', `width:100%;background:${c.panel};border-radius:20px 20px 0 0;padding:20px 18px 22px;box-shadow:0 -8px 30px rgba(0,0,0,0.4);`, { onClick: (e) => e.stopPropagation(), tabbable: false });
  sheet.classList.add('qsheet');
  sheet.appendChild(el('div', `width:38px;height:4px;border-radius:4px;background:${c.line2};margin:0 auto 16px;`));
  sheet.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};margin-bottom:8px;`, { text: title }));
  if (message) sheet.appendChild(el('div', `font-size:13.5px;color:${c.sub};line-height:1.5;margin-bottom:16px;`, { text: message }));
  const btns = el('div', 'display:flex;gap:10px;margin-top:6px;');
  const cancel = el('div', `flex:1;text-align:center;padding:13px;border-radius:12px;background:${c.chipBg};border:1px solid ${c.line2};color:${c.text};font-size:14.5px;font-weight:600;cursor:pointer;`, { text: t.cancel, onClick: closeModalSheet }); cancel.classList.add('hoverable');
  const ok = el('div', `flex:1;text-align:center;padding:13px;border-radius:12px;background:${danger ? '#c0473c' : c.accent};color:#fff;font-size:14.5px;font-weight:600;cursor:pointer;`, { text: confirmLabel || t.confirm, onClick: () => { closeModalSheet(); onConfirm && onConfirm(); } }); ok.classList.add('hoverable');
  btns.appendChild(cancel); btns.appendChild(ok);
  sheet.appendChild(btns);
  overlay.appendChild(sheet); mountSheet(overlay, sheet, title, 'modalSheet');
}
// title, value, onSubmit(text). A single-line text field with Save/Cancel.
function promptSheet({ title, value, placeholder, onSubmit }) {
  const c = T(), t = L();
  const app = appRoot();
  closeModalSheet();
  const overlay = el('div', 'position:absolute;inset:0;background:rgba(5,15,10,0.5);display:flex;align-items:flex-end;z-index:21;animation:qfade .15s ease;', { onClick: closeModalSheet, tabbable: false });
  overlay.classList.add('qdim');
  const sheet = el('div', `width:100%;background:${c.panel};border-radius:20px 20px 0 0;padding:20px 18px 22px;box-shadow:0 -8px 30px rgba(0,0,0,0.4);`, { onClick: (e) => e.stopPropagation(), tabbable: false });
  sheet.classList.add('qsheet');
  sheet.appendChild(el('div', `width:38px;height:4px;border-radius:4px;background:${c.line2};margin:0 auto 16px;`));
  sheet.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};margin-bottom:14px;`, { text: title }));
  const input = el('input', `width:100%;border:1px solid ${c.line2};outline:none;background:${c.chipBg};color:${c.text};font-family:inherit;font-size:14.5px;padding:12px 13px;border-radius:12px;`, { value: value || '', placeholder: placeholder || '' });
  sheet.appendChild(input);
  const submit = () => { const v = input.value; closeModalSheet(); onSubmit && onSubmit(v); };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  const btns = el('div', 'display:flex;gap:10px;margin-top:16px;');
  const cancel = el('div', `flex:1;text-align:center;padding:13px;border-radius:12px;background:${c.chipBg};border:1px solid ${c.line2};color:${c.text};font-size:14.5px;font-weight:600;cursor:pointer;`, { text: t.cancel, onClick: closeModalSheet }); cancel.classList.add('hoverable');
  const ok = el('div', `flex:1;text-align:center;padding:13px;border-radius:12px;background:${c.accent};color:#fff;font-size:14.5px;font-weight:600;cursor:pointer;`, { text: t.save, onClick: submit }); ok.classList.add('hoverable');
  btns.appendChild(cancel); btns.appendChild(ok);
  sheet.appendChild(btns);
  overlay.appendChild(sheet); mountSheet(overlay, sheet, title, 'modalSheet');
  setTimeout(() => { try { input.focus(); input.select(); } catch (_) {} }, 30);
}

/* ----------------------------------------------------------------------------
 * Add-to-playlist sheet — the heart of the "save to a list" UX.
 *
 * Works for one entry OR many (multi-select). `entries` is an array of tagged
 * entries. With a single entry, each list row shows a live checkmark you can
 * toggle (instant add/remove). With multiple entries, tapping a list ADDS all
 * not-yet-present entries to it (we don't show a tri-state — bulk add is the
 * expected intent), and the row shows how many of the selection it already has.
 * A pinned Favorites row sits on top; "New playlist" sits at the bottom and,
 * once created, immediately receives the entries.
 * onChange (optional) is called after any mutation so callers can refresh rows.
 * -------------------------------------------------------------------------- */
function addToPlaylistSheet(entries, opts) {
  entries = (entries || []).filter(Boolean);
  if (!entries.length) { flash(L().emptyFavoritesMsg); return; }
  opts = opts || {};
  const c = T(), t = L();
  const app = appRoot();
  closeModalSheet();
  const multi = entries.length > 1;

  const overlay = el('div', 'position:absolute;inset:0;background:rgba(5,15,10,0.5);display:flex;align-items:flex-end;z-index:21;animation:qfade .15s ease;', { onClick: closeModalSheet, tabbable: false });
  overlay.classList.add('qdim');
  const sheet = el('div', `width:100%;max-height:78%;display:flex;flex-direction:column;background:${c.panel};border-radius:20px 20px 0 0;padding:18px 0 14px;box-shadow:0 -8px 30px rgba(0,0,0,0.4);`, { onClick: (e) => e.stopPropagation(), tabbable: false });
  sheet.classList.add('qsheet');
  sheet.appendChild(el('div', `width:38px;height:4px;border-radius:4px;background:${c.line2};margin:0 auto 14px;flex:none;`));

  const head = el('div', 'padding:0 18px;flex:none;');
  head.appendChild(el('div', `font-size:16px;font-weight:700;color:${c.text};`, { text: t.addToPlaylistTitle }));
  head.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:2px;`, { text: multi ? t.selectedCount(entries.length) : truncMid(entryLabelLine(entries[0]), 42) }));
  sheet.appendChild(head);

  const listWrap = el('div', 'flex:1;overflow-y:auto;padding:12px 12px 4px;min-height:0;'); listWrap.className = 'qscroll';
  sheet.appendChild(listWrap);

  // One selectable list row. id is FAVORITES_ID or a playlist id.
  function listRow(id) {
    const isFav = id === FAVORITES_ID;
    const items = playlistItems(id) || [];
    const present = entries.filter((e) => items.some((x) => sameEntry(x, e))).length;
    const allIn = present === entries.length;
    const row = el('div', `display:flex;align-items:center;gap:12px;padding:11px 12px;border-radius:13px;cursor:pointer;`);
    row.classList.add('hoverable', 'qrow');
    // Tile: heart for favorites, the mosaic cover for playlists (same art as the hub).
    let tile;
    if (isFav) {
      tile = el('div', `width:40px;height:40px;border-radius:11px;background:${c.accentSoft};display:flex;align-items:center;justify-content:center;color:${c.accentText};flex:none;`);
      tile.appendChild(svg(ICON.heartFill(19)));
    } else {
      tile = playlistCoverNode(id, 40);
    }
    row.appendChild(tile);
    const mid = el('div', 'flex:1;min-width:0;');
    mid.appendChild(el('div', `font-size:14.5px;font-weight:600;color:${c.text};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: playlistName(id) }));
    const sub = multi
      ? (present ? `${present}/${entries.length} ${t.alreadyInList.toLowerCase()}` : t.playlistCount(playlistCount(id)))
      : t.playlistCount(playlistCount(id));
    mid.appendChild(el('div', `font-size:12.5px;color:${c.sub};margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`, { text: sub }));
    row.appendChild(mid);
    // Trailing state: single -> toggle check; multi -> plus / all-in check.
    const box = el('div', `width:26px;height:26px;border-radius:8px;display:flex;align-items:center;justify-content:center;flex:none;border:1.8px solid ${allIn ? c.accent : c.line2};background:${allIn ? c.accent : 'transparent'};color:#fff;`);
    if (allIn) box.appendChild(svg(ICON.check('#fff')));
    else if (multi) { box.style.border = 'none'; box.style.color = c.accentText; box.appendChild(svg(ICON.plus(20))); }
    row.appendChild(box);

    row.addEventListener('click', () => {
      if (multi) {
        // Bulk add every not-yet-present entry. If all are already in, toggle off
        // (remove the whole selection) so a mistaken tap is undoable.
        if (allIn) { entries.forEach((e) => removeEntryFromPlaylist(id, e)); flash(t.removedFromList(playlistName(id))); }
        else { let added = 0; entries.forEach((e) => { if (addEntryToPlaylist(id, e)) added++; }); flash(added ? t.addedToCount(added, playlistName(id)) : t.alreadyInList); }
      } else {
        const on = toggleEntryInPlaylist(id, entries[0]);
        flash(on ? t.addedToList(playlistName(id)) : t.removedFromList(playlistName(id)));
      }
      rebuildRows();
      opts.onChange && opts.onChange();
    });
    return row;
  }

  function rebuildRows() {
    listWrap.innerHTML = '';
    listWrap.appendChild(listRow(FAVORITES_ID));
    (state.playlists || []).forEach((p) => listWrap.appendChild(listRow(p.id)));
  }
  rebuildRows();

  // "New playlist" — creates a list and immediately adds the entries to it.
  const newBtn = el('div', `display:flex;align-items:center;gap:12px;margin:6px 18px 2px;padding:13px 12px;border-radius:13px;border:1.5px dashed ${c.accent};color:${c.accentText};cursor:pointer;flex:none;`, { onClick: () => {
    promptSheet({ title: t.createPlaylist, placeholder: t.playlistNamePlaceholder, onSubmit: (name) => {
      const p = createPlaylist(name);
      let added = 0; entries.forEach((e) => { if (addEntryToPlaylist(p.id, e)) added++; });
      flash(t.playlistCreated(p.name));
      // Reopen the add sheet so the user sees the new list checked (smooth continuity).
      addToPlaylistSheet(entries, opts);
      opts.onChange && opts.onChange();
    }});
  }});
  newBtn.classList.add('hoverable');
  const nplus = el('div', `width:40px;height:40px;border-radius:11px;background:${c.accentSoft};display:flex;align-items:center;justify-content:center;flex:none;`); nplus.appendChild(svg(ICON.plus(20)));
  newBtn.appendChild(nplus);
  newBtn.appendChild(el('div', `font-size:14.5px;font-weight:600;`, { text: t.newPlaylist }));
  sheet.appendChild(newBtn);

  // Done — closes the sheet (changes are already applied live).
  const done = el('div', `margin:12px 18px 0;text-align:center;padding:13px;border-radius:12px;background:${c.accent};color:#fff;font-size:14.5px;font-weight:600;cursor:pointer;flex:none;`, { text: t.done, onClick: closeModalSheet }); done.classList.add('hoverable');
  sheet.appendChild(done);

  overlay.appendChild(sheet); mountSheet(overlay, sheet, t.tipAddToPlaylist, 'modalSheet');
}

// A human label line for an entry (used as the add-sheet subtitle for one item).
function entryLabelLine(e) {
  if (!e) return '';
  if (e.kind === 'local') { const u = uploadById(e.uploadId); return u ? u.name : L().telawaMissing; }
  const r = reciterById(e.reciterId); const ch = chapterByNum(e.surahNum);
  return L().surahLabel(ch ? chapterName(ch) : e.surahNum) + ' · ' + reciterLabel(r);
}
// Middle-ellipsis so both ends of a long label stay readable.
function truncMid(s, max) {
  s = String(s || ''); if (s.length <= max) return s;
  const keep = max - 1, head = Math.ceil(keep / 2), tail = Math.floor(keep / 2);
  return s.slice(0, head) + '…' + s.slice(s.length - tail);
}

// Segmented Light / Dark theme control. Each half previews its mode with a tiny
// sun/moon glyph; the active half is filled with the accent gradient.
function themeSegment() {
  const c = T(), t = L();
  const seg = el('div', `display:flex;gap:4px;padding:4px;border-radius:14px;background:${c.chipBg};border:1px solid ${c.line2};`);
  const mk = (mode, label, icon) => {
    const active = state.theme === mode;
    const half = el('div', `flex:1;display:flex;align-items:center;justify-content:center;gap:8px;padding:9px 6px;border-radius:11px;cursor:pointer;font-size:13.5px;font-weight:600;color:${active ? '#fff' : c.sub};background:${active ? accentGradient() : 'transparent'};box-shadow:${active ? cardShadow(0.6) : 'none'};`, { onClick: () => { if (state.theme === mode) return; state.theme = mode; savePersisted(); state._fadeBuild = true; buildScreen(); } });
    half.classList.add('hoverable');
    half.appendChild(svg(icon(active ? '#fff' : c.sub)));
    half.appendChild(el('span', '', { text: label }));
    return half;
  };
  seg.appendChild(mk('light', t.themeLight || 'Light', ICON.sun));
  seg.appendChild(mk('dark', t.themeDark || 'Dark', ICON.moonSmall));
  return seg;
}
// A row of accent-color swatches. Tapping one recolors the whole app instantly.
function accentSwatchRow() {
  const c = T();
  const row = el('div', 'display:flex;gap:12px;flex-wrap:wrap;');
  Object.keys(ACCENTS).forEach((key) => {
    const active = state.accent === key;
    const sw = el('div', `width:38px;height:38px;border-radius:50%;cursor:pointer;display:flex;align-items:center;justify-content:center;background:${ACCENTS[key].swatch};box-shadow:0 0 0 ${active ? '2.5px' : '0'} ${c.bg}, 0 0 0 ${active ? '4.5px' : '0'} ${ACCENTS[key].swatch};transition:box-shadow .15s ease;`, { title: ACCENTS[key].name, onClick: () => {
      if (state.accent === key) return;
      state.accent = key; savePersisted();
      flash((L().accentMsg && L().accentMsg(accentColorLabel(key))) || ACCENTS[key].name);
      state._fadeBuild = true;
      buildScreen();
    }});
    sw.classList.add('hoverable');
    if (active) sw.appendChild(svg(ICON.check('#fff')));
    row.appendChild(sw);
  });
  return row;
}
// Localized display name for an accent (falls back to the English name in ACCENTS).
function accentColorLabel(key) {
  const t = L();
  return (t.accentNames && t.accentNames[key]) || (ACCENTS[key] && ACCENTS[key].name) || key;
}

function settingsScreen() {
  const c = T(), t = L();
  const root = el('div', 'display:flex;flex-direction:column;min-height:0;height:100%;');
  root.appendChild(headerSimple(t.settings, () => go('home')));
  const scroll = el('div', 'flex:1;overflow-y:auto;padding:16px 18px 20px;'); scroll.className = 'qscroll qfademask qstagger';

  const sectionLabel = (txt, mt) => el('div', `font-size:11.5px;font-weight:800;color:${c.label};text-transform:uppercase;letter-spacing:1px;margin:${mt};`, { text: txt });
  const card = () => el('div', `background:${c.panel2};border:1px solid ${c.line2};border-radius:16px;overflow:hidden;box-shadow:${cardShadow(0.8)};`);
  const divider = () => el('div', `height:1px;background:${c.line2};margin:0 14px;`);
  const chipRow = (title, options, selected, onPick, labels) => {
    const wrap = el('div', 'padding:12px 14px;');
    wrap.appendChild(el('div', `font-size:14.5px;font-weight:500;color:${c.text};margin-bottom:10px;`, { text: title }));
    const chips = el('div', 'display:flex;gap:8px;flex-wrap:wrap;');
    options.forEach((name, i) => { const active = selected === name; const setChip = el('div', `padding:8px 15px;border-radius:20px;font-size:13.5px;font-weight:500;cursor:pointer;border:1.5px solid ${active ? c.accentText : c.chipBorder};color:${active ? c.accentText : c.sub};background:${active ? c.accentSoft : c.chipBg};`, { text: (labels && labels[i]) || name, onClick: () => onPick(name) }); setChip.classList.add('qchip'); chips.appendChild(setChip); });
    wrap.appendChild(chips); return wrap;
  };

  // A toggle row whose switch updates itself in place (no screen rebuild).
  const togRow = (title, sub, getVal, onToggle) => {
    const row = el('div', 'display:flex;align-items:center;gap:12px;padding:14px;');
    const txt = el('div', 'flex:1;'); txt.appendChild(el('div', `font-size:14.5px;font-weight:500;color:${c.text};`, { text: title })); txt.appendChild(el('div', `font-size:12.5px;color:${c.faint};margin-top:1px;`, { text: sub }));
    const tog = makeToggle(getVal(), () => { onToggle(); tog._setOn(getVal()); }, title);
    row.appendChild(txt); row.appendChild(tog);
    return row;
  };

  scroll.appendChild(sectionLabel(t.appearance, '2px 0 8px'));
  const c1 = card();
  // Theme — a segmented Light/Dark control (clearer than a bare toggle, and it
  // previews both options). Flipping recolours the whole UI, so it rebuilds.
  const trow = el('div', 'padding:13px 14px 14px;');
  trow.appendChild(el('div', `font-size:14.5px;font-weight:500;color:${c.text};margin-bottom:11px;`, { text: t.theme || t.darkMode }));
  trow.appendChild(themeSegment());
  c1.appendChild(trow);
  c1.appendChild(divider());
  // Accent color — a row of tappable swatches that recolor the whole app.
  const arow = el('div', 'padding:13px 14px 15px;');
  arow.appendChild(el('div', `font-size:14.5px;font-weight:500;color:${c.text};margin-bottom:12px;`, { text: t.accentColor || 'Accent color' }));
  arow.appendChild(accentSwatchRow());
  c1.appendChild(arow);
  scroll.appendChild(c1);

  scroll.appendChild(sectionLabel(t.appLanguage, '20px 0 8px'));
  const c2 = card(); c2.appendChild(chipRow(t.appLanguageSub, APP_LANGS, state.appLang, (n) => { state.appLang = n; savePersisted(); flash(L().appLangMsg(L().langNames[n] || n)); buildScreen(); }, APP_LANGS.map((l) => LANG_SELF_NAMES[l]))); scroll.appendChild(c2);

  scroll.appendChild(sectionLabel(t.playback, '20px 0 8px'));
  const c3 = card();
  c3.appendChild(togRow(t.autoplay, t.autoplaySub, () => state.autoplay, () => { state.autoplay = !state.autoplay; savePersisted(); pushSettings(); }));
  scroll.appendChild(c3);

  scroll.appendChild(sectionLabel(t.translation, '20px 0 8px'));
  const c4 = card();
  c4.appendChild(togRow(t.showTranslation, t.showTranslationSub, () => state.showTranslation, () => { state.showTranslation = !state.showTranslation; savePersisted(); patchAyahCard(); }));
  c4.appendChild(divider());
  c4.appendChild(chipRow(t.verseLanguage, VERSE_LANGS.map((l) => l.name), state.verseLang, (n) => { state.verseLang = n; savePersisted(); reloadVerses(); flash(L().verseLangMsg(L().langNames[n] || n)); buildScreen(); }, VERSE_LANGS.map((l) => LANG_SELF_NAMES[l.name])));
  scroll.appendChild(c4);

  // Where favorites/playlists/settings live: they roam with the Chrome profile
  // (uploads are the exception — the My Telawat screen says so itself).
  if (hasChromeSync) scroll.appendChild(el('div', `font-size:12.5px;color:${c.faint};line-height:1.5;margin:10px 4px 0;`, { text: t.syncNote }));

  // Support CTA lives at the BOTTOM now — settings come first, the ask comes after.
  scroll.appendChild(kofiButton('24px 0 6px'));
  scroll.appendChild(el('div', `text-align:center;font-size:12.5px;color:${c.label};margin-top:14px;`, { text: t.version }));
  root.appendChild(scroll);
  return root;
}

function patchToast() {
  const node = refs.toast; if (!node) return;
  const c = T();
  if (!state.toast) { node.style.display = 'none'; node.innerHTML = ''; return; }
  node.style.cssText = `position:absolute;bottom:18px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:12px;max-width:92%;background:${c.toastBg};color:#fff;font-size:13.5px;font-weight:500;padding:10px 18px;border-radius:22px;box-shadow:0 8px 22px rgba(0,0,0,0.4);white-space:nowrap;z-index:80;animation:qtoast .25s ease;`;
  node.innerHTML = '';
  node.appendChild(el('span', 'overflow:hidden;text-overflow:ellipsis;min-width:0;', { text: state.toast }));
  if (state.toastUndo) {
    // Hairline divider + a bold Undo action. Tapping runs the stored callback
    // and drops the toast immediately (the removal is already applied, so undo
    // simply puts the thing back).
    node.appendChild(el('span', 'width:1px;align-self:stretch;background:rgba(255,255,255,0.28);flex:none;'));
    node.appendChild(el('span', 'flex:none;font-weight:800;letter-spacing:0.2px;cursor:pointer;color:#fff;', { text: state.toastAction || L().undo, onClick: () => {
      const fn = state.toastUndo;
      state.toast = ''; state.toastUndo = null;
      if (toastTimer) clearTimeout(toastTimer);
      patchToast();
      if (fn) fn();
    }}));
  }
}

/* ----------------------------------------------------------------------------
 * Boot
 * -------------------------------------------------------------------------- */
let chaptersLoaded = false;
async function loadChapters() {
  try {
    const d = await fetchJSON('https://api.quran.com/api/v4/chapters?language=en');
    chapters = d.chapters.map((c) => ({ num: String(c.id), name: c.name_simple, arabic: c.name_arabic, ayahs: c.verses_count }));
    chaptersLoaded = true;
    pushSettings(); // give the background the full 114-surah order for auto-advance
    // Rebuild list screens so the full 114 surahs (and proper favorite names) appear.
    if (state.screen === 'browse' || state.screen === 'surahs' || state.screen === 'favorites' || state.screen === 'playlists' || state.screen === 'playlistDetail') buildScreen();
    else if (state.screen === 'home' || state.screen === 'player') { patchHomeLastPlayed(); patchPlayerHeader(); }
  } catch (_) {
    // Offline / API down: we keep the 4-surah fallback. Only nag if the user is on a
    // surah-list screen where the gap is visible — silent on home/player.
    if (state.screen === 'browse' || state.screen === 'surahs') flash(L().offlineMsg);
  }
}

// Playback keys while the popup is open: ↑/↓ nudge volume by 5%, M mutes/unmutes,
// ←/→ skip 15s back/forward (matching the on-screen ±15 buttons; always LTR
// semantics — → is forward even in RTL, like the seek bar). (The Alt+Shift+Up/
// Down/M shortcuts declared in the manifest's "commands" work browser-wide,
// popup closed included — these are the popup-local complements.)
// Ignored while typing in a field, and when a modifier is held (browser combos).
document.addEventListener('keydown', (e) => {
  // Escape closes the topmost bottom sheet — from anywhere, including the
  // rename/new-playlist text field.
  if (e.key === 'Escape') {
    if (document.getElementById('modalSheet')) { e.preventDefault(); closeModalSheet(); return; }
    if (document.getElementById('sleepSheet')) { e.preventDefault(); closeSleepSheet(); return; }
  }
  const tag = ((e.target && e.target.tagName) || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === 'ArrowUp') { e.preventDefault(); nudgeVol(0.05); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); nudgeVol(-0.05); }
  else if (e.key === 'm' || e.key === 'M') toggleMuteVol();
  else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const fwd = e.key === 'ArrowRight';
    // Same conditions under which the on-screen skip buttons act: a loaded,
    // seekable track (live radio has no timeline; skip() no-ops on error/unloaded).
    // Only then is the key consumed — otherwise it keeps its normal job (scrolling
    // a horizontal chip row, moving a caret).
    if (state.duration > 0 && state.status !== 'error' && !state.isLive) {
      e.preventDefault();
      skip(fwd ? 15 : -15);
      flash(fwd ? '+15s' : '−15s');
    }
  }
});

(async function init() {
  const saved = await loadPersisted();
  Object.keys(saved).forEach((k) => { if (saved[k] !== undefined) state[k] = saved[k]; });
  state.toast = ''; state.sleepOpen = false; state.search = '';
  state.volOpen = false; state.volDragging = false;

  // Cross-device sync: adopt a newer mirror from another computer BEFORE the
  // migrations below, so synced favorites/playlists get the same pruning.
  await bootSync();

  // Load user uploads from IndexedDB, then migrate/prune favorites (drops local
  // favorites whose upload was deleted; upgrades legacy bare favorites).
  // Read the uploads ONCE, then migrate/prune favorites and playlists against that
  // list. If IndexedDB can't be read, nothing is pruned (uploadIds stays null).
  let uploadIds = null;
  if (typeof TelawatDB !== 'undefined') {
    try { state.uploads = await TelawatDB.listUploadsStrict(); uploadIds = new Set(state.uploads.map((u) => u.id)); }
    catch (_) { state.uploads = []; }
  }
  await migrateFavorites(uploadIds);
  await migratePlaylists(uploadIds);

  // Sync to whatever the background is currently playing (or recently errored on).
  const snap = await getSnapshot();
  // Volume mirrors the background's persisted value regardless of playback state.
  if (snap && typeof snap.volume === 'number') state.volume = snap.volume;
  if (snap && typeof snap.prevVolume === 'number' && snap.prevVolume > 0) state.prevVolume = snap.prevVolume;
  // The sleep timer is owned (and cleared when it fires) by the background.
  if (snap && typeof snap.sleepMin === 'number') state.sleepMin = snap.sleepMin;
  if (snap && (snap.playing || snap.status === 'ready' || snap.status === 'loading' || snap.status === 'error')) {
    state.reciterId = snap.reciterId; state.surahNum = String(snap.surahNum);
    state.playing = snap.playing; state.elapsed = snap.elapsed || 0; state.duration = snap.duration || 0;
    state.curAyahKey = snap.curAyahKey; state.status = snap.status; state.errorKind = snap.errorKind || null;
    state.isLive = !!snap.isLive; state.lastRadio = !!snap.isLive;
    if (snap.isLive && snap.stationId) state.stationId = snap.stationId;
    if (typeof snap.reqId === 'number') lastReqId = snap.reqId;
    // Its resumed-at toast (if any) belonged to an earlier open of the popup.
    if (typeof snap.reqId === 'number') state.resumeToastReq = snap.reqId;
    state.upNext = snap.upNext || null;
    state.listId = snap.listId || null;
    state.hasPlayed = true;
    // A RESTORED snapshot (the background came back from storage after a long
    // pause: paused at the saved spot, resumable) lands on home as usual; only a
    // session whose audio is still loaded reopens the player.
    if (!snap.restored) state.screen = 'player';
    // The background's track is the newest truth (it may have auto-advanced while
    // the popup was closed) — make it the persisted "last played" too.
    savePersisted();
  }
  state.prevReciterId = state.reciterId;

  document.body.style.background = T().bg;
  buildScreen();
  pushSettings();   // sync settings to the (possibly freshly-restarted) background SW
  loadChapters();   // re-pushes settings with the full surah order once loaded
  ensureVerses();
  refreshListenLog(true);   // streak data (patches the home strip when it lands)
})();


