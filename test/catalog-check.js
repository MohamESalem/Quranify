/* Catalogue check (needs network, Node 18+):
 *   node test/catalog-check.js              report drift between Quran.com and catalog.js
 *   node test/catalog-check.js --write      rewrite catalog.js's GAPS table
 *   node test/catalog-check.js --overrides  also probe every URL_OVERRIDES file (~350 HEADs)
 *                                           and every gap-fill file (catalog.js FILLS)
 *   node test/catalog-check.js --radio      also open each radio station (a few tries each:
 *                                           the mp3quran servers refuse some connects)
 *
 * One request per built-in reciter: GET /api/v4/chapter_recitations/{id} lists
 * every audio file Quran.com has for that reciter, so the surahs it does NOT
 * list are exactly the ones the per-surah endpoint answers 404 for. */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const UA = { 'User-Agent': 'Mozilla/5.0 (catalog-check)' };
const args = new Set(process.argv.slice(2));

function extractLiteral(src, marker) {
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('marker not found: ' + marker);
  const end = src.indexOf('\n];', start);
  return vm.runInNewContext(src.slice(start + marker.length, end + 2));
}
const popupSrc = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
const RECITERS = extractLiteral(popupSrc, 'const RECITERS = ');
const offSrc = fs.readFileSync(path.join(ROOT, 'offscreen.js'), 'utf8');
const OVERRIDE_IDS = new Set([...offSrc.slice(offSrc.indexOf('const URL_OVERRIDES')).split('\n};')[0].matchAll(/^\s*(\d+):/gm)].map((m) => Number(m[1])));

const ranges = (nums) => {
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(i === j ? String(nums[i]) : nums[i] + '-' + nums[j]);
    i = j;
  }
  return out.join(',');
};

async function getJSON(u) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(u, { headers: UA, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}
async function headOk(u) {
  try { const r = await fetch(u, { method: 'HEAD', headers: UA, redirect: 'follow' }); return r.status === 200; }
  catch (_) { return false; }
}

async function apiGaps() {
  const todo = RECITERS.filter((r) => !OVERRIDE_IDS.has(r.id));
  const gaps = {}, failures = [];
  let i = 0;
  async function worker() {
    while (i < todo.length) {
      const r = todo[i++];
      try {
        const j = await getJSON(`https://api.quran.com/api/v4/chapter_recitations/${r.id}`);
        const have = new Set((j.audio_files || []).filter((f) => f.audio_url).map((f) => f.chapter_id));
        const miss = [];
        for (let n = 1; n <= 114; n++) if (!have.has(n)) miss.push(n);
        if (miss.length) gaps[r.id] = ranges(miss);
      } catch (e) { failures.push(r.id + ' (' + e.message + ')'); }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  return { gaps, failures };
}

function loadCatalog() {
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'catalog.js'), 'utf8'), sandbox);
  return sandbox.QuranCatalog;
}
function currentGaps() { return loadCatalog().GAPS; }

function writeGaps(gaps) {
  const file = path.join(ROOT, 'catalog.js');
  const src = fs.readFileSync(file, 'utf8');
  const a = src.indexOf('/* @gaps-start */'), b = src.indexOf('/* @gaps-end */');
  if (a < 0 || b < 0) throw new Error('gap markers missing in catalog.js');
  const byId = new Map(RECITERS.map((r) => [r.id, r]));
  const lines = Object.keys(gaps).map(Number).sort((x, y) => x - y).map((id) => {
    const r = byId.get(id);
    const label = r ? r.en + (r.style ? ' (' + r.style + ')' : '') + (r.year ? ' ' + r.year : '') : '?';
    return `    ${id}: '${gaps[id]}',   // ${label}`;
  });
  const body = '/* @gaps-start */\n' + lines.join('\n').replace(/,(\s+\/\/[^\n]*)$/, '$1') + '\n    ';
  fs.writeFileSync(file, src.slice(0, a) + body + src.slice(b));
}

async function probeOverrides() {
  const pad = (n) => String(n).padStart(3, '0');
  // Same URL builders as offscreen.js's URL_OVERRIDES, evaluated in isolation.
  const block = offSrc.slice(offSrc.indexOf('const URL_OVERRIDES'), offSrc.indexOf('\n};', offSrc.indexOf('const URL_OVERRIDES')) + 3);
  const OV = vm.runInNewContext(block + '\nURL_OVERRIDES', {});
  for (const id of OVERRIDE_IDS) {
    const bad = [];
    let n = 1;
    async function worker() { while (n <= 114) { const s = n++; if (!(await headOk(OV[id](s)))) bad.push(s); } }
    await Promise.all(Array.from({ length: 8 }, worker));
    console.log(`override ${id}: ${114 - bad.length}/114 playable${bad.length ? ' — missing ' + ranges(bad.sort((x, y) => x - y)) : ''}  (${pad(1)}: ${OV[id](1)})`);
  }
}

// Every surah a fill is relied on for (a Quran.com gap the fill set doesn't lack)
// must exist on mp3quran.net.
async function probeFills() {
  const C = loadCatalog();
  for (const id of Object.keys(C.FILLS).map(Number)) {
    const need = [];
    for (let n = 1; n <= 114; n++) if (C.fillUrl(id, n)) need.push(n);
    const bad = [];
    let i = 0;
    async function worker() { while (i < need.length) { const n = need[i++]; if (!(await headOk(C.fillUrl(id, n)))) bad.push(n); } }
    await Promise.all(Array.from({ length: 6 }, worker));
    console.log(`fill ${id}: ${need.length - bad.length}/${need.length} gap surahs playable${bad.length ? ' — MISSING ' + ranges(bad.sort((x, y) => x - y)) : ''}`);
    if (bad.length) process.exitCode = process.exitCode || 1;
  }
}

// Open each station's stream (a few bytes) — up to 5 attempts, a second apart.
async function probeRadio() {
  const C = loadCatalog();
  for (const st of C.STATIONS) {
    let ok = 0, tries = 0, type = '';
    for (; tries < 5 && !ok; tries++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000);
      try {
        const r = await fetch(st.url + (st.url.includes('?') ? '&' : '?') + '_r=' + Date.now(), { headers: UA, signal: ctl.signal, redirect: 'follow' });
        type = r.headers.get('content-type') || '';
        if (r.ok && /audio|mpeg|octet/.test(type)) ok = 1;
        try { ctl.abort(); } catch (_) {}
      } catch (_) {}
      clearTimeout(timer);
      if (!ok) await new Promise((res) => setTimeout(res, 1000));
    }
    console.log(`radio ${st.id.padEnd(18)} ${ok ? 'OK' : 'FAILED'} after ${tries} attempt(s)  ${st.url}`);
    if (!ok) process.exitCode = process.exitCode || 1;
  }
}

(async () => {
  if (args.has('--radio') && args.size === 1) { await probeRadio(); return; }
  console.log(`Checking ${RECITERS.length - OVERRIDE_IDS.size} API reciters (overrides ${[...OVERRIDE_IDS].join(', ')} skipped)…`);
  const { gaps, failures } = await apiGaps();
  if (failures.length) { console.error('Could not check: ' + failures.join(', ')); process.exitCode = 2; }
  const cur = currentGaps();
  const ids = new Set([...Object.keys(gaps), ...Object.keys(cur)].map(Number));
  let drift = 0;
  [...ids].sort((a, b) => a - b).forEach((id) => {
    if ((gaps[id] || '') !== (cur[id] || '')) { drift++; console.log(`  id ${id}: catalog.js '${cur[id] || ''}'  vs  API '${gaps[id] || ''}'`); }
  });
  const total = Object.values(gaps).reduce((s, spec) => s + spec.split(',').reduce((k, p) => { const [a, b] = p.split('-').map(Number); return k + (b ? b - a + 1 : 1); }, 0), 0);
  console.log(`${Object.keys(gaps).length} reciters with gaps, ${total} missing reciter/surah pairs; drift vs catalog.js: ${drift}`);
  if (args.has('--write') && !failures.length) { writeGaps(gaps); console.log('catalog.js GAPS table rewritten.'); }
  else if (drift && !args.has('--write')) process.exitCode = process.exitCode || 1;
  if (args.has('--overrides')) { await probeOverrides(); await probeFills(); }
  if (args.has('--radio')) await probeRadio();
})();
