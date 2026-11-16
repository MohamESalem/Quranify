/* Surah availability per built-in reciter.
 *
 * Quran.com has no audio for some reciter/surah pairs: its per-surah endpoint
 * (the one offscreen.js calls) answers 404 "Audio file for this surah is
 * missing". Listing those gaps here lets the pickers grey them out and lets
 * next/prev/auto-advance step over them instead of stopping on an error.
 *
 * Loaded as a classic script in BOTH the popup (script tag) and the background
 * service worker (importScripts), so it attaches one global, QuranCatalog.
 *
 * The GAPS table is generated — refresh it with:  node test/catalog-check.js --write
 * Reciters played through URL_OVERRIDES (offscreen.js) bypass the API and are
 * checked separately by that script (--overrides). */
(function (root) {
  'use strict';

  // reciterId -> missing surah numbers as comma-separated ranges.
  var GAPS = {
    /* @gaps-start */
    20: '7',   // Sudais and Shuraim
    21: '28',   // Abdul Azeez al-Ahmad
    25: '39',   // Madinah Taraweeh 1419
    26: '6,33',   // Mohammad al-Mehysni
    28: '2,5-6,9-11,16,22,24,26-35,38,41-43,46,49,51-54,57-58,60-66,68,70-72,74,76-77',   // Ibraheem al-Jibreen
    35: '2-24,26-33,35-37,40-43,48-54,62-69,71,87-114',   // Saleh al-Taleb
    45: '47',   // Makkah Taraweeh 1425
    53: '2,6,112',   // Muhammad al-Haidan
    73: '29',   // Madinah Taraweeh 1428
    74: '78-114',   // Shawqy Hamed
    81: '76-77',   // Adel al-Kalbani
    85: '8,21,27,29-30,32-38,41-44,63,67,74,77-78,80-87,90-114',   // Hatem Farid
    113: '2-13,16,20,24-25,28,30-31,33-34,36-37,39-43,46-48,52-54,58-61,67-68,70-71,79-80,82',   // Ahmad al-Hudhaify
    116: '35,49',   // Idris Abkar
    119: '2-14,16,18,20,24,26-27,29,32-36,38-41,43-45,48-51,55-57,62-66,72-77'   // Muhammad Khaleel
    /* @gaps-end */
  };

  var parsed = {};
  function missingSet(id) {
    if (parsed[id]) return parsed[id];
    var set = {};
    String(GAPS[id] || '').split(',').forEach(function (part) {
      if (!part) return;
      var ab = part.split('-'), a = Number(ab[0]), b = ab.length > 1 ? Number(ab[1]) : a;
      for (var n = a; n <= b; n++) set[n] = true;
    });
    parsed[id] = set;
    return set;
  }

  // True unless the catalogue knows this pair is missing. Local uploads ("u_…"
  // ids) and complete reciters are always available.
  function surahAvailable(reciterId, surahNum) {
    var id = Number(reciterId);
    if (!isFinite(id) || !GAPS[id]) return true;
    return !missingSet(id)[Number(surahNum)];
  }

  root.QuranCatalog = { surahAvailable: surahAvailable, GAPS: GAPS };
})(typeof self !== 'undefined' ? self : this);
