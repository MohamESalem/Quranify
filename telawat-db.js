/* IndexedDB store for user-uploaded recitations ("My Telawat").
 *
 * Why IndexedDB and not chrome.storage.local: one surah MP3 is ~20-30MB, but
 * chrome.storage.local has a ~10MB quota. IndexedDB is effectively unbounded
 * (and with the "unlimitedStorage" permission, not throttled). Both survive
 * extension updates — Chrome only clears extension storage on UNINSTALL.
 *
 * Each record keeps the blob AND its metadata together, so they can never drift
 * apart. The blob is stored as a Blob (structured-clone, no base64 bloat).
 *
 * Loaded as a classic script in BOTH the popup and the offscreen document, so it
 * attaches a single global `TelawatDB` rather than using ES modules. */
(function (root) {
  'use strict';

  var DB_NAME = 'quranTelawat';
  var DB_VERSION = 1;
  var STORE = 'uploads';

  var dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          // keyPath = id; we generate stable string ids ourselves.
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = function () {
        var db = req.result;
        // If another context bumps the version, close so it isn't blocked.
        db.onversionchange = function () { try { db.close(); } catch (_) {} dbPromise = null; };
        resolve(db);
      };
      req.onerror = function () { dbPromise = null; reject(req.error || new Error('indexedDB open failed')); };
      req.onblocked = function () { /* another tab holds an older version open; it will close */ };
    });
    return dbPromise;
  }

  function tx(mode) {
    return openDB().then(function (db) {
      var t = db.transaction(STORE, mode);
      return { store: t.objectStore(STORE), done: txDone(t) };
    });
  }
  function txDone(t) {
    return new Promise(function (resolve, reject) {
      t.oncomplete = function () { resolve(); };
      t.onabort = function () { reject(t.error || new Error('transaction aborted')); };
      t.onerror = function () { reject(t.error || new Error('transaction error')); };
    });
  }
  function reqAsPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  // Counter to disambiguate ids created within the same millisecond.
  var seq = 0;
  function newId() {
    seq = (seq + 1) % 100000;
    var rand = Math.floor(Math.random() * 1e6).toString(36);
    return 'u_' + Date.now().toString(36) + '_' + seq.toString(36) + rand;
  }

  /* Add an upload. `rec` = { name, blob, mime, sizeBytes }. Returns the stored
   * metadata (WITHOUT the blob, to keep callers light). Rejects with an Error
   * whose .code is 'QUOTA' when storage is full, so the UI can message it. */
  function addUpload(rec) {
    var meta = {
      id: newId(),
      name: rec.name,
      blob: rec.blob,
      mime: rec.mime || (rec.blob && rec.blob.type) || 'audio/mpeg',
      sizeBytes: rec.sizeBytes != null ? rec.sizeBytes : (rec.blob ? rec.blob.size : 0),
      addedAt: Date.now()
    };
    return tx('readwrite').then(function (c) {
      // A failed put (e.g. disk full) aborts the transaction, and c.done rejects
      // with that error — translated to code 'QUOTA' below. Nothing may call
      // preventDefault() on the request's error: that cancels the abort, lets the
      // transaction commit WITHOUT the record, and reports a failed save as success.
      c.store.put(meta);
      return c.done.then(function () { return metaWithoutBlob(meta); })
        .catch(function (err) {
          if (err && (err.name === 'QuotaExceededError' || err.name === 'QuotaExceeded')) {
            var qe = new Error('storage full'); qe.code = 'QUOTA'; throw qe;
          }
          throw err;
        });
    });
  }

  function metaWithoutBlob(m) {
    return { id: m.id, name: m.name, mime: m.mime, sizeBytes: m.sizeBytes, addedAt: m.addedAt };
  }

  /* List all uploads (metadata only, no blobs), newest first. REJECTS if the
   * database can't be read — use this where "no uploads" and "couldn't read the
   * uploads" must be told apart (pruning favorites/playlists of deleted uploads). */
  function listUploadsStrict() {
    return tx('readonly').then(function (c) {
      return reqAsPromise(c.store.getAll()).then(function (rows) {
        return c.done.then(function () {
          return (rows || [])
            .map(metaWithoutBlob)
            .sort(function (a, b) { return b.addedAt - a.addedAt; });
        });
      });
    });
  }

  /* Same, but a broken DB yields [] — for display, where it shouldn't crash the UI. */
  function listUploads() {
    return listUploadsStrict().catch(function () { return []; });
  }

  /* Full record (INCLUDING blob) for one id, or null if missing. */
  function getUpload(id) {
    if (!id) return Promise.resolve(null);
    return tx('readonly').then(function (c) {
      return reqAsPromise(c.store.get(id)).then(function (row) {
        return c.done.then(function () { return row || null; });
      });
    }).catch(function () { return null; });
  }

  /* Just the metadata for one id (no blob), or null. */
  function getUploadMeta(id) {
    return getUpload(id).then(function (row) { return row ? metaWithoutBlob(row) : null; });
  }

  /* Update metadata fields (e.g. {name}) of one upload in place, preserving its
   * blob and id. Resolves the new metadata, or null if the id doesn't exist. */
  function updateMeta(id, fields) {
    if (!id) return Promise.resolve(null);
    return tx('readwrite').then(function (c) {
      return reqAsPromise(c.store.get(id)).then(function (row) {
        if (!row) return c.done.then(function () { return null; });
        if (fields && fields.name != null) row.name = fields.name;
        c.store.put(row);
        return c.done.then(function () { return metaWithoutBlob(row); });
      });
    }).catch(function () { return null; });
  }

  /* Delete one upload. Resolves true if it existed. */
  function deleteUpload(id) {
    if (!id) return Promise.resolve(false);
    return tx('readwrite').then(function (c) {
      c.store.delete(id);
      return c.done.then(function () { return true; });
    }).catch(function () { return false; });
  }

  /* Total bytes used by all uploads (best-effort). */
  function totalBytes() {
    return tx('readonly').then(function (c) {
      return reqAsPromise(c.store.getAll()).then(function (rows) {
        return c.done.then(function () {
          return (rows || []).reduce(function (s, r) { return s + (r.sizeBytes || 0); }, 0);
        });
      });
    }).catch(function () { return 0; });
  }

  root.TelawatDB = {
    addUpload: addUpload,
    listUploads: listUploads,
    listUploadsStrict: listUploadsStrict,
    getUpload: getUpload,
    getUploadMeta: getUploadMeta,
    updateMeta: updateMeta,
    deleteUpload: deleteUpload,
    totalBytes: totalBytes
  };
})(typeof self !== 'undefined' ? self : this);
