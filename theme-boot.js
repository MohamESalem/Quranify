/* Paints the popup background in the user's theme colour before anything else
 * runs, so a light-theme user no longer sees the dark default flash on every open.
 * popup.js stores the colour (localStorage 'quranifyBootBg') on each screen build.
 * Keep it tiny and synchronous: it is the only script in <head>. */
try {
  var bootBg = localStorage.getItem('quranifyBootBg');
  if (bootBg && /^#[0-9a-f]{3,8}$/i.test(bootBg)) document.documentElement.style.setProperty('--bootBg', bootBg);
} catch (e) { /* storage unavailable: keep the default */ }
