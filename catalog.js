/* Shared catalogue: surah availability per built-in reciter, and the live radio
 * stations.
 *
 * Quran.com has no audio for some reciter/surah pairs: its per-surah endpoint
 * (the one offscreen.js calls) answers 404 "Audio file for this surah is
 * missing". Listing those gaps here lets the pickers grey them out and lets
 * next/prev/auto-advance step over them instead of stopping on an error. Where
 * mp3quran.net carries the same reciter, FILLS plays the missing surahs from
 * there instead, so they stop being gaps at all.
 *
 * Loaded as a classic script in the popup and the offscreen document (script
 * tags) and in the background service worker (importScripts), so it attaches one
 * global, QuranCatalog.
 *
 * The GAPS table is generated — refresh it with:  node test/catalog-check.js --write
 * Reciters played through URL_OVERRIDES (offscreen.js), the FILLS sets and the
 * radio stations are probed by that script's --overrides / --radio flags. */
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

  // Gap fills, hand-maintained: the same reciter's Hafs murattal set on
  // mp3quran.net, used ONLY for surahs listed in GAPS. `lacks` = surahs that set
  // doesn't have either (those stay gaps). Each mapping was checked by name in
  // both catalogues. Pairs whose names only loosely match (53 al-Haidan vs
  // al-Luhaidan, 119 Muhammad Khaleel vs Khalil al-Qari) are deliberately left
  // out. The filled files are a different recording session, without verse
  // timings (verse sync only ever applies to Quran.com's own files).
  var FILLS = {
    20: { base: 'https://cdn.mp3quran.net/audio/abdulrahman-sudais/r1/' },   // Sudais (for the Sudais & Shuraim set)
    21: { base: 'https://cdn.mp3quran.net/audio/abdulaziz-ahmad/r1/' },
    26: { base: 'https://cdn.mp3quran.net/audio/muhammad-muhaisni/r1/' },
    28: { base: 'https://cdn.mp3quran.net/audio/ibrahim-jibreen/r1/', lacks: '5,9,11,28-29,42-43' },
    81: { base: 'https://cdn.mp3quran.net/audio/adel-kalbani/r1/' },
    85: { base: 'https://cdn.mp3quran.net/audio/hatem-waer/r1/' },
    113: { base: 'https://cdn.mp3quran.net/audio/ahmad-hudhaifi/r1/', lacks: '33,37,40,46' },
    116: { base: 'https://cdn.mp3quran.net/audio/idrees-abkar/r1/' }
  };

  function rangeSet(spec) {
    var set = {};
    String(spec || '').split(',').forEach(function (part) {
      if (!part) return;
      var ab = part.split('-'), a = Number(ab[0]), b = ab.length > 1 ? Number(ab[1]) : a;
      for (var n = a; n <= b; n++) set[n] = true;
    });
    return set;
  }
  var parsed = {}, parsedLacks = {};
  function missingSet(id) { return parsed[id] || (parsed[id] = rangeSet(GAPS[id])); }
  function lacksSet(id) { return parsedLacks[id] || (parsedLacks[id] = rangeSet(FILLS[id] && FILLS[id].lacks)); }

  // The mp3quran URL to play a Quran.com gap from, or null when the pair isn't a
  // gap (play it from Quran.com as usual) or no fill covers it.
  function fillUrl(reciterId, surahNum) {
    var id = Number(reciterId), n = Number(surahNum);
    if (!isFinite(id) || !GAPS[id] || !FILLS[id] || !missingSet(id)[n] || lacksSet(id)[n]) return null;
    return FILLS[id].base + String(n).padStart(3, '0') + '.mp3';
  }

  // True unless the catalogue knows this pair is missing everywhere. Local
  // uploads ("u_…" ids) and complete reciters are always available.
  function surahAvailable(reciterId, surahNum) {
    var id = Number(reciterId);
    if (!isFinite(id) || !GAPS[id]) return true;
    return !missingSet(id)[Number(surahNum)] || !!fillUrl(id, surahNum);
  }

  /* --------------------------------------------------------------------------
   * Live radio stations. Every stream is continuous MP3. `reciter` borrows the
   * localized name from the popup's reciter list; other stations carry their own
   * names. `handoffMs` marks a relay that cuts each connection (the Cairo relay
   * drops at ~121 s), so the offscreen document opens a fresh one before that.
   * The mp3quran.net streams (backup.qurango.net) held 200 s connections without
   * a cut when measured; their servers do answer ~1 in 3 connection attempts with
   * an HTTP 500, which the offscreen reconnect retries through.
   * ------------------------------------------------------------------------ */
  var QG = 'https://backup.qurango.net/radio/';
  var STATIONS = [
    { id: 'cairo', group: 'stations', url: 'https://quran.yousefheiba.com/api/radio', handoffMs: 100000,
      names: { en: 'Holy Quran Radio, Cairo', ar: 'إذاعة القرآن الكريم من القاهرة', ur: 'قرآن کریم ریڈیو، قاہرہ', fr: 'Radio du Saint Coran, Le Caire' } },
    { id: 'saudi', group: 'stations', url: 'https://stream.radiojar.com/0tpy1h0kxtzuv',
      names: { en: 'Holy Quran Radio, Saudi Arabia', ar: 'إذاعة القرآن الكريم من السعودية', ur: 'قرآن کریم ریڈیو، سعودی عرب', fr: 'Radio du Saint Coran, Arabie saoudite' } },
    { id: 'mix', group: 'stations', url: QG + 'mix',
      names: { en: 'Various reciters', ar: 'تلاوات متنوعة', ur: 'مختلف قراء کی تلاوتیں', fr: 'Récitateurs variés' } },
    { id: 'salma', group: 'stations', url: QG + 'salma',
      names: { en: 'Moving recitations', ar: 'تلاوات خاشعة', ur: 'خشوع بھری تلاوتیں', fr: 'Récitations recueillies' } },

    { id: 'r-basit-mj', group: 'reciters', reciter: 1, url: QG + 'abdulbasit_abdulsamad_mojawwad' },
    { id: 'r-basit', group: 'reciters', reciter: 2, url: QG + 'abdulbasit_abdulsamad' },
    { id: 'r-husary', group: 'reciters', reciter: 6, url: QG + 'mahmoud_khalil_alhussary' },
    { id: 'r-minshawi-mj', group: 'reciters', reciter: 8, url: QG + 'mohammed_siddiq_alminshawi_mojawwad' },
    { id: 'r-minshawi', group: 'reciters', reciter: 9, url: QG + 'mohammed_siddiq_alminshawi' },
    { id: 'r-tablawi', group: 'reciters', reciter: 91, url: QG + 'mohammad_altablaway' },
    { id: 'r-mustafa-ismail', group: 'reciters', reciter: 88, url: QG + 'mustafa_ismail' },
    { id: 'r-banna', group: 'reciters', reciter: 129, url: QG + 'mahmoud_ali__albanna' },
    { id: 'r-afasy', group: 'reciters', reciter: 7, url: QG + 'mishary_alafasi' },
    { id: 'r-sudais', group: 'reciters', reciter: 3, url: QG + 'abdulrahman_alsudaes' },
    { id: 'r-shuraim', group: 'reciters', reciter: 10, url: QG + 'saud_alshuraim' },
    { id: 'r-maher', group: 'reciters', reciter: 159, url: QG + 'maher' },
    { id: 'r-dosari', group: 'reciters', reciter: 174, url: QG + 'yasser_aldosari' },
    { id: 'r-juhany', group: 'reciters', reciter: 162, url: QG + 'abdullah_aljohany' },
    { id: 'r-ghamdi', group: 'reciters', reciter: 13, url: QG + 'saad_alghamdi' },
    { id: 'r-shatri', group: 'reciters', reciter: 4, url: QG + 'shaik_abu_bakr_al_shatri' },
    { id: 'r-ajamy', group: 'reciters', reciter: 19, url: QG + 'ahmad_alajmy' },
    { id: 'r-qatami', group: 'reciters', reciter: 104, url: QG + 'nasser_alqatami' },
    { id: 'r-abbad', group: 'reciters', reciter: 14, url: QG + 'fares_abbad' },
    { id: 'r-abkar', group: 'reciters', reciter: 116, url: QG + 'idrees_abkr' },
    { id: 'r-basfar', group: 'reciters', reciter: 163, url: QG + 'abdullah_basfer' },
    { id: 'r-mousa', group: 'reciters', reciter: 243, url: QG + 'abdullah_almousa' },

    { id: 'tafsir', group: 'tafsir', url: QG + 'tafseer',
      names: { en: 'Quran tafsir', ar: 'تفسير القرآن الكريم', ur: 'تفسیرِ قرآن', fr: 'Tafsir du Coran' } },
    { id: 'tafsir-mukhtasar', group: 'tafsir', url: QG + 'mukhtasartafsir',
      names: { en: 'Al-Mukhtasar tafsir', ar: 'المختصر في تفسير القرآن الكريم', ur: 'المختصر فی تفسیر القرآن', fr: 'Tafsir Al-Moukhtasar' } },
    { id: 'tr-en', group: 'tafsir', url: QG + 'translation_quran_english_bsfr',
      names: { en: 'English translation', ar: 'ترجمة معاني القرآن بالإنجليزية', ur: 'انگریزی ترجمہ', fr: 'Traduction anglaise' } },
    { id: 'tr-ur', group: 'tafsir', url: QG + 'translation_quran_urdu_basit',
      names: { en: 'Urdu translation', ar: 'ترجمة معاني القرآن بالأردية', ur: 'اردو ترجمہ', fr: 'Traduction ourdoue' } },
    { id: 'tr-fr', group: 'tafsir', url: QG + 'translation_quran_french',
      names: { en: 'French translation', ar: 'ترجمة معاني القرآن بالفرنسية', ur: 'فرانسیسی ترجمہ', fr: 'Traduction française' } }
  ];
  var DEFAULT_STATION = 'cairo';
  // Unknown ids (a station retired from the list) fall back to the default.
  function stationById(id) {
    for (var i = 0; i < STATIONS.length; i++) if (STATIONS[i].id === id) return STATIONS[i];
    return STATIONS[0];
  }

  root.QuranCatalog = {
    surahAvailable: surahAvailable, fillUrl: fillUrl, GAPS: GAPS, FILLS: FILLS,
    STATIONS: STATIONS, DEFAULT_STATION: DEFAULT_STATION, stationById: stationById
  };
})(typeof self !== 'undefined' ? self : this);
