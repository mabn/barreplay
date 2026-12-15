'use strict';

// barreplay viewer — vanilla JS canvas playback of a recorded capture.
//
// Wire format (see snapshot/brp.go): a replay is ONE published file,
// /replays/<id>.brp — the capture exactly as the Go writer produced it — read
// with HTTP Range requests (see "reading a published .brp" below). Its head
// (meta, events, comms) arrives in the first read; frame data then arrives in
// two tiers:
//
//   1. KEYS — EVERY chunk's keyframe, one gzip stream, fetched right after the
//      head and decoded PROGRESSIVELY while it downloads (fetch body ->
//      DecompressionStream -> keyframes sliced at the raw boundaries the
//      meta's chunk index gives). The first keyframe renders within the first
//      network chunks, and the whole timeline becomes scrubbable in a few
//      seconds, before any full chunk arrives.
//   2. CHUNK n — its DELTA frames, fetched around the playhead (and
//      sequentially in the background) and decoded seeded with keyframe n.
//      No byte is ever downloaded twice.
// Replays published before that are older bundles: a precomputed "BRW1" head
// (/replays/<id>.brw), the economy as JSON (.resources), and the frame data
// either Range-read from a .brp or split into /replays/<id>.keys and
// /replays/<id>/c<n>. They are read as they always were (loadReplay falls back
// to the .brw when there is no .brp; pieceFetch picks the frame source).

// Frames unpack into a flat Int32Array `u` of stride 11:
// [id, def, team, x, z, hp, maxHp, dvx, dvz, build, target]. We read it by
// index rather than materialising per-unit objects — a replay can hold
// millions of unit records, so avoiding the object churn keeps loading and
// playback smooth. build is quantized 0..255 (255 = finished); target is the
// unit id this one is constructing/assisting (0 = none). Both columns exist
// only in codec v5 streams — a v4 replay decodes with build=255/target=0
// (see codecVer below), so no bars or lines draw for it.

// The origin the replay-data URLs above are fetched from. Empty means
// same-origin, which is what `vite dev` stamps into index.html; a
// production build stamps the R2 bucket's own
// hostname, so those reads are answered from Cloudflare's cache instead of
// costing a billed R2 GetObject through the Worker.
//
// Only the bulk per-replay pieces move. /api/* stays same-origin: the
// Worker answers it from the catalog Durable Object, so it is not an object
// the bucket could serve.
//
// Anything that is not an absolute http(s) origin is read as same-origin, so
// an unsubstituted "__DATA_BASE__" token degrades instead of breaking.
const DATA_BASE = (() => {
  const v = typeof window !== 'undefined' ? window.__DATA_BASE__ : '';
  return typeof v === 'string' && /^https?:\/\//.test(v) ? v.replace(/\/+$/, '') : '';
})();

// dataURL builds one replay-piece URL. Every fetch of a bucket object goes
// through here so the origin is decided in exactly one place.
function dataURL(path) { return DATA_BASE + path; }

const STRIDE = 11;
const F = { ID: 0, DEF: 1, TEAM: 2, X: 3, Z: 4, HP: 5, MAXHP: 6, DVX: 7, DVZ: 8, BUILD: 9, TARGET: 10 };
const BUILD_DONE = 255; // quantized "construction finished"

// The .brw container's version byte == the .brp codec version the frame
// streams were encoded with: 4 (8 columns) or 5 (adds build + target). 6
// changes no frame column — it adds the event cause columns (decodeEvents
// reads them when present) and analysis sections the head never carries.
// Set when the head loads, read by decodeFrames.
let codecVer = 5;

// ---- wire payload decoding --------------------------------------------------
// Mirrors the encoder in snapshot/brp.go exactly; evolve them together.

// gunzip a byte slice via the browser's native DecompressionStream.
async function gunzipU8(u8) {
  const ds = new DecompressionStream('gzip');
  const resp = new Response(new Blob([u8]).stream().pipeThrough(ds));
  return new Uint8Array(await resp.arrayBuffer());
}

// Split a BRW container into its sections: {tag: Uint8Array (still gzipped)}.
function parseContainer(buf) {
  const u8 = new Uint8Array(buf);
  const magic = 'BRW1';
  for (let i = 0; i < magic.length; i++) {
    if (u8[i] !== magic.charCodeAt(i)) throw new Error('not a BRW payload (old server?)');
  }
  const ver = u8[magic.length];
  if (ver < 4 || ver > 6) throw new Error('unsupported payload version ' + ver);
  const dv = new DataView(buf);
  const secs = { _ver: ver };
  let off = magic.length + 1; // + version byte
  while (off + 5 <= u8.length) {
    const tag = String.fromCharCode(u8[off]);
    const len = dv.getUint32(off + 1, true);
    secs[tag] = u8.subarray(off + 5, off + 5 + len);
    off += 5 + len;
  }
  return secs;
}

// Frame decoding (mirrors snapshot/brp.go decodeFrames): per frame —
// zigzag-varint frame delta, a DEAD id list (units that disappeared), a
// CHANGED id list (new units + units with any column change), then the value
// columns (10 in codec v5, 8 in v4 — no build/target) for the changed units
// only, delta-coded against the same unit in the previous frame (absolute
// when the id is new); x/z predict with the previous frame's velocity
// displacement. Every other previously-live unit
// was skipped by the encoder because it matched its prediction exactly, so
// the decoder re-materialises it: position advances by dv, all else keeps.
// The output frame is the FULL live unit set, sorted by id.
//
// seed carries the prediction state INTO the stream: decoding a chunk's delta
// file starts from its keyframe ({f, u} as previously decoded from the .keys
// stream). Without a seed the stream must start with a keyframe (that is how
// the keyframes themselves decode: each is one self-contained frame).
function decodeFrames(b, seed) {
  let p = 0;
  const end = b.length;
  function uv() { // unsigned LEB128; falls back to float math past 28 bits
    let c = b[p++];
    if (c < 0x80) return c;
    let x = c & 0x7f;
    c = b[p++]; if (c < 0x80) return x | (c << 7);
    x |= (c & 0x7f) << 7;
    c = b[p++]; if (c < 0x80) return x | (c << 14);
    x |= (c & 0x7f) << 14;
    c = b[p++]; if (c < 0x80) return x | (c << 21);
    let xf = (x | ((c & 0x7f) << 21)) >>> 0;
    let mul = 268435456; // 2^28
    for (;;) {
      c = b[p++];
      xf += (c & 0x7f) * mul;
      if (c < 0x80) return xf;
      mul *= 128;
    }
  }
  function sv() { // zigzag
    const u = uv();
    return u < 0x80000000 ? ((u >>> 1) ^ -(u & 1)) : (u % 2 === 0 ? u / 2 : -(u + 1) / 2);
  }

  const frames = [];
  let prevU = seed ? seed.u : null; // previous frame's Int32Array (sorted by id)
  let prevMap = new Map();          // unit id -> base offset into prevU
  let frame = seed ? seed.f : 0;
  if (seed) {
    for (let i = 0; i < seed.u.length; i += STRIDE) prevMap.set(seed.u[i], i);
  }
  while (p < end) {
    frame += sv();

    // Dead ids (delta-coded, ascending).
    const nDead = uv();
    const dead = nDead ? new Set() : null;
    let id = 0;
    for (let i = 0; i < nDead; i++) { id += sv(); dead.add(id); }

    // Changed ids + how many of them already existed.
    const nCh = uv();
    const chIds = new Int32Array(nCh);
    const pidx = new Int32Array(nCh); // prev-frame base offset per unit, -1 if new
    let nChExisting = 0;
    id = 0;
    for (let i = 0; i < nCh; i++) {
      id += sv();
      chIds[i] = id;
      const prev = prevMap.get(id);
      if (prev === undefined) { pidx[i] = -1; } else { pidx[i] = prev; nChExisting++; }
    }

    // Decode the changed units' columns against prevU. Stream column order
    // matches the array layout (def..dvz, then build/target in v5).
    const nCols = codecVer >= 5 ? F.TARGET : F.DVZ;
    const ch = new Int32Array(nCh * STRIDE);
    for (let i = 0; i < nCh; i++) ch[i * STRIDE] = chIds[i];
    for (let c = 1; c <= nCols; c++) {
      for (let i = 0, o = c; i < nCh; i++, o += STRIDE) {
        const d = sv();
        const j = pidx[i];
        if (j < 0) { ch[o] = d; continue; }
        let base = prevU[j + c];
        if (c === F.X) base += prevU[j + F.DVX];
        else if (c === F.Z) base += prevU[j + F.DVZ];
        ch[o] = base + d;
      }
    }
    if (nCols < F.TARGET) {
      // v4 stream: no build/target columns. Carry them for existing units
      // (always BUILD_DONE/0 in practice) and default new units to finished.
      for (let i = 0; i < nCh; i++) {
        const o = i * STRIDE, j = pidx[i];
        ch[o + F.BUILD] = j < 0 ? BUILD_DONE : prevU[j + F.BUILD];
        ch[o + F.TARGET] = j < 0 ? 0 : prevU[j + F.TARGET];
      }
    }

    // Merge survivors (advanced by their velocity) with the changed units.
    // Both prevU and chIds are sorted by id, so this is a linear merge.
    const prevN = prevU ? prevU.length / STRIDE : 0;
    const n = prevN - nDead - nChExisting + nCh;
    const u = new Int32Array(n * STRIDE);
    let i = 0, j = 0, k = 0;
    while (i < prevN || j < nCh) {
      const pid = i < prevN ? prevU[i * STRIDE] : Infinity;
      const cid = j < nCh ? chIds[j] : Infinity;
      if (cid <= pid) {
        u.set(ch.subarray(j * STRIDE, (j + 1) * STRIDE), k * STRIDE);
        if (cid === pid) i++;
        j++; k++;
      } else {
        if (dead && dead.has(pid)) { i++; continue; }
        const o = i * STRIDE, t = k * STRIDE;
        u[t] = prevU[o];
        u[t + F.DEF] = prevU[o + F.DEF];
        u[t + F.TEAM] = prevU[o + F.TEAM];
        u[t + F.X] = prevU[o + F.X] + prevU[o + F.DVX];
        u[t + F.Z] = prevU[o + F.Z] + prevU[o + F.DVZ];
        u[t + F.HP] = prevU[o + F.HP];
        u[t + F.MAXHP] = prevU[o + F.MAXHP];
        u[t + F.DVX] = prevU[o + F.DVX];
        u[t + F.DVZ] = prevU[o + F.DVZ];
        u[t + F.BUILD] = prevU[o + F.BUILD];
        u[t + F.TARGET] = prevU[o + F.TARGET];
        i++; k++;
      }
    }

    prevMap = new Map();
    for (let m = 0; m < n; m++) prevMap.set(u[m * STRIDE], m * STRIDE);
    prevU = u;
    frames.push({ f: frame, t: frame / 30, n, u });
  }
  return frames;
}

// Events: count, a kind string table, then one column at a time (frame and
// unit-id delta-coded, def/team absolute).
function decodeEvents(b) {
  let p = 0;
  function uv() {
    let x = 0, mul = 1;
    for (;;) {
      const c = b[p++];
      x += (c & 0x7f) * mul;
      if (c < 0x80) return x;
      mul *= 128;
    }
  }
  function sv() {
    const u = uv();
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }
  const n = uv();
  const nk = uv();
  const td = new TextDecoder();
  const kinds = [];
  for (let i = 0; i < nk; i++) {
    const l = uv();
    kinds.push(td.decode(b.subarray(p, p + l)));
    p += l;
  }
  const evs = new Array(n);
  for (let i = 0; i < n; i++) evs[i] = { f: 0, k: '', id: 0, def: 0, team: 0 };
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += sv(); evs[i].f = acc; }
  for (let i = 0; i < n; i++) evs[i].k = kinds[uv()];
  acc = 0;
  for (let i = 0; i < n; i++) { acc += sv(); evs[i].id = acc; }
  for (let i = 0; i < n; i++) evs[i].def = sv();
  for (let i = 0; i < n; i++) evs[i].team = sv();
  // v6: four cause columns (killer unit/def/team + weapon for a death, the
  // previous owner's team for a "given" transfer), -1 where unknown. A v5
  // section ends at the team column, so their presence is just "bytes left".
  if (p < b.length) {
    const cause = [[], [], [], []];
    for (let c = 0; c < 4; c++) for (let i = 0; i < n; i++) cause[c].push(sv());
    for (let i = 0; i < n; i++) {
      if (cause[0][i] < 0 && cause[1][i] < 0 && cause[2][i] < 0 && cause[3][i] < 0) continue;
      evs[i].cause = { id: cause[0][i], def: cause[1][i], team: cause[2][i], weapon: cause[3][i] };
    }
  }
  return evs;
}

// Comms (what players wrote and drew): count, a kind string table, a chat
// destination string table, then one column at a time. Positions are whole
// elmos delta-coded against the previous comm — freehand drawing is a run of
// short segments walking across the map, so those deltas are tiny — and a
// line's far end is delta-coded against its own near end.
function decodeComms(b) {
  let p = 0;
  function uv() {
    let x = 0, mul = 1;
    for (;;) {
      const c = b[p++];
      x += (c & 0x7f) * mul;
      if (c < 0x80) return x;
      mul *= 128;
    }
  }
  function sv() {
    const u = uv();
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }
  const td = new TextDecoder();
  function str() {
    const l = uv();
    const s = td.decode(b.subarray(p, p + l));
    p += l;
    return s;
  }
  function table() {
    const n = uv(), out = [];
    for (let i = 0; i < n; i++) out.push(str());
    return out;
  }
  const n = uv();
  const kinds = table();
  const dests = table();
  const cs = new Array(n);
  for (let i = 0; i < n; i++) cs[i] = { f: 0, k: '', p: -1, n: '', d: '', t: '', x: 0, z: 0, x2: 0, z2: 0 };
  let acc = 0;
  for (let i = 0; i < n; i++) { acc += sv(); cs[i].f = acc; }
  for (let i = 0; i < n; i++) cs[i].k = kinds[uv()];
  for (let i = 0; i < n; i++) cs[i].d = dests[uv()];
  for (let i = 0; i < n; i++) cs[i].p = sv();
  let px = 0, pz = 0;
  for (let i = 0; i < n; i++) {
    const x = px + sv(), z = pz + sv();
    cs[i].x = x; cs[i].z = z;
    cs[i].x2 = x + sv(); cs[i].z2 = z + sv();
    px = x; pz = z;
  }
  for (let i = 0; i < n; i++) cs[i].t = str();
  for (let i = 0; i < n; i++) cs[i].n = str();
  return cs;
}

// Decode an older bundle's .brw head: the head JSON's fields plus events
// [{f,k,id,def,team}] and comms [{f,k,p,n,d,t,x,z,x2,z2}]. Frames stream in
// separately per chunk. Both extra sections are optional — a capture whose
// widget never recorded comms simply has none.
async function decodeHead(buf) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('this browser lacks DecompressionStream (needed to read the capture)');
  }
  const secs = parseContainer(buf);
  if (!secs.J) throw new Error('payload has no head section');
  const head = JSON.parse(new TextDecoder().decode(await gunzipU8(secs.J)));
  head.events = secs.E ? decodeEvents(await gunzipU8(secs.E)) : [];
  head.comms = secs.C ? decodeComms(await gunzipU8(secs.C)) : [];
  head.codecVer = secs._ver;
  return head;
}

// ---- reading a published .brp ------------------------------------------------
// A replay published today is ONE object, /replays/<id>.brp — the capture
// exactly as snapshot/brp.go wrote it — and everything the viewer needs is
// read out of it with HTTP Range requests:
//
//   1. the HEAD of the file (BRP_PROBE bytes): the 10-byte header, the meta
//      section M and, right behind it, the events E and comms C. The meta
//      carries the section LAYOUT ("sections": every section after M, in
//      file order, with its length), which places every other section.
//   2. the keyframes K and each chunk's delta bytes (pieceFetch), as before;
//   3. the economy X, once, for the player list and team statistics.
//
// What a .brw head used to precompute — unit names, footprints, army costs,
// icons — is derived here from the meta's full unit-def table (headFromBrp),
// and the icon table itself is static per BAR version, so it ships with the
// viewer (/icons/icontypes.json, generated by internal/viz) rather than
// riding in every replay. A replay with no .brp is an older bundle and is
// read from its .brw/.resources (loadReplay falls back on a 404).

// BRP_PROBE is the first read: enough for the meta, events and comms of a
// long game, so starting a replay costs one request. A file whose head is
// bigger costs one more (brpSpan).
const BRP_PROBE = 256 * 1024;

// brpWhole holds the entire file when the server ignored a Range request and
// answered 200 with all of it: every later piece is then sliced from it rather
// than downloaded again. Reset per loadReplay.
let brpWhole = null; // {file, u8}

// ---- caching the Range reads ---------------------------------------------------
// The browser's own HTTP cache cannot be relied on to keep a .brp's Range
// reads, although every response is `immutable` and Cloudflare serves it as a
// HIT. Firefox never stores a request for a byte SUB-range at all
// (nsHttpChannel: only "bytes=0-" is cacheable), and Chrome keeps every range
// of one URL in ONE sparse cache entry that the viewer's own access pattern
// keeps losing: the head, the keyframes and the economy — read together at
// the start — were missing on a reload (measured in headless Chrome 141 with
// every request finished), and leaving the page while a chunk was still
// downloading lost the lot. So the viewer keeps the ranges itself, in the
// Cache Storage API, under a key naming the range, which every browser keeps
// as an ordinary 200 entry.
//
// Sound because a published replay never changes bytes: a revision's key is
// content-addressed and a main replay's key is never overwritten (see
// internal/packer). The dev simulator's bucket is the exception — it is wiped
// and refilled, so a main key can come back holding another capture — which is
// why loopback hosts are never cached. One Cache Storage cache per file, the
// RANGE_CACHE_KEEP most recently opened kept; that order lives in
// localStorage, and without it only the current replay is kept.
const RANGE_CACHE_PREFIX = 'brp-ranges:';
const RANGE_CACHE_KEEP = 12;
const RANGE_CACHE_LRU = 'brpRangeCaches';
const rangeCaches = new Map(); // url -> Promise<Cache | null>

function rangeCacheable(url) {
  if (typeof caches === 'undefined') return false;
  try {
    const h = new URL(url, location.href).hostname;
    return !(h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h.endsWith('.localhost'));
  } catch (_) { return false; }
}

// rangeCacheFor opens url's cache, marks it most recently used and drops the
// caches that fell off the end. Any failure means "no cache", never an error.
function rangeCacheFor(url) {
  if (!rangeCacheable(url)) return Promise.resolve(null);
  let p = rangeCaches.get(url);
  if (p) return p;
  p = (async () => {
    const name = RANGE_CACHE_PREFIX + url;
    let order = [];
    try { order = JSON.parse(localStorage.getItem(RANGE_CACHE_LRU) || '[]'); } catch (_) {}
    if (!Array.isArray(order)) order = [];
    order = order.filter(n => n !== name).concat(name).slice(-RANGE_CACHE_KEEP);
    try { localStorage.setItem(RANGE_CACHE_LRU, JSON.stringify(order)); } catch (_) {}
    const keep = new Set(order);
    try {
      for (const n of await caches.keys()) {
        if (n.startsWith(RANGE_CACHE_PREFIX) && !keep.has(n)) caches.delete(n).catch(() => {});
      }
    } catch (_) {}
    return await caches.open(name);
  })().catch(() => null);
  rangeCaches.set(url, p);
  return p;
}

// rangeFetch fetches bytes [off, off+len) of url with a Range request, from
// the range cache when it holds them. It answers exactly like fetch: a 206
// with the bytes, or whatever the server said otherwise (a 200 with the whole
// file, an error) — which is never cached, so callers keep handling those.
// The body streams either way: a miss tees the network body into the cache.
async function rangeFetch(url, off, len) {
  const range = 'bytes=' + off + '-' + (off + len - 1);
  const cache = await rangeCacheFor(url);
  const key = url + (url.includes('?') ? '&' : '?') + 'range=' + off + '-' + (off + len - 1);
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit && hit.body) return new Response(hit.body, { status: 206, headers: hit.headers });
    } catch (_) {}
  }
  const r = await fetch(url, { headers: { Range: range } });
  if (!cache || r.status !== 206 || !r.body) return r;
  const [mine, kept] = r.body.tee();
  const headers = new Headers();
  for (const h of ['content-type', 'content-range', 'etag']) {
    const v = r.headers.get(h);
    if (v) headers.set(h, v);
  }
  // A body cut short errors the stream and put rejects, so nothing partial is
  // ever stored.
  cache.put(key, new Response(kept, { status: 200, headers })).catch(() => {});
  return new Response(mine, { status: 206, headers: r.headers });
}

// ridPath is a rid as a URL path: each segment escaped, the slash between a
// month folder and the name kept ("2026-10/<gameId>"). encodeURIComponent on
// the whole rid would send %2F, which names no object in the bucket.
function ridPath(rid) { return String(rid).split('/').map(encodeURIComponent).join('/'); }

function brpPath(file) { return '/replays/' + ridPath(file) + '.brp'; }

// brpRange reads bytes [off, off+len) of a published .brp.
async function brpRange(file, off, len) {
  if (len <= 0) return new Uint8Array(0);
  if (brpWhole && brpWhole.file === file) return brpWhole.u8.subarray(off, off + len);
  const r = await rangeFetch(dataURL(brpPath(file)), off, len);
  if (!r.ok) throw new Error('reading ' + file + '.brp: HTTP ' + r.status);
  const u8 = new Uint8Array(await r.arrayBuffer());
  if (r.status !== 200) return u8;
  brpWhole = { file, u8 };
  return u8.subarray(off, off + len);
}

// brpMetaExtent validates a .brp's header and returns its codec version and
// the end of its meta section, which is always the first section.
function brpMetaExtent(u8) {
  const magic = 'BRP1';
  if (u8.length < 10) throw new Error('truncated .brp');
  for (let i = 0; i < magic.length; i++) {
    if (u8[i] !== magic.charCodeAt(i)) throw new Error('not a .brp file');
  }
  const ver = u8[magic.length];
  // v6 adds analysis sections the viewer never reads and cause columns on
  // E (decodeEvents finds them by length); frames are v5's.
  if (ver < 5 || ver > 6) throw new Error('unsupported .brp version ' + ver);
  if (u8[5] !== 77 /* 'M' */) throw new Error('.brp does not start with its meta section');
  const len = new DataView(u8.buffer, u8.byteOffset + 6, 4).getUint32(0, true);
  return { ver, mEnd: 10 + len };
}

// brpLayout turns the meta record's section layout into {tag: {off, len}},
// absolute payload ranges in the file. Nothing assumes which sections exist or
// in what order: each is wherever the layout says.
function brpLayout(rec, mEnd) {
  if (!Array.isArray(rec.sections)) throw new Error('this .brp has no section layout; republish it');
  const at = {};
  let off = mEnd;
  for (const s of rec.sections) {
    at[s.tag] = { off: off + 5, len: s.len };
    off += 5 + s.len;
  }
  return at;
}

const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);

// headFromBrp builds the object decodeHead builds from a .brw — the shape the
// rest of the viewer reads — out of a .brp's meta record (rec), its section
// layout (at) and the icon table (icons). Every rule here used to run in Go
// at publish time (internal/viz/wire.go, now gone).
function headFromBrp(rec, at, icons) {
  const m = rec.meta || {};
  const unitDefs = {}, unitNames = {}, unitIcons = {}, footprints = {}, armyCost = {}, shieldDefs = {};
  const defenceCost = {}, metalCost = {};
  for (const [id, d] of Object.entries(m.unitDefs || {})) {
    unitDefs[id] = d.name;
    // A shield's reach and full charge, as the capture's game build had them
    // (tweakdefs change them); fx-shields.js falls back to its own table for
    // captures from before they were recorded.
    if (d.shieldRadius > 0 && d.shieldPower > 0) shieldDefs[id] = { r: d.shieldRadius, p: d.shieldPower };
    // Labels use the human name ("Construction Bot"); the internal one stays
    // the lookup key, and is the fallback when the capture recorded none.
    if (d.humanName && d.humanName !== d.name) unitNames[id] = d.humanName;
    // The icon by the def's icontype key first, then by its name.
    const ic = (d.iconType && own(icons, d.iconType) && icons[d.iconType]) || (own(icons, d.name) && icons[d.name]);
    if (ic) unitIcons[d.name] = ic;
    // A footprint for STRUCTURES only: !canMove OR isBuilding. Neither flag
    // alone suffices (nano turrets are immobile builders, some factories
    // report canMove). Sizes are 8-elmo squares.
    if ((!d.canMove || d.isBuilding) && d.xsize > 0) footprints[d.name] = { w: d.xsize * 8, h: (d.zsize || 0) * 8 };
    // Army value counts ARMED, MOBILE units (BAR's spectator HUD); the
    // commander half of that rule is defIsCom, applied where it is summed.
    if (d.weaponCount > 0 && d.speed > 0 && d.metalCost > 0) armyCost[id] = Math.round(d.metalCost);
    // The team card's "All metrics": DEFENCES are the armed units that do not
    // move, and metalCost prices anything lost.
    if (d.weaponCount > 0 && !(d.speed > 0) && d.metalCost > 0) defenceCost[id] = Math.round(d.metalCost);
    if (d.metalCost > 0) metalCost[id] = Math.round(d.metalCost);
  }
  // Teams from the roster, plus any team seen only in frames/events so
  // nothing renders colourless.
  const teams = (m.teams || []).map(t => ({
    team: t.teamId || 0, ally: t.allyTeam || 0, side: t.side, player: t.player, color: t.color,
  }));
  const seen = new Set(teams.map(t => t.team));
  for (const id of rec.frameTeams || []) {
    if (!seen.has(id)) { seen.add(id); teams.push({ team: id, ally: id }); }
  }
  const players = (m.players || []).map(p => {
    const o = { id: p.id, name: p.name, team: p.team };
    if (p.spectator) o.spec = true;
    if (p.country) o.country = p.country;
    if (p.rank) o.rank = p.rank;
    if (p.skill) o.skill = p.skill;
    return o;
  });
  const F = at.F ? at.F.off : 0;
  const chunks = (rec.chunks || []).map(c => ({
    frame: c.frame, count: c.count, kLen: c.kLen, len: c.fLen, off: F + c.fOff,
    xOff: c.xOff, xKeyLen: c.xKeyLen, xLen: c.xLen,
  }));
  return {
    gameId: m.gameId, engineVersion: m.engineVersion, gameVersion: m.gameVersion, mapName: m.mapName,
    startUnix: m.startUnix || null,
    sampleEvery: m.sampleEvery,
    bounds: rec.bounds || { minX: 0, maxX: 1024, minZ: 0, maxZ: 1024 },
    teams, unitDefs, unitNames, unitIcons, footprints, armyCost, defenceCost, metalCost, shieldDefs, players,
    frameCount: rec.frames || 0, chunks,
    keys: at.K ? { off: at.K.off, len: at.K.len } : { off: 0, len: 0 },
    extra: at.X || null,
    // The re-sim's effect records (R tracks, W blasts, G facts for the weapon
    // table), read only when effects are shown (loadEffects); null when the
    // capture has none, which is every replay before widget 1.9.0.
    fxAt: at.R || at.W ? { G: at.G || null, R: at.R || null, W: at.W || null } : null,
    // Shield charge readings (Q, widget 1.10.0), read by fx-shields.js
    // loadShields; null when the capture has none.
    shieldAt: at.Q || null,
  };
}

// iconTable fetches the viewer's icon table once per page (a vendored asset
// beside the bitmaps it names). A failure resolves to no icons — units draw as
// dots — and is retried by the next replay opened.
let iconTablePromise = null;
function iconTable() {
  if (!iconTablePromise) {
    iconTablePromise = fetch('/icons/icontypes.json')
      .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .catch(err => { console.error('icon table:', err); iconTablePromise = null; return {}; });
  }
  return iconTablePromise;
}

// loadBrpHead reads a published .brp's head: one Range read for the meta,
// events and comms (a second only when they outgrow BRP_PROBE). Returns null
// when the replay has no .brp — an older bundle.
async function loadBrpHead(file) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('this browser lacks DecompressionStream (needed to read the capture)');
  }
  const icons = iconTable(); // in parallel with the probe
  const r = await rangeFetch(dataURL(brpPath(file)), 0, BRP_PROBE);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + await r.text());
  const head = new Uint8Array(await r.arrayBuffer());
  // A 200 is the whole file (Range ignored); so is a 206 shorter than asked
  // for, since the server stops at the end. Either way nothing is read twice.
  if (r.status === 200 || head.length < BRP_PROBE) brpWhole = { file, u8: head };
  // brpSpan reads [off, end) from the probe when it covers it.
  const brpSpan = (off, end) => end <= head.length ? head.subarray(off, end) : brpRange(file, off, end - off);
  const { ver, mEnd } = brpMetaExtent(head);
  const rec = JSON.parse(new TextDecoder().decode(await gunzipU8(await brpSpan(10, mEnd))));
  const at = brpLayout(rec, mEnd);
  // E and C are adjacent wherever the writer put them, so one span covers both.
  const wanted = ['E', 'C'].filter(t => at[t]);
  let lo = Infinity, hi = 0;
  for (const t of wanted) { lo = Math.min(lo, at[t].off); hi = Math.max(hi, at[t].off + at[t].len); }
  const span = wanted.length ? await brpSpan(lo, hi) : null;
  const sec = t => span.subarray(at[t].off - lo, at[t].off - lo + at[t].len);
  const out = headFromBrp(rec, at, await icons);
  out.events = at.E ? decodeEvents(await gunzipU8(sec('E'))) : [];
  out.comms = at.C ? decodeComms(await gunzipU8(sec('C'))) : [];
  out.codecVer = ver;
  return out;
}

// decodeEconomy decodes a .brp's X section (x: its payload) into per-chunk
// economy records: out[i][k] is sample k of chunk i as a flat [team, metal,
// energy, mStore, eStore, mInc, eInc, ...] (stride RSTRIDE, the shape a
// .resources file carries), or null when that sample recorded none. Mirrors
// snapshot/brp.go: per chunk a keyframe gzip stream then a delta one, the
// prediction state reset at each chunk; per sample a team count, then per
// team its id and six zigzag deltas in tenths against that team's previous
// values. Values round half away from zero, like Go's math.Round.
//
// The section holds no frame numbers — those live in the frame stream — so the
// records are keyed by SAMPLE, and publishEconomy files them under their sim
// frame once the frames they belong to have decoded. Deriving the frame from
// the chunk's first frame plus k*sampleEvery would be wrong wherever a capture
// skipped a sample.
async function decodeEconomy(x, chunks) {
  const out = [];
  const rnd = v => (v < 0 ? -Math.round(-v) : Math.round(v));
  for (const c of chunks) {
    const recs = [];
    out.push(recs);
    if (!c.xLen) continue;
    const parts = [x.subarray(c.xOff, c.xOff + c.xKeyLen)];
    if (c.xLen > c.xKeyLen) parts.push(x.subarray(c.xOff + c.xKeyLen, c.xOff + c.xLen));
    const prev = new Map();
    for (const part of parts) {
      const b = await gunzipU8(part);
      let p = 0;
      const uv = () => {
        let v = 0, mul = 1;
        for (;;) {
          const ch = b[p++];
          v += (ch & 0x7f) * mul;
          if (ch < 0x80) return v;
          mul *= 128;
        }
      };
      const sv = () => { const u = uv(); return u % 2 === 0 ? u / 2 : -(u + 1) / 2; };
      while (p < b.length) {
        const n = uv();
        const r = [];
        for (let i = 0; i < n; i++) {
          const team = sv();
          let q = prev.get(team);
          if (!q) prev.set(team, (q = [0, 0, 0, 0, 0, 0]));
          r.push(team);
          for (let j = 0; j < 6; j++) { q[j] += sv(); r.push(rnd(q[j] / 10)); }
        }
        recs.push(n ? r : null);
      }
    }
  }
  return out;
}

// ---- chunk streaming --------------------------------------------------------
// data.chunks (from the head) indexes the fetchable chunks; chunkStartIdx[i] is
// chunk i's first global frame index. The .keys stream delivers every chunk's
// keyframe up front (streamKeys below); delta chunks are fetched by a small
// queue that keeps at most MAX_INFLIGHT requests going, with playhead requests
// jumping ahead of the background sequential download. Chunk states advance
// monotonically:
//   0 none -> 2 keyframe decoded -> 3 deltas requested -> 4 fully loaded
// (a chunk's key can also arrive while its delta fetch is in flight, so 3 can
// precede 2 in time; the number only ever grows).

const MAX_INFLIGHT = 2;
let chunkStartIdx = [];   // chunk i -> global index of its first frame
let chunkState = [];      // per-chunk state (see above)
let keyFrames = [];       // chunk i -> decoded keyframe {f, t, n, u} (from .keys)
let pendingDelta = [];    // chunk i -> gunzipped delta bytes that arrived before the key
let fetchQueue = [];      // pending chunk indices
let inflight = 0;
let loadGen = 0;          // bumped per loadReplay; stale completions are dropped
let currentFile = null;   // served id for building /replays/ URLs (may carry a -<rev> suffix)
let currentRequest = null; // the ?replay= value that opened it (usually the bare game id)

// chunkOf returns the chunk containing global frame index gi.
function chunkOf(gi) {
  let lo = 0, hi = chunkStartIdx.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (chunkStartIdx[mid] <= gi) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// frameNumAt derives the sim frame number of global index gi from the index
// alone (sampling is uniform), so the time label works for unloaded frames.
function frameNumAt(gi) {
  if (!data || !data.chunks.length) return 0;
  const c = chunkOf(gi);
  return data.chunks[c].frame + (gi - chunkStartIdx[c]) * data.sampleEvery;
}

// pieceFetch fetches the keys stream (i < 0) or chunk i's delta bytes: a
// Range read of the published .brp, at the ranges the head carries — or, for
// a bundle published before the .brp was, the piece's own file. A server that
// ignores Range answers 200 with the whole file, which is kept (brpWhole) and
// sliced, so it is downloaded once rather than once per piece.
async function pieceFetch(i) {
  const base = '/replays/' + ridPath(currentFile);
  if (!data.keys) return fetch(dataURL(i < 0 ? base + '.keys' : base + '/c' + i));
  const off = i < 0 ? data.keys.off : data.chunks[i].off;
  const len = i < 0 ? data.keys.len : data.chunks[i].len;
  if (brpWhole && brpWhole.file === currentFile) return new Response(brpWhole.u8.slice(off, off + len));
  const r = await rangeFetch(dataURL(base + '.brp'), off, len);
  if (r.status !== 200) return r;
  const whole = new Uint8Array(await r.arrayBuffer());
  brpWhole = { file: currentFile, u8: whole };
  return new Response(whole.slice(off, off + len));
}

// streamKeys downloads every chunk's keyframe as one
// gzip stream — and decodes keyframes PROGRESSIVELY as bytes arrive: the
// response body is piped through DecompressionStream and sliced at the raw
// boundaries the head's chunk index provides (cumulative kLen), so keyframe 0
// renders within the first network chunks and the whole timeline becomes
// scrubbable while the stream is still downloading. Any delta chunk that
// arrived before its keyframe is finished here.
async function streamKeys(gen) {
  const chunks = data.chunks;
  let total = 0;
  const bounds = chunks.map(c => (total += c.kLen)); // exclusive end of keyframe i
  if (!total) return;
  const buf = new Uint8Array(total);
  let have = 0, ci = 0;
  try {
    const r = await pieceFetch(-1);
    if (!r.ok) throw new Error(await r.text());
    const reader = r.body.pipeThrough(new DecompressionStream('gzip')).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (gen !== loadGen) { reader.cancel().catch(() => {}); return; }
      if (value) {
        if (have + value.length > total) throw new Error('keys stream longer than the index says');
        buf.set(value, have);
        have += value.length;
      }
      while (ci < chunks.length && have >= bounds[ci]) {
        const start = ci === 0 ? 0 : bounds[ci - 1];
        const kf = decodeFrames(buf.subarray(start, bounds[ci]))[0];
        keyFrames[ci] = kf;
        data.frames[chunkStartIdx[ci]] = kf;
        publishEconomy(ci);
        indexGhostSightings(kf);
        // A single-frame chunk is complete once its keyframe is in.
        chunkState[ci] = Math.max(chunkState[ci], chunks[ci].len === 0 ? 4 : 2);
        if (pendingDelta[ci]) {
          const raw = pendingDelta[ci];
          pendingDelta[ci] = null;
          applyDeltas(ci, raw);
        }
        onChunkArrived(ci);
        ci++;
      }
      if (done) break;
    }
    if (ci < chunks.length) throw new Error('keys stream ended early (' + ci + '/' + chunks.length + ')');
  } catch (err) {
    if (gen === loadGen) console.error('keys stream failed:', err);
  }
}

// ensureChunk queues a delta fetch for chunk i unless one is already underway
// (or the chunk has no delta frames). urgent requests jump the queue (playhead
// beats the background downloader).
function ensureChunk(i, opts) {
  if (!data || i < 0 || i >= data.chunks.length) return;
  if (chunkState[i] >= 3) return;
  if (data.chunks[i].len === 0) { // single-frame chunk: the keyframe is everything
    chunkState[i] = Math.max(chunkState[i], 3);
    return;
  }
  chunkState[i] = 3;
  if (opts && opts.urgent) fetchQueue.unshift(i); else fetchQueue.push(i);
  pumpFetches();
}

function pumpFetches() {
  while (inflight < MAX_INFLIGHT && fetchQueue.length) {
    const i = fetchQueue.shift();
    if (chunkState[i] >= 4) continue;
    inflight++;
    fetchChunk(i);
  }
}

// applyDeltas decodes chunk i's gunzipped delta bytes seeded with its
// keyframe and fills the chunk's remaining frames.
function applyDeltas(i, raw) {
  const frames = decodeFrames(raw, keyFrames[i]);
  const base = chunkStartIdx[i];
  for (let k = 0; k < frames.length; k++) data.frames[base + 1 + k] = frames[k];
  chunkState[i] = 4;
  publishEconomy(i);
}

async function fetchChunk(i) {
  const gen = loadGen;
  try {
    const r = await pieceFetch(i);
    if (!r.ok) throw new Error(await r.text());
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (gen !== loadGen) return; // a different replay was loaded meanwhile
    const raw = await gunzipU8(bytes);
    if (gen !== loadGen) return;
    if (keyFrames[i]) {
      applyDeltas(i, raw);
    } else {
      // The keys stream hasn't reached this chunk yet; it will apply these.
      pendingDelta[i] = raw;
    }
  } catch (err) {
    if (gen !== loadGen) return;
    chunkState[i] = keyFrames[i] ? 2 : 0; // allow a retry on the next ensure
    console.error('chunk ' + i + ' failed:', err);
  } finally {
    if (gen === loadGen) {
      inflight--;
      pumpFetches();
      pumpBackground();
    }
  }
  if (gen === loadGen) onChunkArrived(i);
}

// pumpBackground keeps the sequential full download going whenever the fetch
// slots are otherwise idle — this is what makes the whole replay "arrive
// gradually" while the user is already watching.
function pumpBackground() {
  if (!data || fetchQueue.length || inflight >= MAX_INFLIGHT) return;
  for (let i = 0; i < data.chunks.length; i++) {
    if (chunkState[i] < 3) { ensureChunk(i); return; }
  }
}

// onChunkArrived refreshes whatever was waiting on chunk i.
function onChunkArrived(i) {
  if (!data) return;
  updateBuffBar();
  noteStripChunk(i);
  const c = chunkOf(idx);
  if (i === c || i === c + 1) {
    // The playhead's chunk (or its interpolation neighbour) landed: recompute
    // the displayed frame and redraw. setPlayhead also restarts a stalled
    // play loop's frame advance naturally (the RAF keeps ticking).
    setPlayhead(playPos, true);
  }
}

// ---- the timeline strip ------------------------------------------------------
// The playback strip draws the whole game behind its slider (index.html
// #timeline): which side's ARMY was ahead when — the first side's lead above
// the centre line in its colour, the second's below it in its own — a tick over
// it wherever somebody said something, and the minutes under it. The army is
// the team statistics bar's own reading (tsArmyValue), so the strip and the AV
// row on the team card cannot disagree. It is read off each sampled frame as
// its chunk arrives, so the curve sharpens from a point a minute (the
// keyframes, all here within seconds of opening) to a point a sample while the
// replay downloads. Only a TWO-sided game has a lead to draw, as with the stats
// bar; an FFA, a lone side and a replay with no cost table get the bare track.
//
// The x axis is the SLIDER's: sample index, inset by half a thumb at each end,
// which is where a range input puts its minimum and maximum. Drawn that way the
// playhead (the thumb, styled as a line with a dot on the centre) sits exactly
// over the moment it is showing.

const STRIP_THUMB = 14;        // px: the slider thumb's width (style.css #timeline)
const STRIP_TICKS = 11;        // px above the graph, for the chat ticks
const STRIP_LABELS = 11;       // px under it, for the minutes; equal to the ticks so
                               // the thumb's centre (the input's) is the graph's
const STRIP_LEAD_FLOOR = 3000; // metal added to both armies before comparing them
const STRIP_LEAD_FULL = Math.log(4); // a 4:1 army lead fills half the graph
const STRIP_LABEL_GAP = 64;    // px: the least room between two minute labels
const STRIP_MINUTE_STEPS = [1, 2, 5, 10, 15, 20, 30, 60];
let stripLead = null;          // Float32Array per sample: the first side's lead, NaN = unread
let stripSides = null;         // tsSides(...) of this replay, or null: no lead to draw
let stripPending = 0;          // a scheduled redraw's rAF handle

// resetStrip starts the strip over for the replay just loaded: works out the
// two sides (after applyTeamColors, whose colours they carry), clears the
// curve, and draws the track, the chat ticks and the minutes straight away.
function resetStrip() {
  const playing = (data.players || []).filter(p => !p.spec);
  stripSides = data.armyCost && playing.length ? tsSides(playing) : null;
  stripLead = new Float32Array(data.frameCount || 0).fill(NaN);
  const slider = document.getElementById('slider');
  if (stripSides) {
    const [a, b] = sideNames(stripSides.map(s => s.color));
    slider.title = `Army value lead: ${a} above the line, ${b} below`;
  } else {
    slider.title = '';
  }
  scheduleStrip();
  if (!stripObserved && typeof ResizeObserver !== 'undefined') {
    stripObserved = true;
    new ResizeObserver(scheduleStrip).observe(document.getElementById('timeline'));
  }
}
let stripObserved = false;

// noteStripChunk reads the lead off every frame of chunk i that has arrived
// and not been read yet (a chunk lands twice: its keyframe, then its deltas).
function noteStripChunk(i) {
  if (!stripSides || !stripLead || !data.chunks[i]) return;
  const lo = chunkStartIdx[i], hi = lo + data.chunks[i].count;
  let any = false;
  for (let k = lo; k < hi; k++) {
    if (!Number.isNaN(stripLead[k]) || !data.frames[k]) continue;
    const av = tsArmyValue(data.frames[k], stripSides);
    if (!av) continue;
    stripLead[k] = stripLeadOf(av[0], av[1]);
    any = true;
  }
  if (any) scheduleStrip();
}

// stripLeadOf is the first side's lead as a share of the graph's half height,
// -1..1: the log of the army ratio, with STRIP_LEAD_FLOOR of metal added to
// both so the opening's few hundred metal do not swing it end to end, and a
// STRIP_LEAD_FULL ratio reaching the edge.
function stripLeadOf(a, b) {
  const l = Math.log((a + STRIP_LEAD_FLOOR) / (b + STRIP_LEAD_FLOOR)) / STRIP_LEAD_FULL;
  return Math.max(-1, Math.min(1, l));
}

function scheduleStrip() {
  if (!stripPending) stripPending = requestAnimationFrame(drawStrip);
}

// themeColor reads one of style.css's palette tokens (--accent, --well, ...)
// for the canvases, which cannot use var(): a canvas takes a colour string.
// Read once per page, since the palette never changes while it is open.
const themeColors = {};
function themeColor(name, fallback) {
  if (!(name in themeColors)) {
    let v = '';
    try { v = getComputedStyle(document.documentElement).getPropertyValue('--' + name).trim(); } catch { /* no DOM */ }
    themeColors[name] = v || fallback;
  }
  return themeColors[name];
}

// drawStrip repaints the whole strip. It runs only when something in it
// changed (a chunk's frames read, a resize, a new replay) — never per playback
// tick, since the playhead is the slider's own thumb.
function drawStrip() {
  stripPending = 0;
  const cv = document.getElementById('stripcv');
  if (!data || !cv) return;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W || !H) return;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const n = data.frameCount || 0;
  const x0 = STRIP_THUMB / 2, x1 = W - STRIP_THUMB / 2;
  const top = STRIP_TICKS, bot = H - STRIP_LABELS, mid = (top + bot) / 2, half = (bot - top) / 2 - 1;
  const xAt = k => x0 + (n > 1 ? k / (n - 1) : 0) * (x1 - x0);
  // Sample index of a sim frame, for the ticks and the minutes: samples are
  // evenly spaced, so this is the slider's own position for that moment.
  const f0 = frameNumAt(0), step = data.sampleEvery > 0 ? data.sampleEvery : 30;
  const kAt = f => (f - f0) / step;

  // The track: the graph's surface, a well below the strip's panel.
  ctx.fillStyle = themeColor('well', '#110a0d');
  ctx.beginPath();
  ctx.roundRect(x0 - 3, top, x1 - x0 + 6, bot - top, 4);
  ctx.fill();

  // Minutes: a gridline through the graph and its label under it, at the
  // smallest round step that leaves room between the labels.
  const totalSec = n > 1 ? frameNumAt(n - 1) / 30 : 0;
  if (totalSec > 0) {
    const pxPerMin = (x1 - x0) / (totalSec / 60);
    const stepMin = STRIP_MINUTE_STEPS.find(m => m * pxPerMin >= STRIP_LABEL_GAP) || 60;
    ctx.font = '10px system-ui, -apple-system, sans-serif';
    ctx.textBaseline = 'bottom';
    for (let m = 0; m * 60 <= totalSec; m += stepMin) {
      const x = xAt(kAt(m * 60 * 30));
      if (m > 0) {
        ctx.fillStyle = themeColor('line-soft', '#281e2f');
        ctx.fillRect(Math.round(x), top, 1, bot - top);
      }
      ctx.fillStyle = themeColor('faint', '#8a7a9a');
      ctx.textAlign = m === 0 ? 'left' : x > x1 - 20 ? 'right' : 'center';
      ctx.fillText(fmtTime(m * 60), m === 0 ? x0 - 3 : x, H);
    }
  }

  // The lead: one area, clipped above the centre line to the first side's
  // colour and below it to the second's. Unread samples between two read ones
  // are bridged, which only ever spans less than a chunk once the keyframes
  // are in.
  if (stripSides && stripLead) {
    const pts = [];
    for (let k = 0; k < stripLead.length; k++) {
      if (!Number.isNaN(stripLead[k])) pts.push(xAt(k), mid - stripLead[k] * half);
    }
    if (pts.length >= 4) {
      const area = new Path2D();
      area.moveTo(pts[0], mid);
      for (let j = 0; j < pts.length; j += 2) area.lineTo(pts[j], pts[j + 1]);
      area.lineTo(pts[pts.length - 2], mid);
      area.closePath();
      stripSides.forEach((side, i) => {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, i === 0 ? 0 : mid, W, i === 0 ? mid : H - mid);
        ctx.clip();
        ctx.globalAlpha = 0.75;
        ctx.fillStyle = side.color;
        ctx.fill(area);
        ctx.restore();
      });
    }
  }
  ctx.fillStyle = themeColor('line-hi', '#4b3a54');
  ctx.fillRect(x0, Math.round(mid), x1 - x0, 1);

  // Chat: an accent-coloured tick over the graph wherever something was said, one per
  // pixel column however many messages share it.
  if (chatLines.length && n > 1) {
    ctx.fillStyle = themeColor('accent', '#4fdcc4');
    let lastX = -1;
    for (const c of chatLines) {
      const x = Math.round(xAt(Math.max(0, Math.min(n - 1, kAt(c.f)))));
      if (x === lastX) continue;
      lastX = x;
      ctx.fillRect(x - 1, 2, 2, STRIP_TICKS - 5);
    }
  }
}

// updateBuffBar shades the loaded ranges under the timeline slider
// (video-player style): solid for full chunks, dim for keyframe-only.
function updateBuffBar() {
  const bar = document.getElementById('buffbar');
  if (!bar || !data || !data.frameCount) return;
  const total = data.frameCount;
  const stops = ['transparent 0%'];
  for (let i = 0; i < data.chunks.length; i++) {
    // Dark = keyframe available (scrubbable), light = fully loaded. A delta
    // request in flight (state 3) with no keyframe yet shows nothing.
    if (chunkState[i] < 4 && !keyFrames[i]) continue;
    const a = (chunkStartIdx[i] / total * 100).toFixed(2) + '%';
    const b = ((chunkStartIdx[i] + data.chunks[i].count) / total * 100).toFixed(2) + '%';
    const col = chunkState[i] >= 4
      ? 'color-mix(in srgb, var(--accent) 75%, transparent)'
      : 'color-mix(in srgb, var(--accent) 28%, transparent)';
    stops.push(`transparent ${a}`, `${col} ${a}`, `${col} ${b}`, `transparent ${b}`);
  }
  stops.push('transparent 100%');
  bar.style.background = `linear-gradient(to right, ${stops.join(', ')})`;
}

// Per-interval lookup: unit id -> base index of that unit in the NEXT sampled
// frame. Lets movement be animated toward each unit's actual next position
// (direction) at the speed implied by its velocity (magnitude). Rebuilt whenever
// the integer keyframe changes. nextU is that next frame's unit array (frames
// stream in chunk by chunk, so it may simply not be here yet — interpolation
// then falls back to velocity extrapolation).
let nextPosMap = null;
let nextU = null;
function buildNextPosMap() {
  nextPosMap = new Map();
  nextU = null;
  const nf = data && data.frames[dispIdx + 1];
  if (!nf) return;
  nextU = nf.u;
  for (let j = 0; j < nextU.length; j += STRIDE) nextPosMap.set(nextU[j + F.ID], j);
}

// Tangent length cap (as a multiple of the straight-line distance between the two
// samples) for the Hermite curve below — keeps a wildly-inconsistent velocity from
// bending the path into a big loop or bulge.
const TANGENT_CAP = 2;

// Interpolated world [x, z] of unit i in the current frame array u, via a cubic
// Hermite spline between this sample (P0) and the unit's next sample (P1), using
// each end's velocity as the tangent: the unit leaves P0 at its frame-A velocity
// and arrives at P1 at its frame-B velocity, so motion curves naturally and is C1
// continuous across samples (no kink at the boundary). dvx/dvz are the velocity
// displacement over one interval — the exact Hermite tangents for t in [0,1].
// Constant-velocity motion reduces to a straight line. Stationary units (zero
// current velocity) and on-keyframe renders return the sampled position unchanged.
//
// Returns a shared scratch array (valid only until the next call): this runs for
// every unit on every animation frame, and allocating a fresh [x, z] per unit was
// a measurable GC load during playback.
const _pos = [0, 0];
function interpPos(u, i) {
  const bx = u[i + F.X], bz = u[i + F.Z];              // P0
  _pos[0] = bx; _pos[1] = bz;
  if (renderFrac === 0) return _pos;
  const m0x = u[i + F.DVX], m0z = u[i + F.DVZ];        // tangent at A (frame-A velocity)
  if (m0x === 0 && m0z === 0) {
    // Zero velocity at this sample. Usually genuinely stationary — but a
    // radar-only contact reads velocity nil (recorded as 0) while its wobbled
    // position still moves every sample, which made it sit still and JUMP at
    // each frame boundary. When the next sample also has zero velocity but a
    // different position, glide linearly between the two points; a truly
    // stationary unit hits the identity lerp (same position) and stays put.
    const j0 = nextPosMap ? nextPosMap.get(u[i + F.ID]) : undefined;
    if (j0 !== undefined && nextU
      && nextU[j0 + F.DVX] === 0 && nextU[j0 + F.DVZ] === 0) {
      _pos[0] = bx + (nextU[j0 + F.X] - bx) * renderFrac;
      _pos[1] = bz + (nextU[j0 + F.Z] - bz) * renderFrac;
    }
    return _pos;
  }
  const j = nextPosMap ? nextPosMap.get(u[i + F.ID]) : undefined;
  if (j === undefined || !nextU) {
    // No next sample (unit gone, or that frame not streamed in yet): fall back
    // to velocity extrapolation.
    _pos[0] = bx + m0x * renderFrac; _pos[1] = bz + m0z * renderFrac;
    return _pos;
  }
  const nu = nextU;
  const px = nu[j + F.X], pz = nu[j + F.Z];            // P1
  const chord = Math.hypot(px - bx, pz - bz);
  if (chord === 0) return _pos;                        // same position in both samples
  const cap = TANGENT_CAP * chord;
  let a0x = m0x, a0z = m0z;                            // tangents, length-capped in place
  let m = Math.hypot(a0x, a0z);
  if (m > cap) { const s = cap / m; a0x *= s; a0z *= s; }
  let a1x = nu[j + F.DVX], a1z = nu[j + F.DVZ];        // tangent at B (frame-B velocity)
  m = Math.hypot(a1x, a1z);
  if (m > cap) { const s = cap / m; a1x *= s; a1z *= s; }
  const t = renderFrac, t2 = t * t, t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
  _pos[0] = h00 * bx + h10 * a0x + h01 * px + h11 * a1x;
  _pos[1] = h00 * bz + h10 * a0z + h01 * pz + h11 * a1z;
  return _pos;
}

// interpBuild returns a unit's build progress at the sub-sample position,
// lerped toward its value in the NEXT sample, so a bar creeps forward on every
// rendered frame instead of stepping once per sample the way the stored column
// does. Costs one map lookup per under-construction unit per frame — measured
// at 2.7us for 200 of them among 2500 units, 0.016% of a 60fps budget, so it
// is not worth gating on playback speed.
//
// Guarded on the def matching, unlike interpPos: the engine recycles unit ids,
// and a progress bar rewinding to zero because the id now belongs to something
// else is far more noticeable than a position doing the same.
function interpBuild(u, i) {
  const b = u[i + F.BUILD];
  if (renderFrac === 0 || !nextU || !nextPosMap) return b;
  const j = nextPosMap.get(u[i + F.ID]);
  if (j === undefined || nextU[j + F.DEF] !== u[i + F.DEF]) return b;
  return b + (nextU[j + F.BUILD] - b) * renderFrac;
}

const cv = document.getElementById('cv');
const ctx = cv.getContext('2d');
// #ovcv sits above both the 2D base layer and the GL icon canvas: the
// build-lines + construction-progress overlay redraws every tick (it follows
// interpolated unit positions), so it lives on its own canvas to keep the
// base layer's repaint-skip optimization intact.
const ovcv = document.getElementById('ovcv');
const octx = ovcv ? ovcv.getContext('2d') : null;
const tooltip = document.getElementById('tooltip');
const emptyEl = document.getElementById('empty');

let data = null;            // loaded head (+ sparse frames array)
let idx = 0;               // current frame index (may not be loaded yet)
let dispIdx = -1;          // frame actually rendered: idx when loaded, else the
                           // chunk keyframe / last shown frame while buffering
let scrubTimer = null;     // dwell timer upgrading a skimmed chunk to a full fetch
let scale = 1;             // world->screen px per elmo
let center = { x: 0, z: 0 };// world point at viewport centre
let teamColor = {};        // team id -> css colour
let mouse = null;          // {x,y} canvas px (CSS px) or null
let drag = null;           // pan state or null
let playRAF = null;        // requestAnimationFrame handle while playing
let playLastTs = 0;        // timestamp of the previous animation tick
let playPos = 0;           // continuous playhead in keyframe units (idx = floor)
let renderFrac = 0;        // sub-frame fraction [0,1) within the current interval
let secPerFrame = 1;       // game seconds per keyframe interval (sampleEvery/30)
// What the renderer draws. These were checkboxes above the canvas; the viewer
// now just draws the settings that were right anyway, so they are fixed here —
// the draw paths still read them, and flipping one is an edit, not a UI state.
const showIcons = true;      // draw BAR unit icons (vs plain dots)
const showTexture = true;    // draw the map terrain texture behind everything
const showGrid = false;      // draw the build/small/large grid
const showFootprints = false;// draw build-footprint rectangles for buildings
const showBuildLines = true; // connect builders to their construction targets
const growIcons = true;      // grow a building's icon toward its footprint when zoomed in
const autoTeamColors = false; // true: distinct auto colours per team; false: the real in-game team colours from the replay
let mapW = 0, mapH = 0;    // map world extent in elmos (0 if unknown)
let mapTex = null;         // HTMLImageElement of the terrain texture, or null
let mapCredit = null;      // {name, author} of the open replay's map, for the credits dialog
let mapTexGen = 0;         // bumped whenever mapTex changes (the base layer's repaint key)
// Viewport in CSS pixels + the device-pixel ratio. The canvas backing store is
// viewW*DPR x viewH*DPR and the context is pre-scaled by DPR, so all drawing is
// done in CSS px while staying crisp on HiDPI displays.
let viewW = 0, viewH = 0, DPR = 1;

// Icons are drawn at a CONSTANT screen size, independent of zoom — exactly like
// BAR's own minimap icons. Per-unit size = iconScale * the icon type's size
// multiplier (from icontypes.lua: ~0.8 for a mex, ~1.8 for a commander), clamped
// to [ICON_MIN_PX, ICON_MAX_PX]. Because the size is fixed in pixels, icons
// naturally spread apart when you zoom in and overlap when you zoom out.
// iconScale is the base px-per-size-unit — fixed, like the draw toggles above:
// it used to be a slider persisted as ?iconsize=, and 12 is the default that
// setting always came back to.
const iconScale = 12;
const ICON_MIN_PX = 3;
const ICON_MAX_PX = 200;

// imageCache: served icon path -> HTMLImageElement (may still be loading), or
// null while the path is in a FAILED state — which is not final. A replay
// requests every icon it references in one burst at load (300+ paths in a
// modded game), so a single dropped or throttled response is entirely normal,
// and treating it as permanent left that unit type drawing as a coloured dot
// for the whole session, healed only by reloading the page. A failed path is
// retried up to IMAGE_RETRIES times, spaced by IMAGE_RETRY_MS; callers already
// read null as "no bitmap right now" and ask again on the next draw, so the
// retry rides their polling instead of scheduling timers of its own.
const imageCache = {};
const imageFails = new Map(); // path -> {tries, at} while the path is failed
const IMAGE_RETRIES = 3;
const IMAGE_RETRY_MS = 2000;

function loadImage(path) {
  const img = new Image();
  img.onload = () => { imageFails.delete(path); scheduleDraw(); };
  img.onerror = () => {
    const f = imageFails.get(path) || { tries: 0, at: 0 };
    f.tries++;
    f.at = performance.now();
    imageFails.set(path, f);
    imageCache[path] = null;
  };
  img.src = '/' + path;
  imageCache[path] = img;
  return img;
}

function getImage(path) {
  const cached = imageCache[path];
  if (cached === undefined) return loadImage(path);
  if (cached !== null) return cached;
  const f = imageFails.get(path);
  if (!f || f.tries >= IMAGE_RETRIES || performance.now() - f.at < IMAGE_RETRY_MS) return null;
  return loadImage(path); // retry with a fresh element; the failed one is dropped
}

// tintCache: "path|color" -> offscreen canvas of the icon tinted to a team
// colour. BAR minimap icons are grayscale luminance masks (bright areas take the
// team colour, dark areas stay black) with an alpha-shaped surround, so we
// MULTIPLY the icon into a team-colour field and then clip to the icon's alpha —
// this keeps the black internal detail instead of flattening to a solid blob.
// Built lazily once the bitmap has loaded; there are only a few icon×team combos.
const tintCache = {};
function tintedIcon(path, color) {
  const key = path + '|' + color;
  const cached = tintCache[key];
  if (cached !== undefined) return cached;
  const img = getImage(path);
  if (!img || !img.complete || !img.naturalWidth) return null; // not ready; retry next draw
  const w = img.naturalWidth, h = img.naturalHeight;
  const oc = document.createElement('canvas');
  oc.width = w; oc.height = h;
  const octx = oc.getContext('2d');
  octx.fillStyle = color;                        // solid team-colour field
  octx.fillRect(0, 0, w, h);
  octx.globalCompositeOperation = 'multiply';    // white->team colour, black->black
  octx.drawImage(img, 0, 0);
  octx.globalCompositeOperation = 'destination-in'; // clip to the icon's own alpha
  octx.drawImage(img, 0, 0);
  tintCache[key] = oc;
  return oc;
}

// Coalesce the many onload-triggered redraws into one per animation frame.
let drawQueued = false;
function scheduleDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; draw(); });
}

// ---- colour assignment ----------------------------------------------------
// Group teams by ally; each ally gets a base hue, teams within it vary in
// lightness so allies read as one colour family but stay distinguishable.
const ALLY_HUES = [210, 5, 135, 45, 275, 190, 320, 95, 20, 165];

function assignColors(teams) {
  const byAlly = {};
  teams.forEach(t => { (byAlly[t.ally] ||= []).push(t); });
  const allies = Object.keys(byAlly).map(Number).sort((a, b) => a - b);
  const colors = {};
  allies.forEach((ally, ai) => {
    const hue = ALLY_HUES[ai % ALLY_HUES.length];
    const members = byAlly[ally].sort((a, b) => a.team - b.team);
    members.forEach((t, ti) => {
      const light = members.length > 1 ? 45 + (ti / (members.length - 1)) * 28 : 58;
      colors[t.team] = `hsl(${hue} 62% ${light}%)`;
    });
  });
  return colors;
}

// computeTeamColors returns the team id -> css colour map used everywhere teams
// are drawn (units, footprints, player/team lists). With autoTeamColors on we use
// the distinct auto-assigned palette (allies share a hue); off, we use each
// team's real in-game colour from the replay JSON, falling back to the auto colour
// for any team that carries none.
function computeTeamColors() {
  const auto = assignColors(data.teams || []);
  if (autoTeamColors) return auto;
  const out = {};
  (data.teams || []).forEach(t => { out[t.team] = t.color || auto[t.team]; });
  for (const id in auto) if (!(id in out)) out[id] = auto[id];
  return out;
}

// teamTint: team id -> [r,g,b] 0..1 floats parsed from the css teamColor — the
// GL renderer needs numeric colours. Rebuilt alongside teamColor.
let teamTint = new Map();
const GRAY_TINT = [0.604, 0.651, 0.698]; // #9aa6b2, the unknown-team colour
const _colorCtx = document.createElement('canvas').getContext('2d');
function cssToTint(css) {
  _colorCtx.fillStyle = '#9aa6b2';
  _colorCtx.fillStyle = css; // the 2D canvas normalises any css colour to #rrggbb
  const s = _colorCtx.fillStyle;
  if (!/^#[0-9a-f]{6}$/.test(s)) return GRAY_TINT;
  return [
    parseInt(s.slice(1, 3), 16) / 255,
    parseInt(s.slice(3, 5), 16) / 255,
    parseInt(s.slice(5, 7), 16) / 255,
  ];
}

// ---- dead units ------------------------------------------------------------
// A unit the engine has killed but not yet removed from the world. The clearest
// case is a crashing aircraft: Recoil does not delete it when its health runs
// out, it puts the hull into a fall that still does damage where it lands, and
// only then destroys it. The capture records that hull like any other unit — it
// is genuinely there — so the viewer would otherwise draw a corpse in full team
// colour, reading as a unit still in the fight.
//
// Those records reach the viewer precisely because no destroyed event has been
// written for the unit yet: once one is, the capture decoder drops every later
// record of that id (internal/capture/lines.go, graveyard.drop), so a corpse is
// only ever on screen for the window in which it is still doing something.
const DEAD_COLOR = '#9fb0bf';
// deadHp: is this unit's health gone? maxHp > 0 is the same guard damagedEnough
// applies, for the same reason — an unidentified radar contact records 0/0,
// which means "health unknown", not "health gone", and greying every radar blip
// would be both wrong and most of the map.
function deadHp(hp, maxHp) { return maxHp > 0 && hp <= 0; }
const DEAD_TINT = cssToTint(DEAD_COLOR);
// Team ids are u8, so the 2D glyph memo (def * 4096 + team) has spare slots
// above them for the recoloured variants; the flash targets take 4095-4093.
const DEAD_SLOT = 4092;

// ---- damage flash ----------------------------------------------------------
// A unit whose hp dropped since the previous sampled frame briefly flashes:
// its icon blends toward the flash colour and fades back (GL: per-instance
// tint; 2D: a flash-coloured glyph drawn over). Detection (noteDamage) runs
// only during PLAYBACK, and only when the displayed frame advances by exactly
// one sample — stepping and scrubbing never flash. The hp drop happened
// somewhere inside the sampled interval, not at its boundary, so each unit's
// flash is scheduled at a RANDOM real-time offset within the interval:
// simultaneous hits stagger organically instead of pulsing in lockstep at
// every frame start. The flash then fades over FLASH_MS of REAL time
// (independent of playback speed). This block must precede applyTeamColors,
// which assigns flashTargetOf at load time.
const FLASH_MS = 180;
const FLASH_STRENGTH = 0.8;           // peak blend toward the flash target (1 = fully there)
// Flash targets, [r,g,b] for the GL tint blend + the matching css for the 2D
// glyph. Red is the default, but on a red/pink/orange team colour a red flash
// is invisible — those teams flash toward white instead, and LIGHT red-ish
// colours (pink), where white is also weak, flash toward dark. Which target a
// team uses is decided once per palette (applyTeamColors), not per frame.
const FLASH_TARGETS = [
  { tint: [1.0, 0.16, 0.12], css: '#ff291f' }, // red (default)
  { tint: [1.0, 1.0, 1.0], css: '#ffffff' },   // white (red-ish team colours)
  { tint: [0.08, 0.08, 0.08], css: '#141414' },// dark (light red-ish, e.g. pink)
];
let flashTargetOf = new Map(); // team id -> index into FLASH_TARGETS
// flashTargetFor picks the target for one team tint: red unless the colour
// itself is red-dominant (red/orange/pink), where the branch on luminance
// sends dark-to-mid colours to white and light ones to dark.
function flashTargetFor(tint) {
  const r = tint[0], g = tint[1], b = tint[2];
  const reddish = r > 0.5 && r - g >= 0.15 && r - b >= 0.12;
  if (!reddish) return 0;
  const luma = 0.3 * r + 0.59 * g + 0.11 * b;
  return luma > 0.72 ? 2 : 1;
}
let damageFlash = new Map(); // unit id -> performance.now() the flash STARTS (may be in the future)
let flashSeenIdx = -1;       // dispIdx the detector last processed

// flashK: the flash intensity for a unit right now — 1 at the (possibly
// staggered) start, fading linearly to 0 over FLASH_MS; 0 when absent or not
// yet started. Callers skip the lookup entirely while the map is empty.
function flashK(id, now) {
  const t = damageFlash.get(id);
  if (t === undefined) return 0;
  const dt = now - t;
  if (dt < 0 || dt >= FLASH_MS) return 0;
  return 1 - dt / FLASH_MS;
}
function pruneFlashes(now) {
  for (const [id, t] of damageFlash) {
    if (now - t >= FLASH_MS) damageFlash.delete(id);
  }
}
// ---- ghost buildings -------------------------------------------------------
// An enemy STRUCTURE that drops out of the capture (widget >= 1.5.0 drops
// unlisted units) is not gone — buildings don't move, so its last-known state
// keeps being true until someone actually sees it die. The viewer keeps such
// buildings on the map as semi-transparent ghosts, and the ghost set is a
// pure FUNCTION OF THE PLAYHEAD (like normal units — scrub anywhere and it is
// correct, no watching-history required): a structure is a ghost at frame N
// when it was sighted in some KEYFRAME at or before N, is absent from the
// displayed frame, and has no destroyed event between that last sighting and
// N (a witnessed death rides the stream as an event even when the unit
// vanishes the same sample). Keyframes all stream in up front (.keys), so
// sightings are indexed as they decode (indexGhostSightings) and the set is
// recomputed on every display-frame change. Keyframe resolution (one per 64
// samples) is the deliberate trade: a structure only ever seen BETWEEN two
// keyframes leaves no sighting and casts no ghost. Mobile units never ghost:
// they'd be somewhere else already.
const GHOST_ALPHA = 0.45;
let ghostBuildings = new Map(); // id -> {f, def, team, x, z, hp, maxHp} (current ghost set)
let ghostIndex = new Map();     // id -> [{f, def, team, x, z, hp, maxHp}] per keyframe sighting, f ascending
let destroyedAt = new Map();    // id -> frames of its destroyed events (per load)
// RECLAIM LINES: a builder taking a unit back is drawn like a build line, in
// its own colour, over the last RECLAIM_LINE_SEC before the unit goes. A
// capture records only that a reclaim FINISHED — the destroyed event's cause
// names the builder and the engine's reclaim damage type (-12, re-simulated
// captures only) — not when it began, so the line is a fixed-length lead-up
// to that moment rather than the whole order. Reclaiming trees and wrecks
// leaves no event at all and draws nothing.
const WEAPON_RECLAIMED = -12;
const RECLAIM_LINE_SEC = 3;
const RECLAIM_LINE_COLOR = 'rgba(214, 120, 255, 0.85)';
let reclaims = [];              // [{f, builder, target}] in frame order (per load)
// SELF-DESTRUCT COUNTDOWNS. A 'selfd' event is a player's ORDER (the demo's
// input stream, packed in by Go — demofile/orders.go), which the engine
// TOGGLES: given again while a unit counts down, it stops. Each countdown runs
// from its order to whichever comes first of the unit's death and the order
// cancelling it. A death with no cause is the self-destruct going off, so its
// frame is the countdown's real end and the timer shows the seconds left; a
// unit killed by somebody first, a cancel, or no ending in sight still gets
// the pulsing bomb, without a number that would be a guess.
const SELFD_MAX_SEC = 60;       // an order this long without its end shows SELFD_OPEN_SEC
const SELFD_OPEN_SEC = 10;
let selfds = [];                // [{f, end, unit, exact}] by start frame (per load)
function buildDestroyedIndex() {
  destroyedAt = new Map();
  reclaims = [];
  selfds = [];
  const deaths = new Map(); // unit id -> [{f, cause}] for the countdowns
  const orders = [];
  for (const e of data.events || []) {
    if (e.k === 'selfd') orders.push(e);
    if (e.k !== 'destroyed') continue;
    let d = deaths.get(e.id);
    if (d === undefined) deaths.set(e.id, d = []);
    d.push(e);
    if (e.cause && e.cause.weapon === WEAPON_RECLAIMED && e.cause.id >= 0) {
      reclaims.push({ f: e.f, builder: e.cause.id, target: e.id });
    }
    let a = destroyedAt.get(e.id);
    if (a === undefined) destroyedAt.set(e.id, a = []);
    a.push(e.f);
  }
  const open = new Map(); // unit id -> its countdown still running
  for (const o of orders) {
    const run = open.get(o.id);
    if (run && o.f < run.end) { // ordered again while counting: cancelled
      run.end = o.f;
      run.exact = false;
      open.delete(o.id);
      continue;
    }
    const death = (deaths.get(o.id) || []).find(d => d.f >= o.f);
    const s = { f: o.f, unit: o.id, end: o.f + SELFD_OPEN_SEC * 30, exact: false };
    if (death && death.f - o.f <= SELFD_MAX_SEC * 30) {
      s.end = death.f;
      s.exact = !death.cause;
    }
    selfds.push(s);
    open.set(o.id, s);
  }
}
// diedBetween: a destroyed event for id in sim-frame range (f0, f1].
function diedBetween(id, f0, f1) {
  const a = destroyedAt.get(id);
  if (a === undefined) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] > f0 && a[i] <= f1) return true;
  }
  return false;
}

// indexGhostSightings records every structure in one decoded keyframe.
// streamKeys decodes keyframes strictly in chunk order, so each id's sighting
// list stays sorted by frame. ~dozens of structures x dozens of chunks: tiny.
function indexGhostSightings(kf) {
  const u = kf.u;
  for (let i = 0; i < u.length; i += STRIDE) {
    const def = u[i + F.DEF];
    if (!defFp.get(def)) continue; // structures only (footprint = structure)
    const id = u[i + F.ID];
    let a = ghostIndex.get(id);
    if (a === undefined) ghostIndex.set(id, a = []);
    a.push({
      f: kf.f, def, team: u[i + F.TEAM], x: u[i + F.X], z: u[i + F.Z],
      hp: u[i + F.HP], maxHp: u[i + F.MAXHP],
    });
  }
  recomputeGhosts(); // sightings near the playhead may have just arrived
}

const _curIds = new Set(); // scratch: ids in the displayed frame
// recomputeGhosts rebuilds the ghost set for the currently displayed frame
// from the sighting index — valid after any playhead move, forward or back.
function recomputeGhosts() {
  ghostBuildings.clear();
  if (!data || dispIdx < 0) return;
  const fr = data.frames[dispIdx];
  if (!fr) return;
  const curF = frameNumAt(dispIdx);
  const cu = fr.u;
  _curIds.clear();
  for (let i = 0; i < cu.length; i += STRIDE) _curIds.add(cu[i + F.ID]);
  for (const [id, sightings] of ghostIndex) {
    if (_curIds.has(id)) continue;
    let e = null; // latest sighting at or before the displayed frame
    for (let k = sightings.length - 1; k >= 0; k--) {
      if (sightings[k].f <= curF) { e = sightings[k]; break; }
    }
    if (e === null) continue;        // not seen yet at this point of the game
    if (diedBetween(id, e.f, curF)) continue; // its death was witnessed
    ghostBuildings.set(id, e);
  }
}

const _flashPrevHp = new Map(); // scratch: id -> hp in the previous frame
// noteFrameAdvance runs whenever the DISPLAYED frame changes: the ghost set
// is recomputed for the new frame, damage flashes only on a single-sample
// advance while playing.
function noteFrameAdvance() {
  if (dispIdx === flashSeenIdx) return;
  const prevIdx = flashSeenIdx;
  flashSeenIdx = dispIdx;
  recomputeGhosts();
  if (!playRAF) return;                // flash only while actually playing
  if (dispIdx !== prevIdx + 1) return; // jump/scrub/first frame: no comparison
  const pf = data.frames[prevIdx], cf = data.frames[dispIdx];
  if (!pf || !cf) return;
  const pu = pf.u, cu = cf.u;
  _flashPrevHp.clear();
  for (let i = 0; i < pu.length; i += STRIDE) _flashPrevHp.set(pu[i + F.ID], pu[i + F.HP]);
  const now = performance.now();
  const speed = +document.getElementById('speed').value || 1;
  const intervalMs = (secPerFrame / speed) * 1000; // real duration of one sample interval
  for (let i = 0; i < cu.length; i += STRIDE) {
    const ph = _flashPrevHp.get(cu[i + F.ID]);
    // A falling wreck loses health every sample without being shot at, so
    // flashing it would strobe red the whole way down. It is grey already.
    if (deadHp(cu[i + F.HP], cu[i + F.MAXHP])) continue;
    if (ph !== undefined && cu[i + F.HP] < ph) {
      damageFlash.set(cu[i + F.ID], now + Math.random() * intervalMs);
    }
  }
}

// applyTeamColors (re)derives everything that hangs off the team palette.
function applyTeamColors() {
  teamColor = computeTeamColors();
  teamTint = new Map();
  flashTargetOf = new Map();
  for (const id in teamColor) {
    const tint = cssToTint(teamColor[id]);
    teamTint.set(+id, tint);
    flashTargetOf.set(+id, flashTargetFor(tint));
  }
  colorGen++;
}

function teamLabel(t) {
  if (t.player) return t.player;
  const side = t.side ? ` (${t.side})` : '';
  return `Team ${t.team}${side}`;
}

// ---- player comms: chat + map drawings -------------------------------------
// data.comms is everything the capture's players wrote or drew, in frame order
// (see decodeComms). It splits into two consumers: the map marks (points,
// lines, erases) drawn in world space on the overlay canvas, and the chat log
// in the sidebar.
//
// LIFETIME: a mark stays on the map for MARK_LIFETIME game-seconds, matching
// BAR's own "Auto mapmark eraser" widget — the marks a replay shows are then
// the ones the players actually had in front of them. The engine itself never
// expires a mark; only an explicit erase removes it, which is why erasedAt
// below is precomputed rather than the lifetime being the whole story.

const MARK_LIFETIME = 60;   // game-seconds a drawing stays on the map
const MARK_FADE = 8;        // game-seconds of fade-out at the end of that
const MARK_ERASE_RADIUS = 100; // elmos; the engine's CInMapDrawModel constant

let marks = [];             // point/line comms in frame order, with erasedAt
let chatLines = [];         // chat comms in frame order
let commTeamOf = new Map(); // playerID -> team id (-1 for spectators)

// buildCommIndex splits data.comms into the two views and resolves, for every
// mark, the frame an erase removed it at (Infinity when none did).
//
// An erase clears every mark ANCHORED within MARK_ERASE_RADIUS of it (a
// point's position, a line's first end) — the engine's own rule. Resolving it
// once here rather than per animation tick keeps drawing O(marks on screen):
// the backwards scan stops at the lifetime horizon, since a mark older than
// that is already gone and cannot be erased again.
function buildCommIndex() {
  marks = [];
  chatLines = [];
  commTeamOf = new Map();
  for (const p of data.players || []) commTeamOf.set(p.id, p.spec ? -1 : p.team);
  const comms = data.comms || [];
  const lifetime = MARK_LIFETIME * 30;
  for (const c of comms) {
    if (c.k === 'chat') { chatLines.push(c); continue; }
    if (c.k === 'point' || c.k === 'line') { marks.push({ c, erasedAt: Infinity }); continue; }
    if (c.k !== 'erase') continue;
    const r2 = MARK_ERASE_RADIUS * MARK_ERASE_RADIUS;
    for (let i = marks.length - 1; i >= 0; i--) {
      const m = marks[i];
      if (c.f - m.c.f > lifetime) break; // older than the horizon: already gone
      if (m.erasedAt !== Infinity) continue;
      const dx = m.c.x - c.x, dz = m.c.z - c.z;
      if (dx * dx + dz * dz < r2) m.erasedAt = c.f;
    }
  }
}

// firstMarkAt returns the index of the first mark whose frame is >= f.
function firstMarkAt(f) {
  let lo = 0, hi = marks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (marks[mid].c.f < f) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// commColor is the author's team colour; spectators and unresolved authors get
// the neutral unknown-team grey, so a mark is never invisible.
function commColor(playerID) {
  const team = commTeamOf.get(playerID);
  return (team !== undefined && team >= 0 && teamColor[team]) || '#9aa6b2';
}

function commName(c) {
  if (c.n) return c.n;
  for (const p of data.players || []) if (p.id === c.p) return p.name;
  return c.p >= 0 ? 'player ' + c.p : '?';
}

// drawMarks paints the map drawings visible at sim frame f onto the overlay
// canvas, in world space (they scale and pan with the map, unlike the icons).
// Points are a diamond plus their label; lines are the segment they were drawn
// as, so a freehand scribble comes back as the shape its author traced.
function drawMarks(f) {
  const lifetime = MARK_LIFETIME * 30, fade = MARK_FADE * 30;
  let i = firstMarkAt(f - lifetime);
  let labels = null;
  for (; i < marks.length; i++) {
    const m = marks[i];
    if (m.c.f > f) break;
    const end = Math.min(m.c.f + lifetime, m.erasedAt);
    if (f >= end) continue;
    const left = end - f;
    octx.globalAlpha = left < fade ? left / fade : 1;
    octx.strokeStyle = commColor(m.c.p);
    const sx = viewW / 2 + (m.c.x - center.x) * scale;
    const sy = viewH / 2 + (m.c.z - center.z) * scale;
    if (m.c.k === 'line') {
      const ex = viewW / 2 + (m.c.x2 - center.x) * scale;
      const ey = viewH / 2 + (m.c.z2 - center.z) * scale;
      if ((sx < 0 && ex < 0) || (sy < 0 && ey < 0) ||
        (sx > viewW && ex > viewW) || (sy > viewH && ey > viewH)) continue;
      octx.lineWidth = 2;
      octx.beginPath();
      octx.moveTo(sx, sy);
      octx.lineTo(ex, ey);
      octx.stroke();
      continue;
    }
    if (sx < -20 || sy < -20 || sx > viewW + 20 || sy > viewH + 20) continue;
    // A marker: a diamond, drawn at constant screen size like the unit icons.
    const r = 7;
    octx.lineWidth = 2;
    octx.beginPath();
    octx.moveTo(sx, sy - r);
    octx.lineTo(sx + r, sy);
    octx.lineTo(sx, sy + r);
    octx.lineTo(sx - r, sy);
    octx.closePath();
    octx.stroke();
    if (m.c.t) (labels || (labels = [])).push([sx, sy, m.c.t, octx.strokeStyle, octx.globalAlpha]);
  }
  // Labels last, so no later mark's stroke crosses one.
  if (labels) {
    octx.textAlign = 'center';
    octx.textBaseline = 'bottom';
    octx.font = '12px system-ui, sans-serif';
    octx.lineWidth = 3;
    octx.strokeStyle = 'rgba(8, 12, 16, 0.85)';
    for (const [x, y, text, color, alpha] of labels) {
      octx.globalAlpha = alpha;
      octx.strokeText(text, x, y - 10);
      octx.fillStyle = color;
      octx.fillText(text, x, y - 10);
    }
  }
  octx.globalAlpha = 1;
}

// ---- chat log ---------------------------------------------------------------
// The conversation SO FAR, in the sidebar: only what has been said by the
// playhead is shown, and the box stays parked at the bottom so the newest line
// is the one you are looking at. Nothing is spoiled by a message that has not
// happened yet, and a row's click seeks back to when it was said.
//
// Parking is the usual stick-to-bottom rule: scroll away and the box stops
// following, scroll back down to the bottom and it resumes. Our own scrolling
// fires the same event and simply re-confirms the stick, so no suppress flag is
// needed.

const CHAT_DEST_TAG = { ally: 'ally', spec: 'spec', private: 'pm', lobby: 'lobby' };
const CHAT_STICK_SLACK = 4; // px from the bottom still counted as "parked"
let chatBuilt = false;      // rows exist for the current replay
let chatCursor = -1;        // index of the newest row at or before the playhead
let chatStick = true;       // follow the playhead (false once scrolled away)

// ---- chat bubbles -----------------------------------------------------------
// A message also pops up over its speaker on the map, the way it would have in
// the game, so you can see WHERE the person calling the play is. The anchor is
// the speaker's COMMANDER — a player's avatar, and the one unit that is theirs
// alone. When it is dead (chat outlives commanders in a long game) the bubble
// falls back to the centroid of whatever that team still owns, which keeps it
// on their side of the map; a speaker with no units left, a spectator, or a
// battleroom relay gets no bubble at all and lives only in the sidebar.
//
// A bubble does NOT follow its anchor once it is up. The position is resolved
// when a speaker's first live message appears and then held for as long as any
// of their messages is showing (bubbleAnchor), so a burst reads as one stable
// stack and a commander wandering off — or a centroid drifting as the team
// builds and dies — cannot drag the words across the map. The next thing that
// player says, once the stack has cleared, is placed wherever they are then.

const BUBBLE_LIFETIME = 9;  // game-seconds a bubble hovers, at 1x playback
const BUBBLE_FADE = 2;      // game-seconds of fade-out at the end of that
const BUBBLE_STACK = 3;     // most recent messages shown per speaker
// Bubble width cap. Set from the CEILING rather than to taste: the engine
// refuses to send a chat message longer than 127 characters
// (ChatMessage::MAX_MSG_SIZE = UINT8_MAX/2), which at 12px is around 775px, so
// 800 means real messages stop being cut off rather than merely being cut off
// less often. Only a message of 127 unusually wide glyphs still ellipsizes.
// Measured over 543 messages from five published replays, the previous 480
// trimmed about 2% of them.
const BUBBLE_MAX_PX = 800;
const BUBBLE_PAD = 5;
const BUBBLE_LINE = 16;     // px between stacked bubbles

// Lifetime is measured in GAME time but read in WALL time, so playback speed
// has to stretch it: at 16x a 9-game-second bubble is on screen for half a
// second, far too short to read. Scaling by the speed factor keeps the
// wall-clock duration constant instead — capped at BUBBLE_SPEED_CAP, because
// past that the bubbles linger long enough to bury the battle they are about.
// Only while PLAYING: paused, the playhead does not move and a bubble never
// expires anyway, and scrubbing is at the reader's own pace.
//
// The factor is applied ONCE, when a bubble appears, and its expiry frozen in
// bubbleExpiry. Re-deriving the window from the current speed every frame
// measures it backwards from NOW, so changing speed mid-playback resurrects
// old messages (window widens) or kills live ones (window narrows) — bubbles
// visibly popping in and out for no reason but the speed control.
const BUBBLE_SPEED_CAP = 16;

function bubbleSpeedFactor() {
  if (!playRAF) return 1;
  return Math.min(+document.getElementById('speed').value || 1, BUBBLE_SPEED_CAP);
}

// A commander's internal def name in BAR: <faction>com, plus the level variants
// (armcomlvl3) and Legion's upgrade paths (legcomoff, legcomt2def). The prefix
// match deliberately excludes DECOY commanders (armdecom/cordecom/legdecom),
// which are fakes and can exist several at a time, and everything that merely
// contains "com" (comeffigylvl2, dummycom, mission_command_tower); the boss
// test drops the scavenger/AI commanders, which belong to no player.
const COMMANDER_RE = /^(arm|cor|leg)com/;
let defIsCom = new Map();     // def id -> is it a player's commander
let bubbleAnchor = new Map(); // playerID -> [x, z, team] held while they are on screen
let bubbleExpiry = new Map(); // chat index -> [expireFrame, fadeFrames], frozen when it appears
let bubbleText = new Map();   // message text -> [fitted text, width]; see fitBubbleText
let teamLastSeen = new Map(); // team -> [x, z] where it was last seen holding anything

function buildCommanderDefs() {
  defIsCom = new Map();
  const defs = data.unitDefs || {};
  for (const id in defs) {
    const name = defs[id];
    defIsCom.set(+id, COMMANDER_RE.test(name) && !name.includes('boss'));
  }
}

// firstChatAt returns the index of the first chat line at or after frame f.
function firstChatAt(f) {
  let lo = 0, hi = chatLines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (chatLines[mid].f < f) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// textColorOn picks black or white for text drawn on a team colour, so a bubble
// stays readable whichever end of the palette the team sits at.
function textColorOn(css) {
  const [r, g, b] = cssToTint(css);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 0.55 ? '#0b0e12' : '#ffffff';
}

// tintToCss turns the 0..1 triple cssToTint hands back into a #rrggbb string,
// which is how a derived colour gets into an inline style.
function tintToCss(rgb) {
  return '#' + rgb.map(v =>
    Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
}

function roundRectPath(c, x, y, w, h, r) {
  if (c.roundRect) { c.beginPath(); c.roundRect(x, y, w, h, r); return; }
  c.beginPath();
  c.rect(x, y, w, h);
}

// SPEC_KEY groups every spectator's chat into one stack: they have no units, so
// they all share one anchor and would otherwise draw on top of each other. A
// string cannot collide with the numeric player ids used for everyone else.
const SPEC_KEY = 'spec';

// Bubbles can be switched off from the sidebar — they sit on top of the map,
// which is sometimes exactly what you are trying to look at.
let showBubbles = true;

// Spectator bubbles are their own thing: black, so they never read as a team's
// colour, with the speaker's name always in yellow.
const SPEC_BG = '#0b0e12';
const SPEC_NAME_INK = '#ffd24a';
const SPEC_ALL_INK = '#ffffff';
const BUBBLE_MIN_TEXT_PX = 60; // never squeeze the message out entirely

const QUIET_GRID = 16;         // cells per axis when hunting for somewhere empty
const QUIET_CENTRE_PULL = 0.3; // how hard the middle is preferred over emptiness
let quietAnchor = null; // [x, z] the spectators' corner, resolved once per replay

// quietSpot returns the centre of the calmest map cell NEAR THE MIDDLE — where
// spectator chat goes, since spectators own nothing to speak from.
//
// Both halves of that matter. Purely emptiest lands out at the rim, far from
// anything worth watching; purely central lands in the middle of the fighting.
// So each cell is scored on its density plus a QUIET_CENTRE_PULL-weighted
// penalty for distance from the centre, and the lowest score wins: quiet
// ground, as close in as quiet ground gets.
//
// The density is BLURRED over each cell's 3x3 neighbourhood first. Scoring
// cells in isolation picks a one-cell gap in the middle of a battlefield —
// empty itself, ringed by the busiest cells on the map — which is not a calm
// place to put anything. Blurring looks for a calm POCKET instead.
//
// Tuned against a real 8v8's keyframes rather than by eye. Unblurred on a 12
// grid it chose dead centre with 6.5% of the busiest cell's traffic in it;
// these settings choose a cell with NO units at all, whose neighbourhood
// carries 2% of the peak, 27% of the way from the centre to a corner.
//
// Counted over every decoded keyframe rather than the current frame, so the
// spot is a property of the whole game and not of wherever the playhead
// happened to be when the first spectator spoke; and resolved ONCE, so
// spectator chat always appears in the same place instead of wandering.
// Returns null while no keyframe has decoded yet, leaving the caller to retry.
function quietSpot() {
  if (quietAnchor) return quietAnchor;
  const b = data && data.bounds;
  if (!b) return null;
  const cw = (b.maxX - b.minX) / QUIET_GRID, ch = (b.maxZ - b.minZ) / QUIET_GRID;
  if (!(cw > 0 && ch > 0)) return null;
  const count = new Float64Array(QUIET_GRID * QUIET_GRID);
  let seen = 0;
  for (const kf of keyFrames) {
    if (!kf) continue;
    seen++;
    const ku = kf.u;
    for (let i = 0; i < ku.length; i += STRIDE) {
      const cx = Math.min(QUIET_GRID - 1, Math.max(0, Math.floor((ku[i + F.X] - b.minX) / cw)));
      const cz = Math.min(QUIET_GRID - 1, Math.max(0, Math.floor((ku[i + F.Z] - b.minZ) / ch)));
      count[cz * QUIET_GRID + cx]++;
    }
  }
  if (!seen) return null;
  // Box-blur over the 3x3 neighbourhood: a gap between two armies is empty but
  // not calm.
  const dens = new Float64Array(count.length);
  for (let cz = 0; cz < QUIET_GRID; cz++) {
    for (let cx = 0; cx < QUIET_GRID; cx++) {
      let sum = 0, n = 0;
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx, z = cz + dz;
          if (x < 0 || z < 0 || x >= QUIET_GRID || z >= QUIET_GRID) continue;
          sum += count[z * QUIET_GRID + x];
          n++;
        }
      }
      dens[cz * QUIET_GRID + cx] = sum / n;
    }
  }
  let busiest = 0;
  for (let i = 0; i < dens.length; i++) if (dens[i] > busiest) busiest = dens[i];
  const mid = (QUIET_GRID - 1) / 2;
  const maxDist = Math.hypot(mid, mid);
  let best = -1, bestScore = Infinity;
  for (let cz = 0; cz < QUIET_GRID; cz++) {
    for (let cx = 0; cx < QUIET_GRID; cx++) {
      const i = cz * QUIET_GRID + cx;
      const density = busiest > 0 ? dens[i] / busiest : 0;
      const pull = QUIET_CENTRE_PULL * (Math.hypot(cx - mid, cz - mid) / maxDist);
      const score = density + pull;
      if (score < bestScore) { bestScore = score; best = i; }
    }
  }
  quietAnchor = [b.minX + (best % QUIET_GRID + 0.5) * cw, b.minZ + ((best / QUIET_GRID | 0) + 0.5) * ch];
  return quietAnchor;
}

// fitBubbleText returns [text, width] for a message, trimmed with an ellipsis
// if it would overrun BUBBLE_MAX_PX. Memoized on the text because the font and
// the cap are constants, so the answer never changes — and without that the
// trim ran a measureText per dropped character, per bubble, on every rendered
// frame.
function fitBubbleText(raw, maxPx) {
  const key = maxPx + '|' + raw;
  let hit = bubbleText.get(key);
  if (hit) return hit;
  let text = raw;
  let w = octx.measureText(text).width;
  if (w > maxPx) {
    while (text.length > 1 && octx.measureText(text + '\u2026').width > maxPx) {
      text = text.slice(0, -1);
    }
    text += '\u2026';
    w = octx.measureText(text).width;
  }
  hit = [text, w];
  bubbleText.set(key, hit);
  return hit;
}

// lastSeenOf finds where a team was last on the map: the newest keyframe at or
// before the playhead that still held any of its units, taking its commander's
// position if it had one and the centre of mass otherwise.
//
// This is where a wiped-out player's chat goes — and losing everything is
// exactly when people have something to say, so without it the messages that
// most want a place on the map were the ones that had none. Cached per team,
// which is safe because it is only ever consulted for a team that has nothing
// left: one that still owns units is placed from the live frame instead.
function lastSeenOf(team) {
  const hit = teamLastSeen.get(team);
  if (hit) return hit;
  for (let c = chunkOf(idx); c >= 0; c--) {
    const kf = keyFrames[c];
    if (!kf) continue;
    const ku = kf.u;
    let cx = 0, cz = 0, n = 0, com = -1;
    for (let i = 0; i < ku.length; i += STRIDE) {
      if (ku[i + F.TEAM] !== team) continue;
      cx += ku[i + F.X]; cz += ku[i + F.Z]; n++;
      if (com < 0 && defIsCom.get(ku[i + F.DEF])) com = i;
    }
    if (!n) continue;
    const at = com >= 0 ? [ku[com + F.X], ku[com + F.Z]] : [cx / n, cz / n];
    teamLastSeen.set(team, at);
    return at;
  }
  return null;
}

// chatBody is the message as a bubble shows it. Talking to EVERYONE is marked,
// because team chat is the norm during a game and public chat is the exception
// worth noticing — an unmarked bubble is something said to that player's own
// side.
function chatBody(c) {
  return (c.d === 'all' ? '[ALL] ' : '') + c.t;
}

// bubbleRuns splits a message into the coloured runs its bubble draws, each
// with its measured width. A player's bubble is one run in the ink its team
// colour calls for. A SPECTATOR's is two: the "(s) name:" prefix, always
// yellow, then the message — yellow when it went to the spectator channel,
// white when it went to everyone, where it also carries an [ALL] marker. The
// prefix is never trimmed; the message is fitted to whatever width it leaves.
function bubbleRuns(c, isSpec, ink) {
  if (!isSpec) {
    const [text, w] = fitBubbleText(chatBody(c), BUBBLE_MAX_PX);
    return [[text, ink, w]];
  }
  const [head, hw] = fitBubbleText(`(s) ${commName(c)}: `, BUBBLE_MAX_PX);
  const [body, bw] = fitBubbleText(
    chatBody(c), Math.max(BUBBLE_MIN_TEXT_PX, BUBBLE_MAX_PX - hw));
  return [[head, SPEC_NAME_INK, hw], [body, c.d === 'spec' ? SPEC_NAME_INK : SPEC_ALL_INK, bw]];
}

// drawChatBubbles paints the messages spoken within the (speed-scaled) bubble
// lifetime over their speakers. u is the displayed frame's unit array.
function drawChatBubbles(f, u) {
  if (!showBubbles || !chatLines.length || !u) return;
  const scaleT = bubbleSpeedFactor();
  // Scan against the WIDEST window any bubble could have been given, then let
  // each one's own frozen expiry decide — the speed in force now must not
  // reach back and re-time bubbles that are already up.
  const start = firstChatAt(f - BUBBLE_LIFETIME * 30 * BUBBLE_SPEED_CAP);
  for (const i of bubbleExpiry.keys()) {
    // Forget anything past the widest window, or that the playhead has scrubbed
    // back before, so a rewatch is timed at whatever speed it is rewatched.
    if (i < start || chatLines[i].f > f) bubbleExpiry.delete(i);
  }

  // Live messages, grouped by speaker and oldest first. SPECTATORS share one
  // key: they share one anchor, so keeping them apart would stack their bubbles
  // on top of each other at the same spot. Merged, they read as one
  // conversation — each line names its own author.
  const byPlayer = new Map(); // playerID | SPEC_KEY -> [{c, alpha}]
  for (let i = start; i < chatLines.length; i++) {
    const c = chatLines[i];
    if (c.f > f) break;
    let t = bubbleExpiry.get(i);
    if (t === undefined) {
      // Freeze the timing the moment the bubble appears, at the speed then in
      // force. Reaching for the speed on every frame instead is what made a
      // mid-playback speed change pop bubbles in and out: the window it
      // multiplies is measured backwards from NOW, so widening it resurrects
      // old messages and narrowing it kills live ones.
      t = [c.f + BUBBLE_LIFETIME * 30 * scaleT, BUBBLE_FADE * 30 * scaleT];
      bubbleExpiry.set(i, t);
    }
    const left = t[0] - f;
    if (left <= 0) continue; // fully faded: don't let it hold a stack slot
    const key = commTeamOf.get(c.p) === -1 ? SPEC_KEY : c.p;
    const list = byPlayer.get(key) || [];
    list.push({ c, alpha: left < t[1] ? left / t[1] : 1 });
    byPlayer.set(key, list);
  }
  // A speaker whose stack has cleared releases their anchor, so their next
  // message is placed wherever they are by then.
  for (const p of bubbleAnchor.keys()) {
    if (!byPlayer.has(p)) bubbleAnchor.delete(p);
  }
  if (!byPlayer.size) return;

  // Anchor whoever has just started speaking. Everyone already on screen keeps
  // the position they were given, so this pass over the frame only happens on
  // the frames where a new speaker appears — most ticks do no work at all.
  const fresh = new Map(); // team -> [key]
  for (const key of byPlayer.keys()) {
    if (bubbleAnchor.has(key)) continue;
    if (key === SPEC_KEY) {
      // Spectators own no units, so they get the quietest ground on the map.
      // Left unset when that cannot be computed yet (no keyframe decoded), so
      // the next tick tries again rather than blanking them for good.
      const at = quietSpot();
      if (at) bubbleAnchor.set(key, [at[0], at[1], -1]);
      continue;
    }
    const team = commTeamOf.get(key);
    if (team === undefined || team < 0) { // lobby relay: nobody on the map to point at
      bubbleAnchor.set(key, null);
      continue;
    }
    fresh.set(team, (fresh.get(team) || []).concat(key));
  }
  if (fresh.size) {
    const com = new Map(), sum = new Map();
    for (let i = 0; i < u.length; i += STRIDE) {
      const t = u[i + F.TEAM];
      if (!fresh.has(t)) continue;
      const acc = sum.get(t);
      if (acc) { acc[0] += u[i + F.X]; acc[1] += u[i + F.Z]; acc[2]++; }
      else sum.set(t, [u[i + F.X], u[i + F.Z], 1]);
      if (defIsCom.get(u[i + F.DEF]) && !com.has(t)) com.set(t, i);
    }
    for (const [team, players] of fresh) {
      let at = null;
      const ci = com.get(team);
      if (ci !== undefined) {
        const q = interpPos(u, ci);
        at = [q[0], q[1], team];
      } else {
        const acc = sum.get(team);
        if (acc) at = [acc[0] / acc[2], acc[1] / acc[2], team];
        else {
          // Nothing of theirs is left: speak from where they were wiped out.
          const last = lastSeenOf(team);
          if (last) at = [last[0], last[1], team];
        }
      }
      for (const key of players) bubbleAnchor.set(key, at);
    }
  }

  octx.textAlign = 'left';   // runs are positioned by hand (see bubbleRuns)
  octx.textBaseline = 'middle';
  octx.font = '12px system-ui, sans-serif';
  for (const [key, list] of byPlayer) {
    const at = bubbleAnchor.get(key);
    if (!at) continue; // nothing of theirs was on the map when they spoke
    const sx = viewW / 2 + (at[0] - center.x) * scale;
    const sy = viewH / 2 + (at[1] - center.z) * scale;
    if (sx < -BUBBLE_MAX_PX || sy < -80 || sx > viewW + BUBBLE_MAX_PX || sy > viewH + 40) continue;

    const isSpec = key === SPEC_KEY;
    const fill = isSpec ? SPEC_BG : (teamColor[at[2]] || '#9aa6b2');
    const ink = textColorOn(fill);
    const shown = list.slice(-BUBBLE_STACK);
    // Newest sits closest to the unit; older ones stack upward.
    shown.forEach((b, k) => {
      const y = sy - 22 - (shown.length - 1 - k) * BUBBLE_LINE;
      const runs = bubbleRuns(b.c, isSpec, ink);
      let total = 0;
      for (const r of runs) total += r[2];
      octx.globalAlpha = b.alpha;
      octx.fillStyle = fill;
      roundRectPath(octx, sx - total / 2 - BUBBLE_PAD, y - 8, total + BUBBLE_PAD * 2, 16, 4);
      octx.fill();
      // A dark outline vanishes on the spectators' black, so they get a dim
      // version of their own yellow instead.
      octx.strokeStyle = isSpec ? 'rgba(255, 210, 74, 0.45)' : 'rgba(8, 12, 16, 0.55)';
      octx.lineWidth = 1;
      octx.stroke();
      // Runs are laid left to right from the centred block, so a two-tone
      // bubble stays centred on its anchor like a one-tone one.
      let x = sx - total / 2;
      for (const [text, color, w] of runs) {
        octx.fillStyle = color;
        octx.fillText(text, x, y);
        x += w;
      }
    });
  }
  octx.globalAlpha = 1;
}

function renderChat() {
  const box = document.getElementById('chat');
  const wrap = document.getElementById('chatwrap');
  if (!box || !wrap) return;
  // The card lists chat AND the map markers that carry text — a marker's
  // label is something a player said, just written on the map, and on the map
  // it is gone after a minute. Unlabelled marks and drawings stay on the map.
  chatRows = chatLines.concat(marks.map(m => m.c).filter(c => c.k === 'point' && c.t))
    .sort((x, y) => x.f - y.f);
  wrap.style.display = chatRows.length ? '' : 'none';
  box.innerHTML = '';
  chatBuilt = chatRows.length > 0;
  chatCursor = -1;
  chatStick = true;
  if (!chatBuilt) return;
  chatRows.forEach(c => {
    const row = document.createElement('div');
    // Every row starts UNSENT, which the stylesheet hides; updateChat reveals
    // them as the playhead reaches them. That is why chatCursor starts at -1.
    // What kind of row it is rides it as a class, which is all the chat
    // card's switches need (see setChatShown).
    const marker = c.k === 'point';
    row.className = 'chatrow future ' + (chatBySpec(c) ? 'byspec' : 'byplayer') + (marker ? ' marker' : '');
    const tag = marker ? null : CHAT_DEST_TAG[c.d];
    row.innerHTML =
      `<span class="chattime">${escapeHtml(fmtTime(c.f / 30))}</span>` +
      (tag ? `<span class="chattag">${escapeHtml(tag)}</span>` : '') +
      (marker ? '<svg class="pin" viewBox="0 0 10 14" aria-hidden="true"><path d="M5 13.5 C2 9 1 7.2 1 5 A4 4 0 0 1 9 5 C9 7.2 8 9 5 13.5 Z"/></svg>' : '') +
      `<b style="color:${escapeHtml(commColor(c.p))}">${escapeHtml(commName(c))}</b> ` +
      `<span>${escapeHtml(c.t)}</span>`;
    // A chat line goes back to when it was said; a marker also brings the
    // map to where it was placed.
    row.title = marker ? 'Show the marker on the map' : 'Jump to ' + fmtTime(c.f / 30);
    row.addEventListener('click', () => {
      if (data.sampleEvery > 0) go(Math.round(c.f / data.sampleEvery));
      if (marker) panTo(c.x, c.z);
    });
    box.appendChild(row);
  });
  // Assignment rather than addEventListener: #chat outlives every replay load,
  // and stacking a handler per load would be a slow leak.
  box.onscroll = () => {
    chatStick = box.scrollHeight - box.scrollTop - box.clientHeight <= CHAT_STICK_SLACK;
  };
}

// CHAT_SWITCHES: the chat card's on/off pills. Players' talk and the markers
// start on; the spectators' talk starts off — it is mostly the audience
// chatting among itself, and a reader asks for it when they want it. Each pill
// is offered only when this replay has a row of its kind. The choice is kept
// in localStorage, so it carries to the next replay.
const CHAT_SWITCHES = [['players', 'Players'], ['spec', 'Spec'], ['markers', 'Markers']];
const CHAT_SHOWN_KEY = 'barreplay.chatshown';
const chatShown = { players: true, spec: false, markers: true };
let chatRows = [];         // what the chat card lists: chat + labelled markers

// chatBySpec: said (or marked) by a spectator, or on the spectators' channel.
function chatBySpec(c) {
  return c.d === 'spec' || commTeamOf.get(c.p) === -1;
}

function initChatFilter() {
  try {
    const saved = JSON.parse(localStorage.getItem(CHAT_SHOWN_KEY) || 'null');
    if (saved) for (const [k] of CHAT_SWITCHES) if (typeof saved[k] === 'boolean') chatShown[k] = saved[k];
  } catch { /* a corrupt or blocked store keeps the defaults */ }
}

function renderChatFilter() {
  const box = document.getElementById('chatfilter');
  const has = {
    players: chatRows.some(c => c.k === 'chat' && !chatBySpec(c)),
    spec: chatRows.some(c => chatBySpec(c)),
    markers: chatRows.some(c => c.k === 'point'),
  };
  box.innerHTML = '';
  // One kind of row has nothing to switch between.
  if (CHAT_SWITCHES.filter(([k]) => has[k]).length > 1) {
    for (const [k, label] of CHAT_SWITCHES) {
      if (!has[k]) continue;
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.dataset.f = k;
      b.onclick = () => setChatShown(k, !chatShown[k]);
      box.appendChild(b);
    }
  }
  applyChatShown();
}

function setChatShown(k, on) {
  chatShown[k] = on;
  try { localStorage.setItem(CHAT_SHOWN_KEY, JSON.stringify(chatShown)); } catch { /* not kept */ }
  applyChatShown();
}

// applyChatShown hides the switched-off kinds (classes on the box; the
// stylesheet does the hiding) and parks the box at the bottom again, since the
// rows it was scrolled among may be gone.
function applyChatShown() {
  const box = document.getElementById('chat');
  box.className = CHAT_SWITCHES.filter(([k]) => !chatShown[k]).map(([k]) => 'no-' + k).join(' ');
  for (const b of document.getElementById('chatfilter').children) {
    const on = chatShown[b.dataset.f];
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on);
  }
  chatStick = true;
  box.scrollTop = box.scrollHeight;
}

// initSidePanel wires the right panel's hide button and the map's button that
// brings it back. The choice is kept in localStorage. A phone held sideways
// (PHONE_MQ) starts with the panel hidden whatever was kept: there the map is
// the screen, and the panel opens over it as a drawer (style.css).
const SIDE_HIDDEN_KEY = 'barreplay.sidehidden';
const PHONE_MQ = '(max-height: 500px) and (orientation: landscape), (max-width: 700px)';
function initSidePanel() {
  const set = (hidden, keep) => {
    document.body.classList.toggle('side-hidden', hidden);
    if (keep) { try { localStorage.setItem(SIDE_HIDDEN_KEY, hidden ? '1' : ''); } catch { /* not kept */ } }
    resize();
    scheduleDraw();
  };
  let kept = false;
  try { kept = localStorage.getItem(SIDE_HIDDEN_KEY) === '1'; } catch { /* default */ }
  const phone = window.matchMedia && window.matchMedia(PHONE_MQ).matches;
  document.body.classList.toggle('side-hidden', kept || phone);
  // On a phone the choice is not kept: the drawer is a glance, not a layout.
  document.getElementById('sidehide').onclick = () => set(true, !phone);
  document.getElementById('sideopen').onclick = () => set(false, !phone);
}

// panTo centres the map on a world point at the current zoom.
function panTo(x, z) {
  center.x = x;
  center.z = z;
  scheduleDraw();
}

// updateChat reveals the rows the playhead has now reached and keeps the box
// parked at the bottom. It runs on every playback tick, so it exits immediately
// unless the boundary actually moved.
function updateChat(f) {
  if (!chatBuilt) return;
  let cursor = -1;
  for (let i = 0; i < chatRows.length && chatRows[i].f <= f; i++) cursor = i;
  if (cursor === chatCursor) return;
  const box = document.getElementById('chat');
  const rows = box.children;
  // Only the rows that changed side of the boundary need touching — scrubbing
  // backwards hides them again just as cheaply.
  const lo = Math.min(chatCursor, cursor) + 1, hi = Math.max(chatCursor, cursor);
  for (let i = lo; i <= hi && i < rows.length; i++) {
    rows[i].classList.toggle('future', i > cursor);
  }
  chatCursor = cursor;
  if (chatStick) box.scrollTop = box.scrollHeight;
}

// ---- coordinate transforms ------------------------------------------------
function w2s(x, z) {
  return [viewW / 2 + (x - center.x) * scale, viewH / 2 + (z - center.z) * scale];
}
function s2w(sx, sy) {
  return [(sx - viewW / 2) / scale + center.x, (sy - viewH / 2) / scale + center.z];
}

function resize() {
  const r = cv.parentElement.getBoundingClientRect();
  DPR = window.devicePixelRatio || 1;
  viewW = r.width;
  viewH = r.height;
  cv.width = Math.round(viewW * DPR);
  cv.height = Math.round(viewH * DPR);
  cv.style.width = viewW + 'px';
  cv.style.height = viewH + 'px';
  if (glcv) {
    glcv.width = Math.round(viewW * DPR);
    glcv.height = Math.round(viewH * DPR);
    glcv.style.width = viewW + 'px';
    glcv.style.height = viewH + 'px';
  }
  if (ovcv) {
    ovcv.width = Math.round(viewW * DPR);
    ovcv.height = Math.round(viewH * DPR);
    ovcv.style.width = viewW + 'px';
    ovcv.style.height = viewH + 'px';
  }
  if (fitPending && data && viewW && viewH) fitView();
  // Assigning a canvas's width CLEARS it, even to the same value, so the
  // base layer must repaint: its skip key (lastBaseKey) only sees the size,
  // and a resize that kept it (the clip window dragged, not resized) left
  // the map solid black until something else changed.
  lastBaseKey = '';
  draw();
}
window.addEventListener('resize', resize);

// Fit the whole map extent into the viewport with a margin. While the map is
// hidden (a replay opened on its Summary tab) the viewport has no size, so
// the fit waits for the first resize that gives it one.
let fitPending = false;
function fitView() {
  if (!viewW || !viewH) { fitPending = true; return; }
  fitPending = false;
  const b = data.bounds;
  const w = Math.max(1, b.maxX - b.minX);
  const h = Math.max(1, b.maxZ - b.minZ);
  center = { x: (b.minX + b.maxX) / 2, z: (b.minZ + b.maxZ) / 2 };
  scale = Math.min(viewW / (w * 1.12), viewH / (h * 1.12));
  if (!isFinite(scale) || scale <= 0) scale = 0.1;
}

// ---- drawing --------------------------------------------------------------
// With the WebGL icon renderer active, the 2D canvas only carries the BASE
// layer (map, grid, footprints, loading-fallback dots) — static between
// keyframes — while the moving icons live on the GL overlay. baseKey captures
// everything the base layer depends on, so a playback tick where only icons
// moved repaints nothing but the (cheap) GL pass instead of the whole
// viewport. Any 2D-dynamic content (dots mode, no GL, fallback dots) simply
// forces a repaint, preserving the original behaviour.
let lastBaseKey = '';
let colorGen = 0; // bumped when team colours change (baseKey ingredient)

function draw() {
  const fr = data && dispIdx >= 0 ? data.frames[dispIdx] : null;
  const u = fr ? fr.u : null;
  if (clip && clip.focus.follow && u) followClipUnit(u, clip.focus.follow);

  // Damage flashes tint the icons themselves (GL: per-instance tint; 2D: a
  // red glyph blended over). Prune expired ones first, and keep redraws
  // coming while any are pending/fading — staggered starts fire and fades
  // animate even if playback pauses mid-interval. Free when the map is empty.
  if (damageFlash.size > 0) {
    pruneFlashes(performance.now());
    if (damageFlash.size > 0) scheduleDraw();
  }

  // GL icon pass first: it reports which units still need the 2D dot fallback
  // (bitmaps not in the atlas yet), which the base layer below must paint.
  const glActive = !!(glr && showIcons && u);
  let glFallback = null;
  if (glActive) glFallback = glBuildInstances(u);
  if (glr) glRender(glActive);

  // Build lines + construction bars: every tick, before the base layer's
  // repaint-skip below (they animate even when the base layer doesn't).
  drawOverlay(u);

  const dynamic2D = !glActive || glFallback !== null;
  if (!dynamic2D) {
    const b = data.bounds;
    const key = loadGen + ',' + dispIdx + ',' + scale + ',' + center.x + ',' + center.z + ',' +
      viewW + ',' + viewH + ',' + DPR + ',' + showTexture + ',' + showGrid + ',' + showFootprints + ',' +
      (mapTex && mapTex.complete ? mapTexGen : 0) + ',' + mapW + ',' + mapH + ',' + colorGen + ',' +
      b.minX + ',' + b.maxX;
    if (key === lastBaseKey) { updateTooltip(); return; }
    lastBaseKey = key;
  } else {
    lastBaseKey = '';
  }

  // Draw in CSS px; the DPR scale keeps the backing store at full device res.
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, viewW, viewH);
  if (!data) return;

  drawMapFrame();
  if (!fr) return;

  // Footprints sit under the unit markers.
  if (showFootprints) drawFootprints(u);

  if (showIcons) {
    if (!glActive) drawIcons2D(u);
    else if (glFallback) drawGLFallbackDots(u, glFallback);
  } else {
    drawDots(u);
  }

  updateTooltip();
}

// Fast path: one filled dot per unit, batched by team colour. Used only when the
// icon layer is toggled off.
function drawDots(u) {
  const rad = Math.max(1.6, Math.min(5, scale * 8));
  if (ghostBuildings.size > 0) {
    ctx.globalAlpha = GHOST_ALPHA;
    for (const g of ghostBuildings.values()) {
      const sx = viewW / 2 + (g.x - center.x) * scale;
      const sy = viewH / 2 + (g.z - center.z) * scale;
      if (sx < -8 || sy < -8 || sx > viewW + 8 || sy > viewH + 8) continue;
      ctx.fillStyle = deadHp(g.hp, g.maxHp) ? DEAD_COLOR : (teamColor[g.team] || '#9aa6b2');
      ctx.beginPath();
      ctx.arc(sx, sy, rad, 0, 7);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  const byColor = {};
  for (let i = 0; i < u.length; i += STRIDE) {
    const c = deadHp(u[i + F.HP], u[i + F.MAXHP])
      ? DEAD_COLOR : (teamColor[u[i + F.TEAM]] || '#9aa6b2');
    (byColor[c] ||= []).push(i);
  }
  for (const color in byColor) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (const i of byColor[color]) {
      const p = interpPos(u, i);
      const sx = viewW / 2 + (p[0] - center.x) * scale;
      const sy = viewH / 2 + (p[1] - center.z) * scale;
      if (sx < -8 || sy < -8 || sx > viewW + 8 || sy > viewH + 8) continue;
      ctx.moveTo(sx + rad, sy);
      ctx.arc(sx, sy, rad, 0, 7);
    }
    ctx.fill();
  }
}

// Primary render: every unit as its BAR icon, tinted to the team colour and
// drawn at a constant screen size (see iconScale). When growIcons is on, a
// building's icon additionally grows to 90% of its footprint once zoomed in far
// enough that that exceeds the constant size — so it fills the footprint instead
// of looking tiny inside it (mobile units, having no footprint, stay constant).
// A unit with no icon (or whose bitmap hasn't loaded yet) shows a coloured dot so
// it is never invisible.
//
// Two implementations: the WebGL instanced renderer (see "WebGL icon renderer"
// below — one GPU atlas texture, one draw call per frame) whenever WebGL2 is
// available, else the original per-unit ctx.drawImage loop. Both share the
// per-draw def memo: an icon's glyph and pixel size are constant per def within
// one draw, so resolving them once per def (instead of once per unit, with a
// per-unit "path|color|px" string key) removes most of the lookup cost.
// Ghost buildings for the 2D path: the normal team-tinted glyph at
// GHOST_ALPHA, drawn before the live units so they sit underneath.
function drawGhosts2D() {
  if (ghostBuildings.size === 0) return;
  ctx.globalAlpha = GHOST_ALPHA;
  for (const g of ghostBuildings.values()) {
    const info = defIcon.get(g.def);
    if (!info) continue;
    const px = Math.round(iconPxFor(g.def));
    const r = px / 2;
    const sx = viewW / 2 + (g.x - center.x) * scale;
    const sy = viewH / 2 + (g.z - center.z) * scale;
    if (sx < -px || sy < -px || sx > viewW + px || sy > viewH + px) continue;
    const color = deadHp(g.hp, g.maxHp) ? DEAD_COLOR : (teamColor[g.team] || '#9aa6b2');
    const glyph = renderIcon(info.p, color, px);
    if (!glyph) continue;
    const dx = Math.round((sx - r) * DPR) / DPR;
    const dy = Math.round((sy - r) * DPR) / DPR;
    ctx.drawImage(glyph, dx, dy, px, px);
  }
  ctx.globalAlpha = 1;
}

function drawIcons2D(u) {
  drawGhosts2D();
  const pxMemo = new Map();     // def -> rounded CSS px this draw
  const glyphMemo = new Map();  // def*4096+team -> canvas or null
  // Damage flash: a flash-coloured copy of the glyph (renderIcon caches it
  // like any team glyph) blended over the icon at the flash intensity. Team
  // ids are u8, so pseudo-teams 4095/4094/4093 are free memo slots for the
  // red/white/dark variants (indexed by the team's FLASH_TARGETS entry).
  const fNow = damageFlash.size > 0 ? performance.now() : 0;
  for (let i = 0; i < u.length; i += STRIDE) {
    const def = u[i + F.DEF], team = u[i + F.TEAM];
    let px = pxMemo.get(def);
    if (px === undefined) { px = Math.round(iconPxFor(def)); pxMemo.set(def, px); }
    const r = px / 2;
    const p = interpPos(u, i);
    const sx = viewW / 2 + (p[0] - center.x) * scale;
    const sy = viewH / 2 + (p[1] - center.z) * scale;
    if (sx < -px || sy < -px || sx > viewW + px || sy > viewH + px) continue;
    const dead = deadHp(u[i + F.HP], u[i + F.MAXHP]);
    const color = dead ? DEAD_COLOR : (teamColor[team] || '#9aa6b2');
    const gk = def * 4096 + (dead ? DEAD_SLOT : team);
    let glyph = glyphMemo.get(gk);
    if (glyph === undefined) {
      const info = defIcon.get(def);
      glyph = info ? renderIcon(info.p, color, px) : null;
      glyphMemo.set(gk, glyph);
    }
    if (glyph) {
      // Draw the pre-rendered glyph at its CSS size; snapping the top-left to a
      // device-pixel grid keeps the small icon crisp.
      const dx = Math.round((sx - r) * DPR) / DPR;
      const dy = Math.round((sy - r) * DPR) / DPR;
      ctx.drawImage(glyph, dx, dy, px, px);
      if (fNow && !dead) {
        const k = flashK(u[i + F.ID], fNow);
        if (k > 0) {
          const target = flashTargetOf.get(team) || 0;
          const fk = def * 4096 + (4095 - target);
          let fg = glyphMemo.get(fk);
          if (fg === undefined) {
            const info = defIcon.get(def);
            fg = info ? renderIcon(info.p, FLASH_TARGETS[target].css, px) : null;
            glyphMemo.set(fk, fg);
          }
          if (fg) {
            ctx.globalAlpha = FLASH_STRENGTH * k;
            ctx.drawImage(fg, dx, dy, px, px);
            ctx.globalAlpha = 1;
          }
        }
      }
    } else {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(sx, sy, Math.max(1.5, r * 0.5), 0, 7);
      ctx.fill();
    }
  }
}

// ---- build-lines + unit-bar overlay ----------------------------------------
// Yellow lines from each construction unit (cons, commander, nano turret,
// factory, ...) to the unit it is currently building or assisting (the frame
// array's TARGET column), plus two small bars per unit: build progress UNDER
// every unit whose BUILD column is below finished, and health OVER every
// finished unit that has taken damage. Both endpoints interpolate with the
// units, so this redraws on every animation tick — on #ovcv, above the icon
// layers. The build line and the build bar share the same yellow, so a
// construction site and the builders feeding it read as one thing; green is
// reserved for health, which is what the eye is looking for in a fight.
// Build bars are empty for codec v4 replays (their columns decode to
// finished/none); health bars work on every capture, since hp/maxHp have been
// core columns since v1.
const BAR_BACK = 'rgba(8, 12, 16, 0.7)';
const BUILD_BAR_COLOR = '#ffd600';   // the build line's yellow
const HEALTH_BAR_COLOR = '#5ad35a';
// Health bars are drawn only at this zoom (screen px per elmo) or closer. Below
// it a unit is a handful of pixels wide, the minimum-width bars of neighbouring
// units overlap into a band, and the whole-map view people use to read the
// front line turns into noise — where the same view at 0.25 and in is the one
// you are watching a fight in.
const HEALTH_BAR_MIN_SCALE = 0.25;
// Health bars can be switched off from the sidebar, like the chat bubbles and
// for the same reason: in a big fight they are a bar over nearly every unit on
// screen, which is sometimes exactly what you are trying to look at. The build
// bars are not part of this — there are only ever a handful of them, and a
// construction site with no bar is indistinguishable from a finished building.
let showHealthBars = true;
// A unit is worth a health bar once it is missing DAMAGE_MIN_FRAC of its
// health. A bar a pixel short of full is noise, and in a real fight it is most
// of the map: hp is quantized to whole points, so a unit grazed by one stray
// shot, or a tick away from fully repaired, reads as damaged exactly like one
// about to die.
const DAMAGE_MIN_FRAC = 0.98;
// Bar geometry. The WIDTH follows the icon but never goes under BAR_MIN_W, and
// that floor is also what identifies a unit too small to carry a full-height
// bar: the raiders (corak, armpw — icon size 0.735, so ~9px against the 10px
// floor) end up with a bar wider than the thing it belongs to, where a
// commander at 22px does not.
const BAR_MIN_W = 10;
const BAR_H = 3;
const BAR_H_SMALL = 2;
// The one health test, shared by the pre-scan and the bar pass — they must
// agree, or the scan enables a pass that draws nothing. maxHp > 0 keeps a bar
// off a unit nothing is known about: an unidentified radar contact records
// 0/0, and since the frame columns are zigzag-decoded deltas, a truncated or
// corrupt stream can decode a negative pair where hp < maxHp is perfectly true
// and means nothing. hp > 0 keeps one off a corpse (see DEAD_COLOR): its bar
// would be an empty dark smudge over an icon already greyed to say the same
// thing.
//
// An UNFINISHED unit's health rises with its construction (the engine adds
// health as it builds), so the bar is drawn only when it has LESS than its
// build progress accounts for — it was hit while being built. Measured over
// 82k samples of a re-simulated 8v8, hp / (build * maxHp) sits within 2.5%
// of 1 for 99% of undamaged builds; UNFINISHED_SLACK leaves room for that and
// for the 1/255 build quantization, and the 2% floor still applies.
const UNFINISHED_SLACK = 0.9;
function damagedEnough(hp, maxHp, build) {
  if (!(maxHp > 0 && hp > 0)) return false;
  if (build < BUILD_DONE) {
    const expected = maxHp * (build / BUILD_DONE);
    return hp < expected * UNFINISHED_SLACK && expected - hp >= maxHp * (1 - DAMAGE_MIN_FRAC);
  }
  return hp <= maxHp * DAMAGE_MIN_FRAC; // <=: missing EXACTLY 2% counts
}

// drawReclaimLines draws the reclaims finishing within RECLAIM_LINE_SEC of
// simFrame, builder to target, where both are in the frame.
function drawReclaimLines(u, simFrame) {
  // First reclaim not yet over: binary search on f >= simFrame.
  let lo = 0, hi = reclaims.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (reclaims[mid].f < simFrame) lo = mid + 1; else hi = mid;
  }
  const until = simFrame + RECLAIM_LINE_SEC * 30;
  if (lo >= reclaims.length || reclaims[lo].f > until) return;
  const off = new Map();
  for (let i = 0; i < u.length; i += STRIDE) off.set(u[i + F.ID], i);
  octx.strokeStyle = RECLAIM_LINE_COLOR;
  octx.lineWidth = 1.4;
  octx.beginPath();
  for (let k = lo; k < reclaims.length && reclaims[k].f <= until; k++) {
    const i = off.get(reclaims[k].builder);
    const j = off.get(reclaims[k].target);
    if (i === undefined || j === undefined) continue;
    let p = interpPos(u, i); // shared scratch: copy before the second call
    const ax = viewW / 2 + (p[0] - center.x) * scale;
    const ay = viewH / 2 + (p[1] - center.z) * scale;
    p = interpPos(u, j);
    const bx = viewW / 2 + (p[0] - center.x) * scale;
    const by = viewH / 2 + (p[1] - center.z) * scale;
    if ((ax < 0 && bx < 0) || (ay < 0 && by < 0) ||
      (ax > viewW && bx > viewW) || (ay > viewH && by > viewH)) continue;
    octx.moveTo(ax, ay);
    octx.lineTo(bx, by);
  }
  octx.stroke();
}

// ---- the watched player: their selection and orders ----------------------
// Clicking a player's name in the table WATCHES them (one player at a time):
// their row is tinted, everything they do NOT have selected is faded, and
// the orders they gave in the last 10 seconds are drawn in the engine's own
// command colours. Captures record neither, so the first watch downloads the
// game's demo and reads both out of it (src/summary/orders.ts, through the
// summary bundle, which is where the demo reader lives). Orders end early
// where the frame shows they are over; the rules are in orders.ts ordersAt.
let watchedPlayer = null; // a player id, or null
let showOrders = true;    // the Layers popover's "Player orders" switch
// orders: the demo's selections and orders by player once read, for the
// replay `gameId`; state is 'loading', 'ready' or 'failed'.
let orders = null;        // {gameId, state, byPlayer, lib}
const SELECT_COLOR = '#5dff6e';  // outline round each selected unit
const SELECT_OUTLINE_PX = 2;     // its thickness outside the icon's edge

function setWatched(id) {
  watchedPlayer = id;
  if (id !== null) loadOrders();
  renderPlayers();
  scheduleDraw();
}

async function loadOrders() {
  if (!data || !data.gameId || (orders && orders.gameId === data.gameId)) return;
  const gameId = data.gameId;
  orders = { gameId, state: 'loading', byPlayer: null, lib: null };
  try {
    const url = window.__SUMMARY_JS__;
    if (typeof url !== 'string' || !url.startsWith('/')) throw new Error('no summary bundle');
    summaryModule = summaryModule || import(url);
    const lib = await summaryModule;
    const byPlayer = await lib.loadPlayerOrders(MAP_API, gameId);
    if (!orders || orders.gameId !== gameId) return; // another replay since
    Object.assign(orders, { state: 'ready', byPlayer, lib });
  } catch (err) {
    console.warn('player orders unavailable:', err);
    if (orders && orders.gameId === gameId) orders.state = 'failed';
  }
  renderPlayers();
  scheduleDraw();
}

// watchView asks orders.ts what to draw at this moment, answering its
// questions about the map from the frame `u`. Null when nothing is watched,
// the layer is off or the demo is not read yet.
function watchView(u, simFrame) {
  if (watchedPlayer === null || !showOrders || !u || !orders || orders.state !== 'ready') return null;
  const at = new Map();
  for (let i = 0; i < u.length; i += STRIDE) at.set(u[i + F.ID], i);
  let byDef = null;
  const world = {
    def: (id) => {
      const i = at.get(id);
      return i === undefined ? -1 : u[i + F.DEF];
    },
    pos: (id) => {
      const i = at.get(id);
      if (i === undefined) return null;
      const p = interpPos(u, i);
      return [p[0], p[1]];
    },
    builtAt: (def, x, z, reach) => {
      if (!byDef) {
        byDef = new Map();
        for (let i = 0; i < u.length; i += STRIDE) {
          const d = u[i + F.DEF];
          if (!byDef.has(d)) byDef.set(d, []);
          byDef.get(d).push(i);
        }
      }
      for (const i of byDef.get(def) || []) {
        if (Math.hypot(u[i + F.X] - x, u[i + F.Z] - z) <= reach) return true;
      }
      return false;
    },
  };
  const view = orders.lib.ordersAt(orders.byPlayer.get(watchedPlayer), simFrame, world);
  view.world = world;
  return view;
}

// drawSelection marks what the watched player has selected without touching
// anything else on the map: a green outline traced round each selected unit's
// icon (selectOutline), or a ring where the icon is not loaded yet.
function drawSelection(view) {
  if (!view.selected.length) return;
  octx.save();
  octx.strokeStyle = SELECT_COLOR;
  octx.lineWidth = 1.5;
  octx.beginPath();
  for (const id of view.selected) {
    const p = view.world.pos(id);
    if (!p) continue;
    const [x, y] = w2s(p[0], p[1]);
    const def = view.world.def(id);
    const px = Math.round(iconPxFor(def));
    const r = px / 2 + SELECT_OUTLINE_PX;
    if (x < -r || y < -r || x > viewW + r || y > viewH + r) continue;
    const info = defIcon.get(def);
    const sprite = info ? selectOutline(info.p, px) : null;
    if (sprite) {
      octx.drawImage(sprite, x - r, y - r, 2 * r, 2 * r);
    } else {
      octx.moveTo(x + px / 2 + 2, y);
      octx.arc(x, y, px / 2 + 2, 0, Math.PI * 2);
    }
  }
  octx.stroke();
  octx.restore();
}

// selectOutline: an icon's own silhouette grown by SELECT_OUTLINE_PX with the
// icon cut out of the middle, so what is left hugs the icon's shape. Built at
// the size it draws (per icon and px, device pixels) and kept: a watch shows the
// same few kinds of unit at one zoom for a while.
const selectOutlines = new Map();
function selectOutline(path, px) {
  const key = path + '|' + px;
  let c = selectOutlines.get(key);
  if (c !== undefined) return c;
  const img = getImage(path);
  if (!img || !img.complete || !img.naturalWidth) return null; // not ready: ring this draw
  const t = SELECT_OUTLINE_PX * DPR, s = px * DPR;
  const n = Math.ceil(s + 2 * t);
  c = document.createElement('canvas');
  c.width = c.height = n;
  const g = c.getContext('2d');
  for (let k = 0; k < 16; k++) {
    const a = (k / 16) * Math.PI * 2;
    g.drawImage(img, t + Math.cos(a) * t, t + Math.sin(a) * t, s, s);
  }
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = SELECT_COLOR;
  g.fillRect(0, 0, n, n);
  g.globalCompositeOperation = 'destination-out';
  g.drawImage(img, t, t, s, s);
  if (selectOutlines.size > 500) selectOutlines.clear();
  selectOutlines.set(key, c);
  return c;
}

// drawOrders draws each unit's standing orders as the engine draws a
// command queue: a line from the unit through every order in turn, a dot at
// each point, a ring for an area, the outline of a building for a build order
// and a ring round a unit that is the target. An order shared by many units
// gets its marker once.
function drawOrders(view, simFrame) {
  const lib = orders.lib;
  const marked = new Set();
  octx.save();
  octx.lineWidth = 1.4;
  octx.lineJoin = 'round';
  for (const uo of view.units) {
    let [px, py] = w2s(uo.x, uo.z);
    for (const o of uo.orders) {
      const a = lib.orderAlpha(o.f, simFrame);
      if (a <= 0) continue;
      let tx, tz;
      if (o.target !== undefined) {
        const p = view.world.pos(o.target);
        if (!p) continue; // a feature: nowhere to point at
        [tx, tz] = p;
      } else { tx = o.x; tz = o.z; }
      const [qx, qy] = w2s(tx, tz);
      octx.globalAlpha = a * 0.85;
      octx.strokeStyle = octx.fillStyle = lib.ORDER_COLORS[o.kind] || '#ffffff';
      octx.beginPath();
      octx.moveTo(px, py);
      octx.lineTo(qx, qy);
      octx.stroke();
      if (!marked.has(o)) {
        marked.add(o);
        octx.globalAlpha = a;
        drawOrderMarker(o, qx, qy);
      }
      px = qx; py = qy;
    }
  }
  octx.restore();
}

function drawOrderMarker(o, x, y) {
  if (o.kind === 'build') {
    const fp = data.footprints && data.footprints[data.unitDefs[o.def]];
    let w = fp ? fp.w : 32, h = fp ? fp.h : 32;
    if (o.facing === 1 || o.facing === 3) [w, h] = [h, w];
    octx.setLineDash([4, 3]);
    octx.strokeRect(x - w * scale / 2, y - h * scale / 2, w * scale, h * scale);
    octx.setLineDash([]);
    return;
  }
  if (o.r) {
    octx.beginPath();
    octx.arc(x, y, o.r * scale, 0, Math.PI * 2);
    octx.stroke();
    return;
  }
  octx.beginPath();
  if (o.target !== undefined) {
    octx.arc(x, y, 9, 0, Math.PI * 2);
    octx.stroke();
  } else {
    octx.arc(x, y, 3, 0, Math.PI * 2);
    octx.fill();
  }
}

function drawOverlay(u) {
  if (!octx) return;
  octx.setTransform(DPR, 0, 0, DPR, 0, 0);
  octx.clearRect(0, 0, viewW, viewH);
  // Map drawings live here too: they are world-space and time-dependent (marks
  // fade out and get erased), so they repaint with the build lines rather than
  // with the cached base layer. They exist independently of the frame data, so
  // they draw even while a chunk is still streaming in.
  // Fractional: renderFrac is the sub-sample position the units are already
  // interpolated to. Passing the integer sample frame made every fade step
  // once per SECOND of game time (the sampling rate) instead of per rendered
  // frame, which at 1x is a visible stutter rather than a fade.
  const simFrame = frameNumAt(idx) + renderFrac * ((data && data.sampleEvery) || 30);
  const watch = watchView(u, simFrame);
  if (watch) drawSelection(watch);
  if (marks.length) drawMarks(simFrame);
  if (clip && clip.focus.path) drawClipPath(clip.focus.path, simFrame);
  if (!u) { drawEffects(octx, simFrame, null); return; }
  drawShields(octx, simFrame, u); // fx-shields.js: under every other overlay mark

  // Cheap scan first: most frames have far fewer builders/under-construction
  // units than units, and many replays (v4) have none at all. Damage is the
  // common case rather than the rare one, so the scan's job there is only to
  // skip the bar loop entirely on the frames — and the zoom levels, and with
  // the bars switched off — that have nothing to draw.
  //
  // EITHER bar flag is enough to stop scanning, because the two share one
  // pass that re-tests every unit anyway — the flags only decide whether to
  // enter it. Requiring both would mean never breaking out below
  // HEALTH_BAR_MIN_SCALE, where anyHealth can never become true: exactly the
  // zoomed-out view with the most units to walk.
  const wantHealth = showHealthBars && scale >= HEALTH_BAR_MIN_SCALE;
  let anyLine = false, anyBar = false, anyHealth = false;
  for (let i = 0; i < u.length; i += STRIDE) {
    if (u[i + F.TARGET] !== 0) anyLine = true;
    if (u[i + F.BUILD] < BUILD_DONE) anyBar = true;
    else if (wantHealth && damagedEnough(u[i + F.HP], u[i + F.MAXHP], u[i + F.BUILD])) anyHealth = true;
    if (anyLine && (anyBar || anyHealth)) break;
  }

  if (showBuildLines && anyLine) {
    // id -> base offset in u, to look the target's position up.
    const off = new Map();
    for (let i = 0; i < u.length; i += STRIDE) off.set(u[i + F.ID], i);
    octx.strokeStyle = 'rgba(255, 214, 0, 0.8)';
    octx.lineWidth = 1.2;
    octx.beginPath();
    for (let i = 0; i < u.length; i += STRIDE) {
      const tid = u[i + F.TARGET];
      if (tid === 0) continue;
      const j = off.get(tid);
      if (j === undefined) continue; // target not in this frame (died/unseen)
      let p = interpPos(u, i); // shared scratch: copy before the second call
      const ax = viewW / 2 + (p[0] - center.x) * scale;
      const ay = viewH / 2 + (p[1] - center.z) * scale;
      p = interpPos(u, j);
      const bx = viewW / 2 + (p[0] - center.x) * scale;
      const by = viewH / 2 + (p[1] - center.z) * scale;
      if ((ax < 0 && bx < 0) || (ay < 0 && by < 0) ||
        (ax > viewW && bx > viewW) || (ay > viewH && by > viewH)) continue;
      octx.moveTo(ax, ay);
      octx.lineTo(bx, by);
    }
    octx.stroke();
  }

  if (showBuildLines && reclaims.length) drawReclaimLines(u, simFrame);
  drawEffects(octx, simFrame, u); // over the ground and its lines, under the bars
  if (watch) drawOrders(watch, simFrame);

  if (anyBar || anyHealth) {
    for (let i = 0; i < u.length; i += STRIDE) {
      const unfinished = u[i + F.BUILD] < BUILD_DONE;
      const hp = u[i + F.HP], maxHp = u[i + F.MAXHP];
      // An unfinished unit's missing hp is mostly its construction — it fills
      // up as the thing gets built — so it gets a health bar only when it has
      // less than that (damagedEnough): green over the icon, yellow build bar
      // under it, and the green falling short of the yellow is the damage.
      const damaged = wantHealth && damagedEnough(hp, maxHp, u[i + F.BUILD]);
      if (!unfinished && !damaged) continue;
      const p = interpPos(u, i);
      const sx = viewW / 2 + (p[0] - center.x) * scale;
      const sy = viewH / 2 + (p[1] - center.z) * scale;
      const px = iconPxFor(u[i + F.DEF]); // bars track the icon's screen size
      const w = Math.max(BAR_MIN_W, px * 0.9);
      const x = sx - w / 2;
      if (x + w < 0 || x > viewW) continue;
      if (unfinished) {
        const h = BAR_H;
        const y = sy + px / 2 + 2;      // under the icon
        if (y + h >= 0 && y <= viewH) {
          octx.fillStyle = BAR_BACK;
          octx.fillRect(x, y, w, h);
          octx.fillStyle = BUILD_BAR_COLOR;
          octx.fillRect(x, y, w * Math.min(1, interpBuild(u, i) / BUILD_DONE), h);
        }
      }
      if (damaged) {
        // Over the icon, and NOT interpolated the way the build bar is: build
        // progress really does creep between samples, where damage arrives in
        // hits, so lerping a health bar would invent a drain that never
        // happened — and would have to guard on the def matching to survive
        // the engine recycling unit ids.
        //
        // A pixel thinner on a unit the bar is already wider than (see
        // BAR_MIN_W): 3px of green over a 9px raider reads as a bar with a
        // unit under it. Measured off the px actually drawn, so a building
        // that grows into its footprint when zoomed in keeps the full height.
        const h = px * 0.9 < BAR_MIN_W ? BAR_H_SMALL : BAR_H;
        const y = sy - px / 2 - 2 - h;
        if (y + h >= 0 && y <= viewH) {
          octx.fillStyle = BAR_BACK;
          octx.fillRect(x, y, w, h);
          octx.fillStyle = HEALTH_BAR_COLOR;
          octx.fillRect(x, y, w * Math.max(0, Math.min(1, hp / maxHp)), h);
        }
      }
    }
  }

  if (clip && clip.focus.follow) drawClipRing(u, clip.focus.follow);
  if (selfds.length) drawSelfDestructs(u, simFrame);

  // Speech last: nothing should paint over a message.
  drawChatBubbles(simFrame, u);
}

// drawSelfDestructs puts a pulsing bomb, and the seconds left when they are
// known, over every unit counting down to self-destruct at simFrame.
function drawSelfDestructs(u, simFrame) {
  let off = null;
  for (const s of selfds) {
    if (s.f > simFrame) break; // sorted by start
    if (simFrame >= s.end) continue;
    if (off === null) {
      off = new Map();
      for (let i = 0; i < u.length; i += STRIDE) off.set(u[i + F.ID], i);
    }
    const i = off.get(s.unit);
    if (i === undefined) continue;
    const p = interpPos(u, i);
    const sx = viewW / 2 + (p[0] - center.x) * scale;
    const sy = viewH / 2 + (p[1] - center.z) * scale;
    if (sx < -40 || sx > viewW + 40 || sy < -40 || sy > viewH + 40) continue;
    const left = (s.end - simFrame) / 30;
    // Faster as it runs out, like a fuse.
    const rate = s.exact ? Math.max(2, 8 - left) : 3;
    const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 1000 * rate * Math.PI);
    const y = sy - iconPxFor(u[i + F.DEF]) / 2 - 12;
    octx.save();
    octx.globalAlpha = 0.65 + 0.35 * pulse;
    octx.font = `${Math.round(14 + 4 * pulse)}px sans-serif`;
    octx.textAlign = 'center';
    octx.textBaseline = 'middle';
    const label = s.exact ? left.toFixed(1) : '';
    octx.fillText('💣', sx - (label ? 14 : 0), y);
    if (label) {
      octx.font = 'bold 13px sans-serif';
      octx.lineWidth = 3;
      octx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
      octx.strokeText(label, sx + 10, y);
      octx.fillStyle = '#ff5a3c';
      octx.fillText(label, sx + 10, y);
    }
    octx.restore();
    scheduleDraw(); // keep it pulsing while paused
  }
}

// ---- the clip's unit ---------------------------------------------------------
// A summary award goes to ONE unit among thousands, so its clip says which:
// the camera follows it (followClipUnit, before anything is drawn), a ring
// marks it, and its route is drawn under everything — bright where it has
// been by now, faint where it is still going. Matched by id AND def, since
// the engine recycles ids.
const FOCUS_COLOR = '#ffe14d';

function clipUnitIndex(u, f) {
  for (let i = 0; i < u.length; i += STRIDE) {
    if (u[i + F.ID] === f.id && (f.def === undefined || u[i + F.DEF] === f.def)) return i;
  }
  return -1;
}

function followClipUnit(u, f) {
  const i = clipUnitIndex(u, f);
  if (i < 0) return; // not born yet, or gone: hold where it was last seen
  const p = interpPos(u, i);
  center = { x: p[0], z: p[1] };
}

function drawClipRing(u, f) {
  const i = clipUnitIndex(u, f);
  if (i < 0) return;
  const p = interpPos(u, i);
  const sx = viewW / 2 + (p[0] - center.x) * scale;
  const sy = viewH / 2 + (p[1] - center.z) * scale;
  const r = Math.max(14, iconPxFor(u[i + F.DEF]) * 0.9);
  // A slow pulse, so the eye finds it among a thousand still icons.
  const pulse = 0.5 + 0.5 * Math.sin(performance.now() / 220);
  octx.lineWidth = 2;
  octx.strokeStyle = FOCUS_COLOR;
  octx.globalAlpha = 0.6 + 0.4 * pulse;
  octx.beginPath();
  octx.arc(sx, sy, r + 3 * pulse, 0, Math.PI * 2);
  octx.stroke();
  octx.globalAlpha = 1;
  scheduleDraw(); // keep the pulse going while paused
}

function drawClipPath(path, simFrame) {
  if (path.length < 2) return;
  const sx = (x) => viewW / 2 + (x - center.x) * scale;
  const sy = (z) => viewH / 2 + (z - center.z) * scale;
  octx.lineJoin = 'round';
  // Where it is still going: faint and dashed.
  octx.setLineDash([4, 5]);
  octx.lineWidth = 1.5;
  octx.strokeStyle = 'rgba(255, 225, 77, 0.35)';
  octx.beginPath();
  path.forEach((pt, k) => (k ? octx.lineTo(sx(pt[1]), sy(pt[2])) : octx.moveTo(sx(pt[1]), sy(pt[2]))));
  octx.stroke();
  octx.setLineDash([]);
  // Where it has been: solid, up to now.
  octx.lineWidth = 2.5;
  octx.strokeStyle = 'rgba(255, 225, 77, 0.9)';
  octx.beginPath();
  octx.moveTo(sx(path[0][1]), sy(path[0][2]));
  for (let k = 1; k < path.length && path[k - 1][0] < simFrame; k++) {
    const a = path[k - 1], b = path[k];
    const t = Math.min(1, (simFrame - a[0]) / Math.max(1, b[0] - a[0]));
    octx.lineTo(sx(a[1] + (b[1] - a[1]) * t), sy(a[2] + (b[2] - a[2]) * t));
  }
  octx.stroke();
}

// Per-def render info, resolved ONCE per replay load. The draw loops touch this
// for every unit on every animation frame, and the original two-step lookup
// (unitDefs[def] -> name -> unitIcons[name]) cost two string-hash probes per
// unit per frame — a top self-time entry in profiles of unit-heavy replays.
let defIcon = new Map(); // def id -> {p: path, s: size} or null
let defFp = new Map();   // def id -> {w, h} footprint in elmos, or null (mobile)
function buildDefTables() {
  defIcon = new Map();
  defFp = new Map();
  const defs = data.unitDefs || {};
  for (const id in defs) {
    const name = defs[id];
    defIcon.set(+id, (data.unitIcons && data.unitIcons[name]) || null);
    defFp.set(+id, (data.footprints && data.footprints[name]) || null);
  }
}

// footprintFor returns {w, h} (build-footprint size in elmos) for a unit def, or
// null. Only buildings have an entry (the wire payload omits mobile units), so a
// null result means "don't draw a footprint".
function footprintFor(def) {
  return defFp.get(def) || null;
}

// iconPxFor: the on-screen size (CSS px) a def's icon draws at right now —
// constant per def within one draw (depends only on def, zoom and growIcons).
function iconPxFor(def) {
  const info = defIcon.get(def);
  let px = Math.max(ICON_MIN_PX, Math.min(ICON_MAX_PX, iconScale * (info ? info.s : 1)));
  if (growIcons) {
    const fp = defFp.get(def); // buildings only; null for mobile units
    if (fp) {
      const cap = 0.9 * Math.min(fp.w, fp.h) * scale; // 90% of the smaller footprint side, in px
      if (cap > px) px = cap;                          // zoomed in: grow to fit the footprint
    }
  }
  return px;
}

// Draw each building's build footprint as a team-coloured rectangle centred on
// the unit's position (which is the footprint centre). Unlike icons, footprints
// are drawn in world space, so they scale with zoom. Batched by team colour.
function drawFootprints(u) {
  const byColor = {};
  for (let i = 0; i < u.length; i += STRIDE) {
    if (!footprintFor(u[i + F.DEF])) continue;
    const c = deadHp(u[i + F.HP], u[i + F.MAXHP])
      ? DEAD_COLOR : (teamColor[u[i + F.TEAM]] || '#9aa6b2');
    (byColor[c] ||= []).push(i);
  }
  ctx.lineWidth = 1;
  ctx.globalAlpha = 0.7;
  for (const color in byColor) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    for (const i of byColor[color]) {
      const fp = footprintFor(u[i + F.DEF]);
      const p = interpPos(u, i);
      const [cx, cy] = w2s(p[0], p[1]);
      const wpx = fp.w * scale, hpx = fp.h * scale;
      if (cx + wpx / 2 < 0 || cy + hpx / 2 < 0 || cx - wpx / 2 > viewW || cy - hpx / 2 > viewH) continue;
      ctx.rect(cx - wpx / 2, cy - hpx / 2, wpx, hpx);
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

// renderCache: "path|color|devPx" -> offscreen canvas of the tinted icon
// downscaled to the exact device-pixel size it will be drawn at. The 128px BAR
// icons downscaled ~10x with the canvas's default (low-quality) bilinear filter
// smear adjacent detail into blobs; instead we halve repeatedly with
// high-quality smoothing (a mipmap-style box filter) down to the target, which
// keeps features like the two feet-dots distinct. Keyed by device px so HiDPI
// gets a full-res glyph; rebuilt only when the icon size (slider) changes.
const renderCache = {};
function renderIcon(path, color, cssPx) {
  const devPx = Math.max(1, Math.round(cssPx * DPR));
  const key = path + '|' + color + '|' + devPx;
  const cached = renderCache[key];
  if (cached !== undefined) return cached;
  const tint = tintedIcon(path, color);
  if (!tint) return null; // bitmap not loaded yet; retry next draw
  let src = tint;
  while (src.width > devPx * 2) {
    const nw = Math.max(devPx, Math.floor(src.width / 2));
    const nh = Math.max(devPx, Math.floor(src.height / 2));
    src = scaleCanvas(src, nw, nh);
  }
  const out = scaleCanvas(src, devPx, devPx);
  renderCache[key] = out;
  return out;
}

function scaleCanvas(src, w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const cx = c.getContext('2d');
  cx.imageSmoothingEnabled = true;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(src, 0, 0, w, h);
  return c;
}

// ---- WebGL icon renderer ----------------------------------------------------
// The icon layer is the playback hot path (every unit, every animation frame),
// and the 2D-canvas version pays a per-unit ctx.drawImage plus a repaint of the
// whole viewport each tick — the dominant cost on unit-heavy replays. This
// renderer does what a game engine does instead: every icon bitmap lives in ONE
// grayscale atlas texture in GPU memory (uploaded when the bitmaps arrive, then
// never again), and each frame only ships a small per-unit instance buffer
// [center, size, uv rect, tint] and issues a single instanced draw call. Team
// tinting happens in the fragment shader (rgb * tint, icon's own alpha) — the
// same multiply + destination-in composite the 2D path bakes into per-team
// glyph canvases, so no per-team pixels exist at all. Icons render on the
// transparent overlay canvas #glcv above the 2D base layer (map / grid /
// footprints), matching the old single-canvas draw order. If WebGL2 is missing
// or the context is lost, everything falls back to the 2D path unchanged.

const glcv = document.getElementById('glcv');
let glr = null; // GL state, or null -> 2D fallback path

const ATLAS_SIZE = 2048; // px; power of two so the mip chain is clean
// Growth ceiling. BAR's icons are 128px, so a 2048 atlas holds ~181 of them
// (144px cells) — plenty for a stock game, far short of a modded one, where the
// scavenger/extra-unit def tables push a replay to 300-650 distinct bitmaps.
// Doubling to 4096 holds ~784 and covers every replay measured, at 4x the VRAM
// (~67 MB plus the capped mip chain), which is why the atlas starts small and
// only grows when a replay actually runs out of slots. 8192 is not offered: a
// quarter-gigabyte texture is a worse answer than a few dots.
const ATLAS_MAX = 4096;
// Largest cell an icon may occupy: oversized bitmaps pack DOWNSCALED. Four of
// BAR's icons are 256px where the other 820 are 128; packed native they turn a
// whole shelf row 256 tall and cost ~150 slots, which buys detail nothing can
// see — an icon draws at ICON_MAX_PX (200) at the very largest, and every other
// icon in the game is already a 128px source at that size. Capping also keeps
// the shelf a uniform grid, so capacity no longer depends on packing order.
const ATLAS_CELL = 128;
const ATLAS_PAD = 16;    // gap between packed icons: keeps mip levels 0-4 from bleeding
const INST_FLOATS = 11;  // per instance: cx cy size u0 v0 u1 v1 r g b alpha

function initGL() {
  if (!glcv || glr) return;
  // ?gl=0 forces the 2D path, ?gl=1 forces WebGL even on a software renderer
  // (by default a software GL like SwiftShader is refused: its frames reach the
  // compositor through a pixel readback, which is slower than the 2D path).
  const pref = new URLSearchParams(location.search).get('gl');
  if (pref === '0') { console.info('WebGL icon renderer disabled by ?gl=0'); return; }
  let gl = null;
  try { gl = glcv.getContext('webgl2', { antialias: false, premultipliedAlpha: true }); } catch (_) { /* fall through */ }
  if (!gl) { console.info('WebGL2 unavailable — icons render via the 2D canvas path'); return; }
  if (pref !== '1') {
    let renderer = '';
    try {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      renderer = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || '');
    } catch (_) { /* renderer string stays unknown */ }
    if (/swiftshader|software|llvmpipe/i.test(renderer)) {
      console.info('software WebGL renderer (' + renderer + ') — using the 2D canvas path (?gl=1 overrides)');
      return;
    }
  }

  const vs = `#version 300 es
layout(location=0) in vec2 corner;   // unit quad, -0.5..0.5
layout(location=1) in vec2 center;   // instance: icon centre, device px
layout(location=2) in float size;    // instance: icon size, device px
layout(location=3) in vec4 uvRect;   // instance: atlas u0 v0 u1 v1
layout(location=4) in vec3 tint;     // instance: team colour
layout(location=5) in float alpha;   // instance: opacity (ghost buildings < 1)
uniform vec2 viewSize;               // canvas size, device px
out vec2 uv;
out vec3 vTint;
out float vAlpha;
void main() {
  vec2 p = center + corner * size;
  gl_Position = vec4(p.x / viewSize.x * 2.0 - 1.0, 1.0 - p.y / viewSize.y * 2.0, 0.0, 1.0);
  uv = mix(uvRect.xy, uvRect.zw, corner + 0.5);
  vTint = tint;
  vAlpha = alpha;
}`;
  const fs = `#version 300 es
precision mediump float;
in vec2 uv;
in vec3 vTint;
in float vAlpha;
uniform sampler2D tex;
out vec4 o;
void main() {
  vec4 t = texture(tex, uv);
  // atlas is premultiplied: rgb already carries alpha, so the instance
  // opacity scales rgb and a together.
  o = vec4(t.rgb * vTint, t.a) * vAlpha;
}`;

  let prog;
  try {
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  } catch (err) {
    console.warn('WebGL icon renderer failed to initialise; using the 2D canvas path:', err);
    return;
  }

  // One static unit quad, instanced per icon; the instance buffer is refilled
  // every frame (interleaved, INST_FLOATS floats per icon).
  const quadBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
  const instBuf = gl.createBuffer();
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
  const stride = INST_FLOATS * 4;
  const attr = (loc, n, off) => {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, n, gl.FLOAT, false, stride, off * 4);
    gl.vertexAttribDivisor(loc, 1);
  };
  attr(1, 2, 0); attr(2, 1, 2); attr(3, 4, 3); attr(4, 3, 7); attr(5, 1, 10);
  gl.bindVertexArray(null);

  const ac = document.createElement('canvas');
  ac.width = ac.height = ATLAS_SIZE;
  const atlas = {
    canvas: ac,
    ctx: ac.getContext('2d'),
    tex: gl.createTexture(),
    size: ATLAS_SIZE,
    // Never grow past what this GPU accepts; WebGL2 only guarantees 2048, in
    // which case the atlas simply cannot grow.
    max: Math.min(ATLAS_MAX, gl.getParameter(gl.MAX_TEXTURE_SIZE)),
    slots: new Map(), // icon path -> {u0,v0,u1,v1}, or null (atlas full at max size)
    x: ATLAS_PAD, y: ATLAS_PAD, rowH: 0,
    dirty: false,
    full: false,
    gen: 0, // bumped by growAtlas; every uv rect handed out before it is stale
  };
  gl.bindTexture(gl.TEXTURE_2D, atlas.tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  // Icons rarely draw below ~8 device px, so mips past level 4 (1/16 size) are
  // never sampled; capping the chain also caps cross-icon bleed to the pad.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 4);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // premultiplied-alpha source-over

  glr = {
    gl, prog, vao, instBuf, atlas,
    uView: gl.getUniformLocation(prog, 'viewSize'),
    inst: new Float32Array(4096 * INST_FLOATS),
    n: 0,
  };
  console.info('WebGL icon renderer active');
}

if (glcv) {
  glcv.addEventListener('webglcontextlost', e => {
    e.preventDefault(); // allow restore
    glr = null;         // 2D fallback takes over on the next draw
    scheduleDraw();
  });
  glcv.addEventListener('webglcontextrestored', () => { initGL(); scheduleDraw(); });
}

// atlasPlace packs one loaded bitmap onto the current shelf, returning its uv
// rect — or null when the atlas has no room left at its present size. Rects are
// normalized by that size, so every one of them is invalidated by a resize (see
// growAtlas).
function atlasPlace(a, img) {
  const k = Math.min(1, ATLAS_CELL / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * k), h = Math.round(img.naturalHeight * k);
  if (a.x + w + ATLAS_PAD > a.size) { a.x = ATLAS_PAD; a.y += a.rowH + ATLAS_PAD; a.rowH = 0; }
  if (a.y + h + ATLAS_PAD > a.size || w + 2 * ATLAS_PAD > a.size) return null;
  a.ctx.drawImage(img, a.x, a.y, w, h);
  const s = { u0: a.x / a.size, v0: a.y / a.size, u1: (a.x + w) / a.size, v1: (a.y + h) / a.size };
  a.x += w + ATLAS_PAD;
  if (h > a.rowH) a.rowH = h;
  a.dirty = true;
  return s;
}

// growAtlas doubles the atlas and re-packs everything already in it, returning
// false once the ceiling (ATLAS_MAX, or this GPU's limit) is reached. Every
// existing uv rect is normalized by the old size, so growing MUST recompute all
// of them — hence the full re-pack rather than a copy of the old canvas.
// Previously-overflowed paths are re-packed too: their slots hold null, and
// clearing the map gives them the room that was missing. Costs one canvas
// resize plus ~200 drawImages, once, on the first replay that needs it.
function growAtlas(a) {
  if (a.size >= a.max) return false;
  a.size *= 2;
  a.canvas.width = a.canvas.height = a.size; // resizing also clears the canvas
  a.x = ATLAS_PAD; a.y = ATLAS_PAD; a.rowH = 0;
  a.full = false;
  const paths = [...a.slots.keys()];
  a.slots.clear();
  for (const p of paths) {
    const img = getImage(p);
    // A path whose bitmap is gone (still loading, or failed and awaiting a
    // retry) is simply left out; it packs itself when it next draws.
    if (img === null || !img.complete || !img.naturalWidth) continue;
    const s = atlasPlace(a, img);
    if (s) a.slots.set(p, s);
  }
  a.dirty = true;
  a.gen++;
  console.info(`icon atlas grown to ${a.size}px (${a.slots.size} icons re-packed)`);
  return true;
}

// atlasSlot returns the atlas uv rect for an icon path: undefined while the
// bitmap is unavailable (still loading, or failed and awaiting a retry — the
// caller falls back to a dot for those frames, exactly like the 2D path), null
// once it is known it can never be packed (the atlas is full at its maximum
// size). Icons pack on a simple shelf layout at up to ATLAS_CELL; the atlas
// canvas re-uploads (with fresh mipmaps) on the draw after new icons land — a
// handful of times right after load, then never again.
//
// Slots are NOT cleared between replays: it is one BAR icon set, so switching
// replays mostly re-uses what is already packed. The ceiling is therefore the
// union of every icon seen this session (784 slots against 828 icons in the
// whole game) — reachable only by browsing many replays with disjoint unit
// sets, and it announces itself in the console if it ever happens.
function atlasSlot(path) {
  const a = glr.atlas;
  const s = a.slots.get(path);
  if (s !== undefined) return s;
  const img = getImage(path);
  if (img === null || !img.complete || !img.naturalWidth) return undefined;
  let rect = atlasPlace(a, img);
  if (!rect && growAtlas(a)) rect = atlasPlace(a, img);
  if (!rect && !a.full) {
    a.full = true;
    console.warn(`icon atlas full at ${a.size}px; overflow icons draw as dots`);
  }
  a.slots.set(path, rect || null);
  return rect || null;
}

function uploadAtlas() {
  const gl = glr.gl, a = glr.atlas;
  gl.bindTexture(gl.TEXTURE_2D, a.tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, a.canvas);
  gl.generateMipmap(gl.TEXTURE_2D);
  a.dirty = false;
}

// glBuildInstances fills the instance buffer for one frame. Returns the units
// that still need the 2D dot fallback (bitmap not in the atlas yet) as a flat
// [unitBase, sx, sy, px] list, or null when every unit had an atlas glyph.
//
// Packing happens lazily inside the build, so the atlas can GROW halfway
// through one — which renormalizes every uv rect and invalidates the ones
// already written into the buffer (and memoized) above the growth point. The
// generation counter catches that and rebuilds the frame from scratch; growth
// is a once-per-session event, so the repeat costs nothing in practice.
function glBuildInstances(u) {
  const gen = glr.atlas.gen;
  const fb = buildInstances(u);
  return glr.atlas.gen === gen ? fb : buildInstances(u);
}

function buildInstances(u) {
  const memo = new Map(); // def -> {px, rect}; both constant per def per draw
  let inst = glr.inst;
  const needed = (u.length / STRIDE + ghostBuildings.size) * INST_FLOATS;
  if (inst.length < needed) inst = glr.inst = new Float32Array(needed * 2);
  // Damage flash rides the per-instance tint (free — the floats are written
  // every frame anyway): a flashing unit's tint blends toward FLASH_TINT.
  const fNow = damageFlash.size > 0 ? performance.now() : 0;
  let n = 0;
  let fb = null;
  // Ghost buildings first, so live icons draw over them. No dot fallback for
  // a ghost whose bitmap isn't in the atlas yet — it appears a beat later.
  for (const g of ghostBuildings.values()) {
    const info = defIcon.get(g.def);
    const rect = info ? atlasSlot(info.p) : null;
    if (!rect) continue;
    const px = iconPxFor(g.def);
    const sx = viewW / 2 + (g.x - center.x) * scale;
    const sy = viewH / 2 + (g.z - center.z) * scale;
    if (sx < -px || sy < -px || sx > viewW + px || sy > viewH + px) continue;
    const tint = deadHp(g.hp, g.maxHp) ? DEAD_TINT : (teamTint.get(g.team) || GRAY_TINT);
    const o = n * INST_FLOATS;
    inst[o] = sx * DPR; inst[o + 1] = sy * DPR; inst[o + 2] = px * DPR;
    inst[o + 3] = rect.u0; inst[o + 4] = rect.v0; inst[o + 5] = rect.u1; inst[o + 6] = rect.v1;
    inst[o + 7] = tint[0]; inst[o + 8] = tint[1]; inst[o + 9] = tint[2];
    inst[o + 10] = GHOST_ALPHA;
    n++;
  }
  for (let i = 0; i < u.length; i += STRIDE) {
    const def = u[i + F.DEF];
    let m = memo.get(def);
    if (m === undefined) {
      const info = defIcon.get(def);
      m = { px: iconPxFor(def), rect: info ? atlasSlot(info.p) : null };
      memo.set(def, m);
    }
    const px = m.px;
    const p = interpPos(u, i);
    const sx = viewW / 2 + (p[0] - center.x) * scale;
    const sy = viewH / 2 + (p[1] - center.z) * scale;
    if (sx < -px || sy < -px || sx > viewW + px || sy > viewH + px) continue;
    const rect = m.rect;
    if (!rect) { (fb ||= []).push(i, sx, sy, px); continue; }
    const dead = deadHp(u[i + F.HP], u[i + F.MAXHP]);
    const tint = dead ? DEAD_TINT : (teamTint.get(u[i + F.TEAM]) || GRAY_TINT);
    let tr = tint[0], tg = tint[1], tb = tint[2];
    if (fNow && !dead) {
      const k = flashK(u[i + F.ID], fNow) * FLASH_STRENGTH;
      if (k > 0) {
        const ft = FLASH_TARGETS[flashTargetOf.get(u[i + F.TEAM]) || 0].tint;
        tr += (ft[0] - tr) * k;
        tg += (ft[1] - tg) * k;
        tb += (ft[2] - tb) * k;
      }
    }
    const o = n * INST_FLOATS;
    inst[o] = sx * DPR; inst[o + 1] = sy * DPR; inst[o + 2] = px * DPR;
    inst[o + 3] = rect.u0; inst[o + 4] = rect.v0; inst[o + 5] = rect.u1; inst[o + 6] = rect.v1;
    inst[o + 7] = tr; inst[o + 8] = tg; inst[o + 9] = tb;
    inst[o + 10] = 1;
    n++;
  }
  glr.n = n;
  return fb;
}

// glRender draws the built instances — or just clears the overlay when the GL
// icon pass is off this frame (dots mode, icons hidden, no data yet).
function glRender(active) {
  const gl = glr.gl;
  gl.viewport(0, 0, glcv.width, glcv.height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  if (!active || !glr.n) return;
  if (glr.atlas.dirty) uploadAtlas();
  gl.useProgram(glr.prog);
  gl.uniform2f(glr.uView, glcv.width, glcv.height);
  gl.bindTexture(gl.TEXTURE_2D, glr.atlas.tex);
  gl.bindVertexArray(glr.vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, glr.instBuf);
  gl.bufferData(gl.ARRAY_BUFFER, glr.inst.subarray(0, glr.n * INST_FLOATS), gl.DYNAMIC_DRAW);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glr.n);
  gl.bindVertexArray(null);
}

// The 2D dot pass for units the GL renderer couldn't draw yet (their icon
// bitmap is still loading). Transient: a second later they're in the atlas.
function drawGLFallbackDots(u, fb) {
  for (let k = 0; k < fb.length; k += 4) {
    const i = fb[k], sx = fb[k + 1], sy = fb[k + 2], r = fb[k + 3] / 2;
    ctx.fillStyle = deadHp(u[i + F.HP], u[i + F.MAXHP])
      ? DEAD_COLOR : (teamColor[u[i + F.TEAM]] || '#9aa6b2');
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(1.5, r * 0.5), 0, 7);
    ctx.fill();
  }
}

// The rendered field: the full map extent when its size is known (so the terrain
// texture and grid cover the real map), otherwise just the unit bounds.
function fieldRect() {
  if (mapW > 0 && mapH > 0) return { minX: 0, minZ: 0, maxX: mapW, maxZ: mapH };
  return data.bounds;
}

// Map terrain (or a plain fill) + the build grid so panning/zoom has reference.
function drawMapFrame() {
  const b = fieldRect();
  const [x0, y0] = w2s(b.minX, b.minZ);
  const [x1, y1] = w2s(b.maxX, b.maxZ);
  if (showTexture && mapTex && mapTex.complete && mapTex.naturalWidth) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(mapTex, x0, y0, x1 - x0, y1 - y0);
  } else {
    ctx.fillStyle = '#1a1116';
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  }

  // Two-tier reference grid, aligned to the world origin (where BAR buildings
  // snap on the 16-elmo build grid):
  //   small square = 48 elmos  = 3x3 build squares
  //   large square = 192 elmos = 4x4 small squares (= 3x3 metal makers, each 4x4 build)
  // Each tier only draws when its on-screen spacing is legible, and the large tier
  // is bolder, so a zoomed-out view shows just the large grid and the small grid
  // appears on zoom. Semi-transparent white so lines read over both the dark
  // fallback and the terrain texture.
  if (showGrid) {
    const SMALL = 48;
    drawGrid(b, x0, y0, x1, y1, SMALL, 'rgba(255,255,255,0.10)');       // small square (48)
    drawGrid(b, x0, y0, x1, y1, SMALL * 4, 'rgba(255,255,255,0.20)');   // large square (192) = 4x4 small
  }

  ctx.strokeStyle = themeColor('line-hi', '#4b3a54');
  ctx.lineWidth = 1;
  ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
}

// drawGrid strokes world-aligned grid lines at `step` elmos within the bounds
// rect, skipping when the on-screen spacing would be too dense to read.
function drawGrid(b, x0, y0, x1, y1, step, color) {
  if (scale * step < 6) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let gx = Math.ceil(b.minX / step) * step; gx <= b.maxX; gx += step) {
    const [sx] = w2s(gx, b.minZ);
    ctx.moveTo(sx, y0); ctx.lineTo(sx, y1);
  }
  for (let gz = Math.ceil(b.minZ / step) * step; gz <= b.maxZ; gz += step) {
    const [, sy] = w2s(b.minX, gz);
    ctx.moveTo(x0, sy); ctx.lineTo(x1, sy);
  }
  ctx.stroke();
}

// ---- hit testing / tooltip ------------------------------------------------
// Returns the base index of the closest live unit within the pick radius, a
// {id, g} pair when the closest pick is a ghost building, or null. Ghosts
// compete on the same distance, so whichever marker is actually nearer wins.
function hitTest() {
  if (!mouse || !data || dispIdx < 0) return null;
  const fr = data.frames[dispIdx];
  if (!fr) return null;
  const u = fr.u;
  let best = -1, bestD = 10 * 10; // 10px pick radius (squared)
  for (let i = 0; i < u.length; i += STRIDE) {
    const p = interpPos(u, i);
    const sx = viewW / 2 + (p[0] - center.x) * scale;
    const sy = viewH / 2 + (p[1] - center.z) * scale;
    const dx = sx - mouse.x, dy = sy - mouse.y;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = i; }
  }
  let bestGhost = null;
  for (const [id, g] of ghostBuildings) {
    const sx = viewW / 2 + (g.x - center.x) * scale;
    const sy = viewH / 2 + (g.z - center.z) * scale;
    const dx = sx - mouse.x, dy = sy - mouse.y;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; bestGhost = { id, g }; }
  }
  if (bestGhost) return bestGhost;
  return best >= 0 ? best : null;
}

// A unit's display label: the human-readable name ("Construction Bot") when the
// capture recorded one, else the internal name ("armck"). Older bundles carry no
// unitNames map at all, so the fallback chain is the whole compatibility story.
function defName(def) {
  return (data.unitNames && data.unitNames[def]) || defCode(def);
}

// The internal def name — the icon/footprint lookup key, and the tooltip's
// secondary line for anyone who thinks in unit codes.
function defCode(def) {
  return (data.unitDefs && data.unitDefs[def]) || `def ${def}`;
}

function updateTooltip() {
  if (!mouse || drag) { tooltip.style.display = 'none'; return; }
  const hit = hitTest();
  if (hit === null) { tooltip.style.display = 'none'; return; }
  let def, id, team, x, z, hp, maxHp, ghost = false;
  if (typeof hit === 'object') {
    // A ghost building: last-known state from when it slipped out of view.
    const g = hit.g;
    id = hit.id;
    ({ def, team, x, z, hp, maxHp } = g);
    ghost = true;
  } else {
    const u = data.frames[dispIdx].u;
    def = u[hit + F.DEF]; id = u[hit + F.ID]; team = u[hit + F.TEAM];
    x = u[hit + F.X]; z = u[hit + F.Z];
    hp = u[hit + F.HP]; maxHp = u[hit + F.MAXHP];
  }
  const frac = maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 1;
  const col = frac > 0.5 ? '#6fd07f' : (frac > 0.25 ? '#f2cf5b' : '#e2785b');
  // The heading names the unit, keeping the internal code beside it (dimmed) —
  // it is what BAR's own wiki/balance talk uses, and it is dropped when it is
  // the name (an old bundle with no human names at all).
  const name = defName(def), code = defCode(def);
  tooltip.innerHTML =
    `<h3>${name}${code !== name ? `<span class="code">${code}</span>` : ''}</h3>` +
    (ghost ? `<div class="row"><span class="label">Status</span><span style="color:var(--dim)">ghost — last seen state</span></div>` : '') +
    `<div class="row"><span class="label">Unit</span><span>#${id}</span></div>` +
    `<div class="row"><span class="label">Team</span><span style="color:${teamColor[team] || '#fff'}">${teamNameById(team)}</span></div>` +
    `<div class="row"><span class="label">Position</span><span>${x}, ${z}</span></div>` +
    (maxHp > 0
      ? `<div class="row"><span class="label">Health</span><span>${hp} / ${maxHp}</span></div>` +
        `<div class="bar"><div style="width:${(frac * 100).toFixed(0)}%;background:${col};opacity:${ghost ? 0.55 : 1}"></div></div>`
      : '') +
    (ghost ? '' : shieldTipRow(def, id, frameNumAt(dispIdx))); // fx-shields.js
  tooltip.style.display = 'block';
  const parent = cv.parentElement.getBoundingClientRect();
  let px = mouse.x + 14, py = mouse.y + 14;
  tooltip.style.left = px + 'px';
  tooltip.style.top = py + 'px';
  const tr = tooltip.getBoundingClientRect();
  if (tr.right > parent.right) tooltip.style.left = (mouse.x - tr.width - 14) + 'px';
  if (tr.bottom > parent.bottom) tooltip.style.top = (mouse.y - tr.height - 14) + 'px';
}

function teamNameById(id) {
  const t = (data.teams || []).find(t => t.team === id);
  return t ? teamLabel(t) : `Team ${id}`;
}

// ---- sidebar --------------------------------------------------------------

// Resource stride of the economy timeline (decodeEconomy, or an older
// bundle's /replays/<id>.resources): [team, metal, energy, metalStore,
// energyStore, metalIncome, energyIncome].
const RSTRIDE = 7;
const R = { TEAM: 0, METAL: 1, ENERGY: 2, MSTORE: 3, ESTORE: 4, MINC: 5, EINC: 6 };

// resByFrame maps a sim frame number -> its flat per-team economy array (stride
// RSTRIDE). Team economy lives in the .brp X section, which the frame chunk
// path never reads, so the whole (small) timeline is read once after the head.
// Null until that lands. For a .brp it fills in as frames decode (see
// publishEconomy): the economy is decoded per sample, and a sample's sim frame
// is only known once its frame has been.
let resByFrame = null;
let econChunks = null; // decodeEconomy's per-chunk records, for publishEconomy

// publishEconomy files chunk i's economy records under the sim frames of the
// samples they belong to — every one of the chunk's frames decoded so far.
// Called when the economy lands and whenever a chunk's keyframe or deltas
// decode, in whichever order those happen.
function publishEconomy(i) {
  const recs = econChunks && econChunks[i];
  if (!recs || !resByFrame || !data) return;
  const base = chunkStartIdx[i];
  for (let k = 0; k < recs.length; k++) {
    const fr = data.frames[base + k];
    if (fr && recs[k]) resByFrame.set(fr.f, recs[k]);
  }
}

// loadResources reads the economy timeline for the current replay and keys it
// by sim frame, then refreshes the sidebar so the bars fill in: the X section
// of the .brp, or an older bundle's .resources JSON. Best-effort: a failure
// (or a capture with no resources) just leaves the bars off.
async function loadResources(file, gen) {
  resByFrame = null;
  econChunks = null;
  const d = data;
  try {
    if (d && d.extra) {
      const x = await brpRange(file, d.extra.off, d.extra.len);
      if (gen !== loadGen) return;
      const recs = await decodeEconomy(x, d.chunks);
      if (gen !== loadGen) return; // a newer replay load superseded this one
      econChunks = recs;
      resByFrame = new Map();
      for (let i = 0; i < recs.length; i++) publishEconomy(i);
    } else {
      const r = await fetch(dataURL('/replays/' + ridPath(file) + '.resources'));
      if (!r.ok) return;
      const arr = await r.json(); // [{f, r:[...]}]
      if (gen !== loadGen) return;
      const m = new Map();
      for (const e of arr) m.set(e.f, e.r);
      resByFrame = m;
    }
    if (data) updateSidebar();
  } catch (err) { console.error('economy:', err); /* the bars simply stay empty */ }
}

// ---- effects: projectiles, beams and blasts (.brp R, W and G) ---------------
// A re-simulation from widget 1.9.0 on records the long-range projectiles,
// heavy beams and strong explosions of the game (docs/brp-format.md, R and W;
// what each column means in docs/brepstream-format.md, "Protocol 5"). They are
// drawn over the map by three files of their own — fx-projectiles.js
// (drawProjectiles), fx-beams.js (drawBeams) and fx-blasts.js (drawBlasts),
// loaded before this one — which drawOverlay calls with the fractional sim
// frame the units are interpolated to, so clips get them too. Everything they
// read is set up here, once per replay, on `data`:
//
//   data.tracks       every R row, by birth (decodeProjectiles)
//   data.projectiles  the rows that are not beams    } each with a frame
//   data.beams        the beam firings (class 8)     } index in data.fxIndex
//   data.blasts       the W rows, by frame (decodeBlasts)
//   data.weapons      Map weapon def id -> its wdefs entry (name, class, aoe, ...)
//   data.facts        the G facts, verbatim (wdefs, stock, end, ...)
//   data.fxIndex      {projectiles, beams, blasts}: .between(f0, f1) returns
//                     the rows alive at any frame of [f0, f1], in row order
//
// None of it is in the head: the sections sit at the end of the file and are
// fetched only while effects are shown (loadEffects). A replay without them
// (fxAt null) simply draws none.

// Track classes and how a track ended: snapshot/projectiles.go's codes.
const FX_CLASS = { NUKE: 1, ANTINUKE: 2, EMP: 3, TACTICAL: 4, JUNO: 5, ARTILLERY: 6, ROCKET: 7, BEAM: 8, AA: 9 };
const FX_END = { OPEN: 0, EXPLODED: 1, VANISHED: 2 };
const FX_FLAG = { ENGAGED: 1, INTERCEPTED: 2, TRUNCATED: 4 };
const FX_BLAST = { UNIT: 1, STRAY: 2 };

// showEffects is the sidebar's "Hide effects" switch: all three layers.
let showEffects = true;

// varints reads the uvarints and zigzag svarints the Go codec writes.
function varints(b) {
  let p = 0;
  const uv = () => {
    let v = 0, mul = 1;
    for (;;) {
      if (p >= b.length) throw new Error('truncated section');
      const ch = b[p++];
      v += (ch & 0x7f) * mul;
      if (ch < 0x80) return v;
      mul *= 128;
    }
  };
  const sv = () => { const u = uv(); return u % 2 === 0 ? u / 2 : -(u + 1) / 2; };
  return { uv, sv };
}

// decodeProjectiles decodes an R section (gunzipped) into rows named like
// snapshot.Projectile's JSON — {birth, end, id, weapon, owner, team, class,
// endKind, flags, x0, y0, z0, vx, vy, vz, gravity, targetType, target, tx,
// ty, tz, x1, y1, z1, path} — with -1 for an unknown id and path null when
// the row has none (only steered missiles and beams carry one: [{df, x, y,
// z}], df frames after birth). Mirrors snapshot/projectiles.go.
function decodeProjectiles(b) {
  const { uv, sv } = varints(b);
  const n = uv();
  if (n > b.length) throw new Error('projectile count ' + n + ' exceeds section');
  const ps = new Array(n);
  let prev = 0;
  for (let i = 0; i < n; i++) { prev += sv(); ps[i] = { birth: prev }; }
  const col = (read, set) => { for (let i = 0; i < n; i++) set(ps[i], read()); };
  col(uv, (p, v) => { p.end = p.birth + v; });
  col(uv, (p, v) => { p.id = v - 1; });
  col(uv, (p, v) => { p.weapon = v - 1; });
  col(uv, (p, v) => { p.owner = v - 1; });
  col(uv, (p, v) => { p.team = v - 1; });
  col(uv, (p, v) => { p.class = v; });
  col(uv, (p, v) => { p.endKind = v; });
  col(uv, (p, v) => { p.flags = v; });
  col(sv, (p, v) => { p.x0 = v; });
  col(sv, (p, v) => { p.y0 = v; });
  col(sv, (p, v) => { p.z0 = v; });
  col(sv, (p, v) => { p.vx = v / 100; });   // elmos per frame, to 0.01
  col(sv, (p, v) => { p.vy = v / 100; });
  col(sv, (p, v) => { p.vz = v / 100; });
  col(sv, (p, v) => { p.gravity = v / 100000; }); // per frame², to 1e-5
  col(uv, (p, v) => { p.targetType = v; });
  col(uv, (p, v) => { p.target = v - 1; });
  col(sv, (p, v) => { p.tx = p.x0 + v; });
  col(sv, (p, v) => { p.ty = v; });
  col(sv, (p, v) => { p.tz = p.z0 + v; });
  col(sv, (p, v) => { p.x1 = p.x0 + v; });
  col(sv, (p, v) => { p.y1 = v; });
  col(sv, (p, v) => { p.z1 = p.z0 + v; });
  const counts = new Array(n);
  for (let i = 0; i < n; i++) counts[i] = uv();
  for (let i = 0; i < n; i++) {
    const p = ps[i];
    p.path = null;
    if (!counts[i]) continue;
    const pts = new Array(counts[i]);
    let x = p.x0, z = p.z0;
    for (let k = 0; k < pts.length; k++) {
      const df = uv();
      x += sv();
      const y = sv();
      z += sv();
      pts[k] = { df, x, y, z };
    }
    p.path = pts;
  }
  return ps;
}

// decodeBlasts decodes a W section (gunzipped) into rows named like
// snapshot.Blast's JSON: {f, weapon, x, y, z, unit, team, kind}.
function decodeBlasts(b) {
  const { uv, sv } = varints(b);
  const n = uv();
  if (n > b.length) throw new Error('blast count ' + n + ' exceeds section');
  const bs = new Array(n);
  for (let i = 0; i < n; i++) bs[i] = {};
  const delta = (k) => { let prev = 0; for (const x of bs) { prev += sv(); x[k] = prev; } };
  const col = (read, set) => { for (const x of bs) set(x, read()); };
  delta('f');
  col(uv, (x, v) => { x.weapon = v - 1; });
  delta('x');
  col(sv, (x, v) => { x.y = v; });
  delta('z');
  col(uv, (x, v) => { x.unit = v - 1; });
  col(uv, (x, v) => { x.team = v - 1; });
  col(uv, (x, v) => { x.kind = v; });
  return bs;
}

// weaponTable reads the wdefs fact into weapon def id -> its entry. Watched
// weapons carry the role, class and flight/explosion keys the effects need.
function weaponTable(facts) {
  const out = new Map();
  for (const f of facts || []) {
    if (!f || f.k !== 'wdefs' || !Array.isArray(f.defs)) continue;
    for (const d of f.defs) if (d && Number.isFinite(d.id)) out.set(d.id, d);
  }
  return out;
}

// fxIndex files rows into buckets of FX_BUCKET frames over [start, end], so
// between(f0, f1) — the rows alive at any frame in that span — costs the rows
// near it rather than a walk of the game. A row spanning several buckets sits
// in each; between dedupes and keeps row order.
const FX_BUCKET = 128;
function fxIndex(rows, startOf, endOf) {
  const buckets = new Map();
  for (let i = 0; i < rows.length; i++) {
    const s = startOf(rows[i]), e = Math.max(s, endOf(rows[i]));
    for (let k = Math.floor(s / FX_BUCKET), last = Math.floor(e / FX_BUCKET); k <= last; k++) {
      let b = buckets.get(k);
      if (!b) buckets.set(k, (b = []));
      b.push(i);
    }
  }
  return {
    rows,
    between: function (f0, f1) {
      const k0 = Math.floor(f0 / FX_BUCKET), k1 = Math.floor(f1 / FX_BUCKET);
      const hit = [];
      const seen = k1 > k0 ? new Set() : null;
      for (let k = k0; k <= k1; k++) {
        const b = buckets.get(k);
        if (!b) continue;
        for (const i of b) {
          const r = rows[i];
          if (startOf(r) > f1 || Math.max(startOf(r), endOf(r)) < f0) continue;
          if (seen) { if (seen.has(i)) continue; seen.add(i); }
          hit.push(i);
        }
      }
      if (seen) hit.sort((a, b) => a - b);
      return hit.map(i => rows[i]);
    },
  };
}

// brpSections reads the named sections of a published .brp and gunzips them:
// {tag: bytes}. Sections that sit side by side (the writer puts the analysis
// sections last) come in one Range read.
async function brpSections(file, at, tags) {
  const want = tags.filter(t => at[t]).sort((a, b) => at[a].off - at[b].off);
  const out = {};
  let k = 0;
  while (k < want.length) {
    // A span: consecutive sections, each starting 5 bytes (its tag and
    // length) after the previous one ends.
    let j = k;
    while (j + 1 < want.length && at[want[j + 1]].off === at[want[j]].off + at[want[j]].len + 5) j++;
    const lo = at[want[k]].off, hi = at[want[j]].off + at[want[j]].len;
    const span = await brpRange(file, lo, hi - lo);
    for (let i = k; i <= j; i++) {
      const s = at[want[i]];
      out[want[i]] = await gunzipU8(span.subarray(s.off - lo, s.off - lo + s.len));
    }
    k = j + 1;
  }
  return out;
}

// setEffects installs decoded effect records on d (see the top of this part).
function setEffects(d, facts, tracks, blasts) {
  d.facts = facts;
  d.weapons = weaponTable(facts);
  d.tracks = tracks;
  d.projectiles = tracks.filter(p => p.class !== FX_CLASS.BEAM);
  d.beams = tracks.filter(p => p.class === FX_CLASS.BEAM);
  d.blasts = blasts;
  d.fxIndex = {
    projectiles: fxIndex(d.projectiles, p => p.birth, p => p.end),
    beams: fxIndex(d.beams, p => p.birth, p => p.end),
    blasts: fxIndex(blasts, b => b.f, b => b.f),
  };
  d.fxState = 'ready';
}

// loadEffects reads and decodes the current replay's effect records, once,
// and redraws when they land. Best-effort like the economy: a failure only
// leaves the effects off. Called on load and when effects are switched on.
async function loadEffects(file, gen) {
  const d = data;
  if (!d || !d.fxAt || d.fxState) return;
  d.fxState = 'loading';
  try {
    const sec = await brpSections(file, d.fxAt, ['G', 'R', 'W']);
    if (gen !== loadGen || d !== data) return;
    const facts = sec.G ? JSON.parse(new TextDecoder().decode(sec.G)) : [];
    setEffects(d, Array.isArray(facts) ? facts : [],
      sec.R ? decodeProjectiles(sec.R) : [], sec.W ? decodeBlasts(sec.W) : []);
    scheduleDraw();
  } catch (err) {
    console.error('effects:', err);
    d.fxState = 'failed';
  }
}

// drawEffects is drawOverlay's hook: blasts on the ground, then beams, then
// the projectiles flying over everything. c is the overlay's 2D context;
// simFrame is fractional; u is the displayed frame's units (null while its
// chunk is still streaming — effects do not need it).
function drawEffects(c, simFrame, u) {
  if (!showEffects || !data || data.fxState !== 'ready') return;
  drawBlasts(c, simFrame, u);
  drawBeams(c, simFrame, u);
  drawProjectiles(c, simFrame, u);
}

// resourcesByTeam builds team id -> economy object for one sim frame, from the
// fetched timeline. Returns {} until the timeline has loaded or when the frame
// carries no economy.
function resourcesByTeam(simFrame) {
  const out = {};
  const r = resByFrame && resByFrame.get(simFrame);
  if (!r) return out;
  for (let i = 0; i < r.length; i += RSTRIDE) {
    out[r[i + R.TEAM]] = {
      metal: r[i + R.METAL], energy: r[i + R.ENERGY],
      mStore: r[i + R.MSTORE], eStore: r[i + R.ESTORE],
      mInc: r[i + R.MINC], eInc: r[i + R.EINC],
    };
  }
  return out;
}

// Two-letter ISO country code -> flag emoji (regional-indicator pair). Returns ''
// for a missing/malformed code so the row simply has no flag.
function flagEmoji(cc) {
  if (!/^[a-zA-Z]{2}$/.test(cc || '')) return '';
  const base = 0x1F1E6, A = 65;
  const u = cc.toUpperCase();
  return String.fromCodePoint(base + u.charCodeAt(0) - A, base + u.charCodeAt(1) - A);
}

// Rank badge: BAR's chevron/star icon for a player's rank. Rank levels 0..7 map
// to /ranks/1.png../ranks/8.png (BAR's own numbering). Spectators and out-of-range
// values get an empty placeholder span so the column still aligns.
function rankBadge(p) {
  const r = p.rank || 0;
  if (p.spec || r < 0 || r > 7) return '<span class="rank"></span>';
  return `<img class="rank" src="/ranks/${r + 1}.png" alt="rank ${r}" title="Rank ${r}">`;
}

// Compact resource number in BAR's HUD style: 314, 1.06k, 85k, 1.2M.
function fmtNum(n) {
  n = Math.round(n);
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M';
  if (a >= 1e4) return Math.round(n / 1e3) + 'k';
  if (a >= 1e3) return (n / 1e3).toFixed(2).replace(/\.?0+$/, '') + 'k';
  return String(n);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// INCOME_WINDOW_SEC: the income meters scale against the largest income ANY team
// reached in this many game-seconds up to the playhead, rather than against the
// current frame's largest. A frame-local maximum re-scales every bar whenever the
// leader stalls for a sample, which is exactly the flicker that makes a list of
// bars unreadable; a trailing window still tracks the game's growth from a few
// metal/s in the opening to hundreds late on.
const INCOME_WINDOW_SEC = 60;
// Samples in the per-team sliding MINIMUM that despikes the peak. A one-sample
// burst is not an economy: reclaiming a fusion pays out ~3500 metal/s for a
// single frame against a 195/s income, and as a raw maximum that one frame
// became the scale for every player's bar for the next minute, squashing the
// whole column to slivers. A sliding minimum cannot be lifted by any burst
// shorter than its own length, so 3 samples (~3 s at 1 Hz) discards the reclaim
// pop while a real economy — which holds its rate across samples — passes
// through untouched.
const DESPIKE_SAMPLES = 3;

// incomePeaks returns {m, e} — the largest metal and energy income any team in
// `teams` SUSTAINED over the window ending at simFrame. Metal and energy scale
// SEPARATELY: they differ by an order of magnitude, so one shared maximum would
// flatten every metal bar to nothing. Only the SCALE is despiked; the number on
// each row stays the raw current income, so a burst still shows itself (with its
// bar clamped to full) instead of being hidden.
//
// `teams` is the set of teams that actually get a row, and passing it is not
// defensive tidiness: the economy records also carry BAR's Gaia/scavenger team,
// which runs a hardcoded 1,000,000 metal AND energy per second (its stock reads
// 1000000/1000000 all game). Scaling against every team in the record therefore
// measured real 8v8 economies against an infinite one and drew every player a
// bar ~0.02% wide, in exactly those games that have such a team — which is why
// it looked intermittent. The scale must come from the same set of players the
// bars are drawn for, so the leader among them always reads full.
//
// Walks the window oldest -> newest, keeping each team's last DESPIKE_SAMPLES
// incomes so the minimum slides with it — and PRIMING that slide with the
// DESPIKE_SAMPLES-1 samples immediately before the window. The priming is not a
// detail: without it the window's first samples take the minimum of a partial
// history, so a spike survives while it sits at the leading edge — the same
// squashed column as before, appearing a minute after the burst as it ages into
// that position. Only samples inside the window contribute to the peak. At the
// very start of a replay there is nothing to prime with, and a partial minimum
// is then right anyway: nothing yet distinguishes a spike from an economy.
function incomePeaks(simFrame, teams) {
  const peak = { m: 0, e: 0 };
  if (!resByFrame || simFrame < 0 || !teams || !teams.size) return peak;
  const step = data.sampleEvery > 0 ? data.sampleEvery : 30;
  const samples = Math.max(1, Math.round(INCOME_WINDOW_SEC * 30 / step));
  const hist = new Map(); // team -> {m: [...], e: [...]}, oldest first
  for (let k = samples - 1 + (DESPIKE_SAMPLES - 1); k >= 0; k--) {
    const f = simFrame - k * step;
    if (f < 0) continue;
    const r = resByFrame.get(f);
    if (!r) continue;
    const priming = k > samples - 1;
    for (let i = 0; i < r.length; i += RSTRIDE) {
      const team = r[i + R.TEAM];
      if (!teams.has(team)) continue;
      let h = hist.get(team);
      if (h === undefined) hist.set(team, h = { m: [], e: [] });
      h.m.push(r[i + R.MINC]);
      h.e.push(r[i + R.EINC]);
      if (h.m.length > DESPIKE_SAMPLES) { h.m.shift(); h.e.shift(); }
      if (priming) continue;
      const m = Math.min(...h.m), e = Math.min(...h.e);
      if (m > peak.m) peak.m = m;
      if (e > peak.e) peak.e = e;
    }
  }
  return peak;
}

// ---- team statistics bar ---------------------------------------------------
// BAR's spectator HUD (luaui/Widgets/gui_spectator_hud.lua) puts a row per
// metric above the player list while a two-sided game is watched, and this
// reproduces what it MEASURES for the three metrics a capture can answer:
// metal income, energy income, and army value. A row is the metric's name and
// one track holding both sides — each side's value at its own end in its team
// colour, a fill behind each as wide as that side's share, and the LEAD between
// them: how far ahead the leader is as a percentage OF THE TRAILING SIDE, not
// of the total, so a 2:1 game reads "100%" (gui_spectator_hud's relativeLead).
//
// The widget's own LOOK is deliberately not copied. It is drawn for a game's
// HUD — bevelled panels, saturated knobs, a lit top edge — and beside this
// sidebar's flat surfaces and muted labels it read as a transplant from another
// program. So the row is built from the vocabulary the player list under it
// already uses: the .rmeter track, the rounded 3px corners, a fill at low
// opacity under a number in that series' own colour (.rmeter), and team colour
// as the thing that says whose a number is (.pname). Where the two fills MEET
// is the split BAR draws a knob on, and it carries the same reading without an
// ornament this UI has nowhere else.
//
// Only a TWO-ALLY game gets the bar. The row's whole shape is one comparison of
// two sides and there is nothing to split in an FFA. The sides come from the
// PLAYER roster rather than the team list, which is also what keeps Gaia and
// the scavenger team out of it: no player controls those.
//
// BAR's own metric set also carries MP and EP (total metal/energy ever
// produced). Those are engine running totals (GetTeamResourceStats), which a
// sampled capture never recorded, so they are not here.

// Lead percentages run away to nothing once a side is nearly wiped out, so
// BAR caps the readout rather than letting the row fill with digits.
const TS_LEAD_MAX = 999;

// The bars between the knobs are the side's colour DARKENED, which is what
// makes a knob read as the block carrying a number and the bar as the track it
// rides — BAR draws the same relation with a 0.4 bar under a 0.6 knob. Here the
// knob is the colour itself, so the bar goes further down to keep the two
// apart.
const TS_BAR_SHADE = 0.45;
// A dead heat has no leading side, so its knob is neutral rather than one
// team's colour (BAR's colorKnobMiddleGrey).
const TS_TIE_KNOB = '#5e4f68';

function shade(css, f) {
  return tintToCss(cssToTint(css).map(v => v * f));
}

// TS_AVG_SEC: the income rows read the MEAN income over this many game-seconds
// ending at the playhead, not the current sample. The engine's per-second
// figure is genuinely twitchy — a factory taking a build pulse, a converter
// toggling, wind gusting — so at 1 Hz the two knobs stepped to a different
// number every sample and the row could not be read at all while the replay
// played. Five seconds is long enough that no single sample can swing it and
// short enough to still show a side losing its metal as it happens. Army value
// is deliberately NOT smoothed: it is a stock rather than a rate, so its jumps
// are units dying, which is the thing worth seeing.
const TS_AVG_SEC = 5;

// tsIncomeAvg returns a side's mean income (column `col` of the economy
// records) over the TS_AVG_SEC window ending at simFrame, or null when the
// timeline holds no reading in it — which is also what a capture with no
// economy and a timeline that has not loaded yet both look like, and all three
// drop the row.
//
// It averages the SAMPLES rather than integrating over time: they are evenly
// spaced, so the two agree, and the mean stays right over the opening seconds
// of a replay where the window is only partly filled.
function tsIncomeAvg(simFrame, side, col) {
  if (!resByFrame || simFrame < 0) return null;
  const step = data.sampleEvery > 0 ? data.sampleEvery : 30;
  // CEIL, not round: a sample stands for `step` frames of game time, so it
  // takes ceil(window / step) of them to cover the window. -every is a flag,
  // and rounding lost the whole point of this function at the coarse end — a
  // capture sampled every 4 game-seconds rounds 5/4 down to ONE sample, which
  // is the unaveraged reading this replaced.
  const samples = Math.max(1, Math.ceil(TS_AVG_SEC * 30 / step));
  let sum = 0, n = 0;
  for (let k = 0; k < samples; k++) {
    const f = simFrame - k * step;
    if (f < 0) break;
    const r = resByFrame.get(f);
    if (!r) continue;
    let total = 0, any = false;
    for (let i = 0; i < r.length; i += RSTRIDE) {
      if (!side.teams.has(r[i + R.TEAM])) continue;
      total += r[i + col];
      any = true;
    }
    if (!any) continue;
    sum += total; n++;
  }
  return n ? sum / n : null;
}

// fmtStat renders a value the way BAR's HUD does (formatResources(v, true)):
// one decimal through the first decade of each unit and none after — 7.0k,
// 504k, 3.7M, 192M. Deliberately not fmtNum, whose trailing-zero trimming
// renders 7000 as "7k" and 7010 as "7.01k", so a knob's width would jitter as
// the game ran.
function fmtStat(n) {
  n = Math.max(0, Math.round(n));
  if (n >= 1e7) return Math.trunc(n / 1e6) + 'M';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e4) return Math.trunc(n / 1e3) + 'k';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
  return String(n);
}

// tsLead is the split knob's text: the leader's margin over the TRAILING side.
// A side at zero is left behind by an undefined factor rather than by 100%,
// which is why that case reads "∞" instead of dividing.
function tsLead(a, b) {
  const hi = Math.max(a, b), lo = Math.min(a, b);
  if (hi === lo) return '0%';
  if (lo <= 0) return '∞';
  const lead = Math.floor(100 * (hi - lo) / lo);
  return lead > TS_LEAD_MAX ? TS_LEAD_MAX + '+%' : lead + '%';
}

// tsSides returns the two sides of a two-ally game — {ally, color, teams} each,
// in ally order so the left side of the bar is the first group of the player
// list below it — or null when this replay is not one. The colour is the
// ally's lowest-numbered team's, BAR's "captain" of that side.
function tsSides(playing) {
  const allyOf = {};
  (data.teams || []).forEach(t => { allyOf[t.team] = t.ally; });
  const byAlly = new Map();
  for (const p of playing) {
    const ally = allyOf[p.team];
    if (ally === undefined) continue;
    let s = byAlly.get(ally);
    if (!s) byAlly.set(ally, s = { ally, teams: new Set() });
    s.teams.add(p.team);
  }
  if (byAlly.size !== 2) return null;
  const sides = [...byAlly.values()].sort((a, b) => a.ally - b.ally);
  for (const s of sides) {
    const lead = Math.min(...s.teams);
    s.color = teamColor[lead] || '#c7d0d9';
  }
  return sides;
}

// tsArmyValue sums each side's army value out of one sampled frame: the metal
// cost of every ARMED, MOBILE unit it owns that is not a commander. The cost
// table rides the head (wire.go's ArmyCost, which applies the armed/mobile half
// of BAR's rule since the browser has no unit-def table); the commander half is
// defIsCom, this file's one definition of a commander. Units under construction
// count for the metal actually sunk into them so far, which is what the sampled
// build progress measures.
//
// Returns null when the bundle carries no cost table at all — every replay
// published before that field existed — because a side with no army and a side
// whose army nothing can price both sum to zero, and the row is dropped rather
// than reading 0 against 0 for the rest of the game.
function tsArmyValue(fr, sides) {
  const cost = data.armyCost;
  if (!cost || !fr || !fr.u) return null;
  const teamSide = new Map();
  sides.forEach((s, i) => { for (const t of s.teams) teamSide.set(t, i); });
  const out = [0, 0];
  const u = fr.u;
  for (let i = 0; i < u.length; i += STRIDE) {
    const side = teamSide.get(u[i + F.TEAM]);
    if (side === undefined) continue;
    const def = u[i + F.DEF];
    const c = cost[def];
    if (!c || defIsCom.get(def)) continue;
    out[side] += c * Math.min(1, u[i + F.BUILD] / BUILD_DONE);
  }
  return out;
}

// tsDefenceValue is tsArmyValue for DEFENCES: the metal in armed units that
// do not move. Null on a head without the table (an older replay's .brw).
function tsDefenceValue(fr, sides) {
  const cost = data.defenceCost;
  if (!cost || !fr || !fr.u) return null;
  const teamSide = tsTeamSide(sides);
  const out = [0, 0];
  const u = fr.u;
  for (let i = 0; i < u.length; i += STRIDE) {
    const side = teamSide.get(u[i + F.TEAM]);
    if (side === undefined) continue;
    const c = cost[u[i + F.DEF]];
    if (c) out[side] += c * Math.min(1, u[i + F.BUILD] / BUILD_DONE);
  }
  return out;
}

// tsUnitCount counts what each side has on the map in this frame.
function tsUnitCount(fr, sides) {
  if (!fr || !fr.u) return null;
  const teamSide = tsTeamSide(sides);
  const out = [0, 0];
  for (let i = 0; i < fr.u.length; i += STRIDE) {
    const side = teamSide.get(fr.u[i + F.TEAM]);
    if (side !== undefined) out[side]++;
  }
  return out;
}

// tsMetalLost is the metal in each side's units destroyed up to simFrame —
// anything that died, except what its own side reclaimed. A cancelled build
// counts its whole price: the event does not say how far it got.
function tsMetalLost(simFrame, sides) {
  const cost = data.metalCost;
  if (!cost || simFrame < 0) return null;
  const teamSide = tsTeamSide(sides);
  const out = [0, 0];
  for (const e of data.events || []) {
    if (e.f > simFrame) break;
    if (e.k !== 'destroyed') continue;
    if (e.cause && e.cause.weapon === WEAPON_RECLAIMED && teamSide.get(e.cause.team) === teamSide.get(e.team)) continue;
    const side = teamSide.get(e.team);
    if (side !== undefined) out[side] += cost[e.def] || 0;
  }
  return out;
}

function tsTeamSide(sides) {
  const m = new Map();
  sides.forEach((s, i) => { for (const t of s.teams) m.set(t, i); });
  return m;
}

// tsStored sums one stock column (R.METAL, R.ENERGY) over each side's teams.
function tsStored(simFrame, sides, col) {
  const r = resByFrame && resByFrame.get(simFrame);
  if (!r) return null;
  const out = [0, 0];
  for (let i = 0; i < r.length; i += RSTRIDE) {
    const t = r[i + R.TEAM];
    sides.forEach((s, k) => { if (s.teams.has(t)) out[k] += r[i + col]; });
  }
  return out;
}

// metricsOpen: whether the team card shows "All metrics" or the three BAR
// shows. It starts folded on every page load — the three are what the card is
// read for, the rest is there when asked.
let metricsOpen = false;

// renderTeamStats draws the bar, and hides it when this replay has no two sides
// to compare or when not one of the three metrics can be read yet.
function renderTeamStats(fr, playing) {
  const root = document.getElementById('teamstats');
  const sides = playing.length ? tsSides(playing) : null;
  if (!sides) { root.style.display = 'none'; root.innerHTML = ''; return; }

  const f = fr ? fr.f : -1;
  const inc = col => [tsIncomeAvg(f, sides[0], col), tsIncomeAvg(f, sides[1], col)];
  const m = inc(R.MINC), e = inc(R.EINC);
  const av = tsArmyValue(fr, sides);
  const pair = v => v ? v : [null, null];
  const main = [
    // Income is per game-second already (the capture stores the engine's own
    // per-second figure), so these are the numbers BAR's M/s and E/s show —
    // averaged over the last TS_AVG_SEC seconds, which is the only place this
    // row departs from the widget.
    ['M/s', m[0], m[1], `metal income per second, averaged over ${TS_AVG_SEC}s`],
    ['E/s', e[0], e[1], `energy income per second, averaged over ${TS_AVG_SEC}s`],
    ['AV', ...pair(av), 'army value: metal in armed mobile units'],
  ];
  // The rest of what a capture can answer. Build power and the metal/energy
  // ever produced are BAR rows this cannot fill: the capture records neither.
  const more = metricsOpen ? [
    ['DV', ...pair(tsDefenceValue(fr, sides)), 'defence value: metal in armed buildings'],
    ['MS', ...pair(tsStored(f, sides, R.METAL)), 'metal in storage'],
    ['ES', ...pair(tsStored(f, sides, R.ENERGY)), 'energy in storage'],
    ['U', ...pair(tsUnitCount(fr, sides)), 'units on the map'],
    ['ML', ...pair(tsMetalLost(f, sides)), 'metal lost: units destroyed so far (own reclaims left out)'],
  ] : [];
  const ok = r => r[1] !== null && r[1] !== undefined && r[2] !== null && r[2] !== undefined;
  const rows = main.filter(ok).concat(more.filter(ok));
  if (!main.some(ok)) { root.style.display = 'none'; root.innerHTML = ''; return; }

  root.innerHTML = rows.map(([label, a, b, tip]) => {
    // The two bars share whatever the knobs leave, split in proportion to the
    // values — BAR's leftBarWidth = barLength * left / (left + right) — and go
    // halves when neither side has anything to compare yet.
    const total = a + b;
    const fa = total > 0 ? a / total : 0.5;
    const bar = (i, grow) =>
      `<i class="tsfill" style="flex-grow:${grow.toFixed(4)};` +
      `background:${shade(sides[i].color, TS_BAR_SHADE)}"></i>`;
    // A knob is a block of the side's colour with the value written across it,
    // which is the whole point of the shape: the colour says whose the number
    // is without the number having to be legible AS that colour. The ink is
    // picked off the colour's own luminance, so a yellow team gets black where
    // a navy one gets white.
    const knob = (color, text, cls) =>
      `<b class="tsknob${cls ? ' ' + cls : ''}" style="background:${color};` +
      `color:${textColorOn(color)}">${escapeHtml(text)}</b>`;
    // The lead's knob is the LEADING side's colour, so it says whose lead it
    // is as well as how big — the number alone is a bare margin that could
    // belong to either end. A dead heat has no leader to name and takes the
    // neutral knob instead, which is what BAR does with it too.
    const leadColor = a === b ? TS_TIE_KNOB : (a > b ? sides[0].color : sides[1].color);
    return `<div class="tsrow" title="${escapeHtml(tip + ' — ' + label)}">` +
      `<span class="tslabel">${escapeHtml(label)}</span>` +
      '<span class="tsbar">' +
      knob(sides[0].color, fmtStat(a)) +
      bar(0, fa) +
      knob(leadColor, tsLead(a, b), 'tslead') +
      bar(1, 1 - fa) +
      knob(sides[1].color, fmtStat(b)) +
      '</span></div>';
  }).join('') +
    `<button type="button" class="tsmore" aria-expanded="${metricsOpen}">` +
    '<svg class="tri" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 2.5 H8.5 L5 8 Z"/></svg>' +
    `${metricsOpen ? 'Fewer metrics' : 'All metrics'}</button>`;
  root.querySelector('.tsmore').onclick = () => { metricsOpen = !metricsOpen; renderTeamStats(fr, playing); };
  root.style.display = '';
}

// sideColorName is the plain English name of a colour's hue ("Blue", "Red"),
// the way players call a side by its colour. It is the summary's colorName
// (src/summary/model.ts) repeated, because app.js imports nothing — the two
// must agree, or one game's sides go by different names on its two tabs.
function sideColorName(css) {
  const [r, g, b] = cssToTint(css);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2, d = max - min;
  const sat = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (sat < 0.2 || d < 0.08) return l > 0.75 ? 'White' : l < 0.2 ? 'Black' : 'Grey';
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue < 15 || hue >= 345) return 'Red';
  if (hue < 40) return 'Orange';
  if (hue < 70) return 'Yellow';
  if (hue < 160) return 'Green';
  if (hue < 195) return 'Cyan';
  if (hue < 260) return 'Blue';
  if (hue < 295) return 'Purple';
  return 'Pink';
}

// sideNames labels each side by its leader's colour — "Blue team" — or "Team N"
// where two sides would share a name, which is the summary's sideName rule.
// `colors` is one css colour per side, in side order.
function sideNames(colors) {
  const names = colors.map(sideColorName);
  return names.map((n, i) => names.indexOf(n) !== names.lastIndexOf(n) ? `Team ${i + 1}` : `${n} team`);
}

// renderReplayTitle fills the header for a replay: the map as its title, then
// the game's size, when it started and the game build, shortened from "Beyond
// All Reason test-…" to "BAR test-…". The game id is the URL's already, and
// the title's tooltip.
function renderReplayTitle() {
  const el = document.getElementById('subtitle');
  const allyOf = {};
  (data.teams || []).forEach(t => { allyOf[t.team] = t.ally; });
  const perAlly = new Map();
  for (const p of data.players || []) {
    if (p.spec || allyOf[p.team] === undefined) continue;
    perAlly.set(allyOf[p.team], (perAlly.get(allyOf[p.team]) || 0) + 1);
  }
  const spec = perAlly.size > 1 ? [...perAlly.keys()].sort((a, b) => a - b).map(a => perAlly.get(a)).join('v') : null;
  const build = (data.gameVersion || '').replace(/^Beyond All Reason\s*/, 'BAR ');
  const facts = [sizeLabel(spec), data.startUnix ? fmtDate(data.startUnix) : null, build || null];
  el.innerHTML = `<b class="maptitle">${escapeHtml(data.mapName || data.gameId || 'Replay')}</b>` +
    `<span class="facts">${facts.filter(Boolean).map(escapeHtml).join(' · ')}</span>`;
  el.title = data.gameId ? 'Game ' + data.gameId : '';
  document.getElementById('mapbacktitle').textContent = data.mapName || 'Replays';
}

// collapsedAllies: the sides whose players are folded under their side row
// (a click on the side's name toggles it; every side starts open). Kept per
// page, not per replay: a reader who folded the side they are not watching
// wants it folded on the next replay too.
const collapsedAllies = new Set();

// The player table: every player of the game in ONE table, side after side,
// under one header row — PLAYER, OS, METAL, ENERGY — so each column lines up
// down the whole game rather than within a side; that alignment is the point
// of putting both sides in one panel. Each side opens with a row of its own in
// its leader's colour (name, players, summed OS); clicking its name folds the
// side's players away and the row carries the side's totals instead. Within a
// side, players sort by skill. Economy comes from the current frame's per-team
// resources (a player controls one team).
//
// The OS column is OS only until the game starts. From the first sampled frame
// on it is the player's STORED METAL — one number, the metal sitting unspent,
// which is what players asked to see (banking is a mistake worth spotting) and
// OS is fixed for the whole game anyway; it stays in the name's tooltip.
//
// Clicking a player's name WATCHES them (setWatched): one player at a time, the
// row tinted in their colour, their selection and orders drawn on the map.
// The clicks are delegated from #players (initPlayerTable), since the table is
// rebuilt on every frame change.
function renderPlayers() {
  const root = document.getElementById('players');
  root.innerHTML = '';
  const players = data.players || [];
  const fr = dispIdx >= 0 ? data.frames[dispIdx] : null;
  const res = resourcesByTeam(fr ? fr.f : -1);
  const playing = players.filter(p => !p.spec);
  // The comparison rows sit above this table and describe the same two
  // groups, so they are rendered from the same roster and the same frame.
  renderTeamStats(fr, playing);
  if (!playing.length) {
    root.innerHTML = '<div class="hint">no player roster in this capture</div>';
    return;
  }
  const allyOf = {};
  (data.teams || []).forEach(t => { allyOf[t.team] = t.ally; });
  // Stored metal from the first sampled frame of the game; OS before it, and
  // whenever this frame has no economy reading to show.
  const stored = !!fr && fr.f > 0 && playing.some(p => res[p.team]);

  // The meters scale among the rows that exist, so the peak is taken over
  // exactly the teams below and no others (see incomePeaks: the records also
  // carry Gaia/scavengers, on an infinite economy).
  const peaks = incomePeaks(fr ? fr.f : -1, new Set(playing.map(p => p.team)));

  // Group by ally; within an ally sort by skill (desc), then team.
  playing.sort((a, b) =>
    (allyOf[a.team] ?? 999) - (allyOf[b.team] ?? 999) ||
    (b.skill || 0) - (a.skill || 0) ||
    a.team - b.team);
  const groups = [];
  for (const p of playing) {
    const ally = allyOf[p.team];
    const g = groups[groups.length - 1];
    if (g && g.ally === ally) g.players.push(p);
    else groups.push({ ally, players: [p] });
  }
  // A side is coloured by its lowest-numbered team, BAR's captain of it —
  // the same choice the comparison rows make.
  const colors = groups.map(g => teamColor[Math.min(...g.players.map(p => p.team))] || '#c7d0d9');
  const names = sideNames(colors);

  const head = document.createElement('div');
  head.className = 'pcols';
  // The same two halves as a player row (.phead, .pres), so every header
  // sits over its column whatever the widths turn out to be.
  const resTip = 'title="Income per second; hover a player for stock against storage"';
  head.innerHTML = '<div class="phead"><span class="pcname">Player</span>' +
    (stored ? '<span class="os" title="Metal in storage">Stored</span>' : '<span class="os" title="OpenSkill">OS</span>') +
    `</div><div class="pres"><span class="pcres" ${resTip}>Metal</span><span class="pcres" ${resTip}>Energy</span></div>`;
  root.appendChild(head);

  // A free-for-all is sides of one, where a side's row would only repeat its
  // player's; the side rows appear when some side is a team.
  const sideRows = groups.some(g => g.players.length > 1);
  groups.forEach((g, i) => {
    const group = document.createElement('div');
    group.className = 'pgroup';
    root.appendChild(group);
    const folded = sideRows && collapsedAllies.has(g.ally);
    if (!folded) for (const p of g.players) group.appendChild(playerRow(p, res[p.team], peaks, stored));
    if (!sideRows) return;
    const sum = key => g.players.reduce((s, p) => s + ((res[p.team] || {})[key] || 0), 0);
    const os = g.players.reduce((s, p) => s + (p.skill || 0), 0);
    const osCell = stored
      ? `<span class="os" title="Metal the side has in storage">${fmtNum(sum('metal'))}</span>`
      : `<span class="os" title="Summed OpenSkill">${os ? os.toFixed(1) : ''}</span>`;
    // Folded, the row stands for its players, so it carries their summed
    // income where their meters were.
    const inc = v => `<span class="pcres">${(v >= 0 ? '+' : '') + fmtNum(v)}/s</span>`;
    const side = document.createElement('div');
    side.className = 'pside' + (folded ? ' folded' : '');
    side.style.setProperty('--c', colors[i]);
    side.innerHTML =
      `<div class="phead"><button type="button" class="pcname sidetoggle" data-ally="${g.ally}" ` +
      `aria-expanded="${!folded}" title="${folded ? 'Show' : 'Hide'} this side's players">` +
      '<svg class="tri" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 2.5 H8.5 L5 8 Z"/></svg>' +
      `${escapeHtml(names[i])}<span class="pcount">${g.players.length}</span></button>${osCell}</div>` +
      '<div class="pres">' +
      (folded && stored ? `${inc(sum('mInc')).replace('pcres', 'pcres metal')}${inc(sum('eInc')).replace('pcres', 'pcres energy')}`
        : '<span class="pcres"></span><span class="pcres"></span>') +
      '</div>';
    group.prepend(side);
  });
}

function playerRow(p, r, peaks, stored) {
  const row = document.createElement('div');
  const watched = watchedPlayer === p.id;
  row.className = 'prow' + (watched ? ' watched' : '');
  const color = teamColor[p.team] || '#c7d0d9';
  row.style.setProperty('--c', color);
  const rank = rankBadge(p);
  const flag = `<span class="flag">${flagEmoji(p.country)}</span>`;
  const os = stored && r
    ? `<span class="os stored" title="Metal in storage: ${fmtNum(r.metal)} of ${fmtNum(r.mStore)}">${fmtNum(r.metal)}</span>`
    : `<span class="os">${p.skill ? p.skill.toFixed(1) : ''}</span>`;
  const state = watched && orders ? orders.state : '';
  const tip = p.name + (p.skill ? ` · OS ${p.skill.toFixed(1)}` : '') +
    (!watched ? ' · click to watch their selection and orders'
      : state === 'loading' ? ' · reading their orders from the demo…'
      : state === 'failed' ? ' · their orders could not be read (no demo for this game)'
      : ' · click to stop watching');
  if (state) row.classList.add('orders-' + state);
  let html =
    `<div class="phead">${rank}${flag}` +
    // Two meters on one line leave the name ~80px, so it ellipsizes often —
    // the title keeps the full name reachable.
    `<button type="button" class="pname" data-player="${p.id}" aria-pressed="${watched}" ` +
    `title="${escapeHtml(tip)}" style="color:${color}">` +
    `<svg class="eye" viewBox="0 0 16 10" aria-hidden="true"><path d="M1 5 C4 0.5 12 0.5 15 5 C12 9.5 4 9.5 1 5 Z"/><circle cx="8" cy="5" r="2.2"/></svg>` +
    `${escapeHtml(p.name)}</button>${os}</div>`;
  if (r) {
    html += '<div class="pres">' +
      resRow('metal', r.metal, r.mStore, r.mInc, peaks.m) +
      resRow('energy', r.energy, r.eStore, r.eInc, peaks.e) +
      '</div>';
  }
  row.innerHTML = html;
  return row;
}

// initPlayerTable wires the table's two clicks once: a side's name folds it,
// a player's name watches them.
function initPlayerTable() {
  document.getElementById('players').addEventListener('click', e => {
    const side = e.target.closest('.sidetoggle');
    if (side) {
      const ally = Number(side.dataset.ally);
      if (collapsedAllies.has(ally)) collapsedAllies.delete(ally); else collapsedAllies.add(ally);
      renderPlayers();
      return;
    }
    const name = e.target.closest('.pname[data-player]');
    if (name) {
      const id = Number(name.dataset.player);
      setWatched(watchedPlayer === id ? null : id);
    }
  });
}

// One resource line, holding BOTH readings of a resource in one slot: by default
// the per-second income over a bar as wide as that income is against `peak` (the
// largest any team sustained recently — see incomePeaks), so reading down the
// list ranks the economies without reading a single number; while the row is
// hovered, this player's current stock over their own storage cap, bar and
// number alike (`.prow:hover` in style.css swaps both halves together, so the
// bar never describes something the number doesn't). Banking-or-stalling is a
// real question, just not the one a player list is usually scanned for, which is
// why it costs a hover rather than the row's whole width.
function resRow(kind, cur, store, inc, peak) {
  const incFrac = peak > 0 ? Math.max(0, Math.min(1, inc / peak)) : 0;
  const storeFrac = store > 0 ? Math.max(0, Math.min(1, cur / store)) : 0;
  const incStr = (inc >= 0 ? '+' : '') + fmtNum(inc) + '/s';
  return `<div class="resrow ${kind}">` +
    '<span class="rmeter">' +
    `<i class="binc" style="width:${(incFrac * 100).toFixed(1)}%"></i>` +
    `<i class="bstore" style="width:${(storeFrac * 100).toFixed(1)}%"></i>` +
    `<b class="rinc">${incStr}</b>` +
    `<b class="rstore">${fmtNum(cur)}/${fmtNum(store)}</b>` +
    '</span></div>';
}

// ---- playback -------------------------------------------------------------
function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

// The heavy sidebar (the player list and its economy bars) only depends on the
// integer keyframe, so it refreshes when idx changes, not every animation tick.
function updateSidebar() {
  const fr = dispIdx >= 0 ? data.frames[dispIdx] : null;
  document.getElementById('s_time').textContent = fr ? fmtTime(fr.t) : '—';
  document.getElementById('s_frame').textContent = fr ? fr.f : '—';
  document.getElementById('s_units').textContent = fr ? fr.n : '—';
  renderPlayers();
}

let lastTimeText = null; // skip the label write when nothing changed: it runs
let lastSliderPos = -1;  // every animation tick and costs style/layout
function updateTimeLabel() {
  // Time derives from the index (uniform sampling), so the label tracks the
  // slider even before the frame has streamed in.
  const t = frameNumAt(idx) / 30 + renderFrac * secPerFrame;
  // The game clock; the total sits beside it (#timetotal, set once per
  // replay), and the sim frame is on the team card.
  const text = data.frameCount ? fmtTime(t) : '—';
  if (text !== lastTimeText) {
    lastTimeText = text;
    document.getElementById('timelabel').textContent = text;
  }
  // The thumb tracks the CONTINUOUS playhead, not the sample index. Writing the
  // index moved it once per SAMPLE — one wall-second apart at 1x, so the thumb
  // ticked along like a clock hand however smoothly everything else animated.
  // This does mean a DOM write per tick while playing, which the label above
  // still avoids; that is the price of the motion, on one small element.
  // Dragging is unaffected: the input handler rounds through go(), and this
  // writes the rounded position straight back, so a drag still lands on a whole
  // sample despite the slider's step="any".
  if (playPos !== lastSliderPos) {
    lastSliderPos = playPos;
    document.getElementById('slider').value = playPos;
  }
}

// resolveDisplay picks the frame to render for the current idx: the exact
// frame when its chunk has streamed in, else the chunk's keyframe (fetched
// cheaply while skimming), else whatever was shown last. Interpolation only
// runs on the exact frame.
function resolveDisplay() {
  if (!data || !data.frameCount) { dispIdx = -1; return; }
  const prev = dispIdx;
  if (data.frames[idx]) {
    dispIdx = idx;
  } else {
    const ks = chunkStartIdx[chunkOf(idx)];
    if (data.frames[ks]) dispIdx = ks;
    else if (!(prev >= 0 && data.frames[prev])) dispIdx = -1;
    renderFrac = 0; // no interpolation on a stand-in frame
  }
  noteFrameAdvance();
}

// Move the continuous playhead (in keyframe units). idx = floor(playPos) is the
// current sampled frame; renderFrac is the fraction into the interval to the next
// one, which the draw helpers (ux/uz) use to interpolate unit movement.
// Deciding WHAT to fetch is the caller's job: the play loop streams full
// chunks ahead, scrubbing skims keyframes — setPlayhead itself must stay
// fetch-free because it runs on every animation tick and slider move.
// The sidebar rebuild (innerHTML for players/teams/events) is throttled while
// playing: at 16x+ speed the keyframe changes many times a second, and
// rebuilding that DOM each time caused parse/style/layout work that competed
// with the draw for the frame budget. Paused/scrubbing updates stay immediate.
const SIDEBAR_MIN_MS = 200;
let sidebarAt = 0;        // performance.now() of the last rebuild
let sidebarStale = false; // a throttled-away update is pending
function maybeUpdateSidebar(force) {
  const now = performance.now();
  if (!force && playRAF && now - sidebarAt < SIDEBAR_MIN_MS) { sidebarStale = true; return; }
  sidebarAt = now;
  sidebarStale = false;
  updateSidebar();
}

function setPlayhead(pos, forceSidebar) {
  const last = data.frameCount - 1;
  playPos = Math.max(0, Math.min(last, pos));
  const newIdx = Math.floor(playPos + 1e-6);
  renderFrac = Math.max(0, playPos - newIdx);
  const changed = newIdx !== idx || forceSidebar;
  idx = newIdx;
  resolveDisplay();
  if (changed) { maybeUpdateSidebar(forceSidebar); buildNextPosMap(); updateChat(frameNumAt(idx)); }
  updateTimeLabel();
  if (clip && data) updateClipBar();
  draw();
}

function show() { setPlayhead(idx, true); } // full refresh at the current keyframe

// Jump to a whole keyframe (stepping / scrubbing): no interpolation. The
// chunk's keyframe is (almost always) already decoded from the .keys stream,
// so the map keeps up with the slider; the chunk's delta fetch starts once
// the user dwells.
function go(i) {
  scrub(Math.round(i));
}

// scrub is go at a fractional position (the clip's slider): the units are
// interpolated to it exactly as during playback.
function scrub(pos) {
  const target = Math.floor(pos + 1e-6);
  if (data && !data.frames[target]) {
    clearTimeout(scrubTimer);
    scrubTimer = setTimeout(() => {
      const c = chunkOf(idx);
      ensureChunk(c, { urgent: true });
      ensureChunk(c + 1);
    }, 250);
  }
  setPlayhead(pos, true);
}

function stopPlay() {
  if (playRAF) { cancelAnimationFrame(playRAF); playRAF = null; }
  setPlayButton(false);
  document.getElementById('clipplay').textContent = '▶';
  // Flush a sidebar update the playback throttle skipped, so the panel matches
  // the frame the playhead stopped on.
  if (sidebarStale && data) maybeUpdateSidebar(true);
}
function startPlay() {
  if (!data || data.frameCount < 2) return;
  const last = data.frameCount - 1;
  if (playPos >= last) setPlayhead(0, true); // restart from the beginning at the end
  // A finished clip plays again from its start.
  if (clip && frameNumAt(idx) >= clip.f1) go(idxForFrame(clip.start));
  playLastTs = 0;
  setPlayButton(true);
  document.getElementById('clipplay').textContent = '⏸';
  const tick = (ts) => {
    if (!playLastTs) playLastTs = ts;
    // Clamp large gaps (e.g. the tab was backgrounded) so we don't jump.
    const dtReal = Math.min(0.1, (ts - playLastTs) / 1000);
    playLastTs = ts;
    const speed = +document.getElementById(clip ? 'clipspeed' : 'speed').value || 1;
    // 1x = real time: 1 game-second per second. Advance in keyframe units.
    const next = playPos + (dtReal * speed) / secPerFrame;
    if (next >= last) { setPlayhead(last, false); stopPlay(); return; }
    // A clip stops at its end, where the moment it was opened for is over.
    if (clip && frameNumAt(Math.floor(next)) >= clip.f1) { setPlayhead(next, false); stopPlay(); return; }
    // Keep the pipeline primed: the playhead's chunk plus the next one (the
    // higher the speed, the sooner the boundary arrives — c+1 covers both
    // interpolation and continued playback).
    const c = chunkOf(Math.floor(next));
    ensureChunk(c, { urgent: true });
    ensureChunk(c + 1);
    if (!data.frames[Math.floor(next)]) {
      // The next frame hasn't streamed in yet: hold position (buffering) and
      // keep ticking — playback resumes the moment the chunk decodes.
      playLastTs = ts;
      setPlayhead(playPos, false);
    } else {
      setPlayhead(next, false);
    }
    playRAF = requestAnimationFrame(tick);
  };
  playRAF = requestAnimationFrame(tick);
}
function togglePlay() { playRAF ? stopPlay() : startPlay(); }

// The strip's play button is an icon (both are in the markup; the class picks
// one), so its label is what says which it will do.
function setPlayButton(playing) {
  const b = document.getElementById('play');
  b.classList.toggle('playing', playing);
  b.setAttribute('aria-label', playing ? 'Pause (space)' : 'Play (space)');
}

// ---- input ----------------------------------------------------------------
// Panning is a drag with the LEFT or MIDDLE mouse button, or one finger on a
// touch screen. Zooming is the wheel — which on a touchpad is a two-finger
// swipe, and Ctrl+wheel is the touchpad's pinch — or two fingers pinching on
// a touch screen, which also pan with their midpoint. Pointer events carry
// mouse, pen and touch alike; `pointers` holds the ones down on the map.
const pointers = new Map(); // pointerId -> {x, y} in canvas px
let pinch = null;           // {d, wx, wz, scale}: the two-finger gesture's start

function canvasXY(e) {
  const r = cv.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

// zoomAt scales the view by `factor` keeping the world point under (mx, my)
// where it is.
function zoomAt(mx, my, factor) {
  const [wx, wz] = s2w(mx, my);
  scale = Math.max(0.01, Math.min(40, scale * factor));
  center.x = wx - (mx - viewW / 2) / scale;
  center.z = wz - (my - viewH / 2) / scale;
  draw();
}

// startDrag (re)anchors a one-pointer pan at a canvas point.
function startDrag(p) {
  drag = { cx: p.x, cy: p.y, wx: center.x, wz: center.z };
  cv.style.cursor = 'grabbing';
}

function startPinch() {
  const [a, b] = [...pointers.values()];
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const [wx, wz] = s2w(mx, my);
  pinch = { d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), wx, wz, scale };
  drag = null;
}

cv.addEventListener('pointerdown', e => {
  if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
  e.preventDefault(); // no text selection, no middle-click autoscroll
  cv.setPointerCapture(e.pointerId);
  const p = canvasXY(e);
  pointers.set(e.pointerId, p);
  if (pointers.size === 1) startDrag(p);
  else if (pointers.size === 2) startPinch();
});
cv.addEventListener('pointermove', e => {
  const p = canvasXY(e);
  if (e.pointerType === 'mouse') mouse = p;
  if (!pointers.has(e.pointerId)) { updateTooltip(); return; }
  pointers.set(e.pointerId, p);
  if (pinch && pointers.size >= 2) {
    // Two fingers: the gap between them sets the zoom, their midpoint
    // carries the world point it started on.
    const [a, b] = [...pointers.values()];
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    scale = Math.max(0.01, Math.min(40, pinch.scale * Math.hypot(a.x - b.x, a.y - b.y) / pinch.d));
    center.x = pinch.wx - (mx - viewW / 2) / scale;
    center.z = pinch.wz - (my - viewH / 2) / scale;
    draw();
  } else if (drag) {
    center.x = drag.wx - (p.x - drag.cx) / scale;
    center.z = drag.wz - (p.y - drag.cy) / scale;
    draw();
  }
});
function endPointer(e) {
  if (!pointers.delete(e.pointerId)) return;
  if (pointers.size === 1) {
    // One finger left of a pinch: carry on panning from where it is.
    pinch = null;
    startDrag([...pointers.values()][0]);
    return;
  }
  if (pointers.size) return;
  pinch = null;
  drag = null;
  cv.style.cursor = '';
  updateTooltip();
}
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', endPointer);
cv.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') { mouse = null; updateTooltip(); } });
// Middle-click also fires auxclick; swallow it so nothing else reacts.
cv.addEventListener('auxclick', e => { if (e.button === 1) e.preventDefault(); });

// WHEEL_ZOOM: zoom per pixel of wheel travel. A mouse notch is ~100 px, so a
// notch is the 1.15x step this used to take per event whatever the event —
// which a touchpad, sending dozens of small events per swipe, turned into a
// zoom far too fast to control. Scaling by the travel makes both feel the
// same. A pinch on a touchpad arrives as Ctrl+wheel with small deltas, and
// gets its own, larger rate so a pinch is not sluggish.
const WHEEL_ZOOM = 0.0014;
const PINCH_ZOOM = 0.01;
cv.addEventListener('wheel', e => {
  e.preventDefault();
  const p = canvasXY(e);
  // Firefox can report LINES (deltaMode 1) or pages (2) rather than pixels.
  const px = e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? viewH : 1);
  const factor = Math.exp(-px * (e.ctrlKey ? PINCH_ZOOM : WHEEL_ZOOM));
  zoomAt(p.x, p.y, Math.max(0.5, Math.min(2, factor)));
}, { passive: false });

document.getElementById('prev').onclick = () => { stopPlay(); go(idx - 1); };
document.getElementById('next').onclick = () => { stopPlay(); go(idx + 1); };
document.getElementById('play').onclick = togglePlay;
// Speed is read live inside the play loop, so a change takes effect immediately.
document.getElementById('speed').onchange = () => {};
document.getElementById('slider').oninput = e => { stopPlay(); go(+e.target.value); };
document.getElementById('togglebubbles').onchange = e => {
  showBubbles = e.target.checked;
  scheduleDraw(); // the overlay is only repainted on a draw; force one now
};
document.getElementById('toggleorders').onchange = e => {
  showOrders = e.target.checked;
  scheduleDraw();
};
document.getElementById('togglehp').onchange = e => {
  showHealthBars = e.target.checked;
  scheduleDraw(); // same overlay, same reason
};
document.getElementById('toggleshields').onchange = e => {
  showShields = e.target.checked; // fx-shields.js
  scheduleDraw();
};
document.getElementById('togglefx').onchange = e => {
  showEffects = e.target.checked;
  if (showEffects && data && currentFile) loadEffects(currentFile, loadGen); // fetched on first use
  scheduleDraw(); // same overlay, same reason
};

// The map's Layers popover: the button opens it, and a press anywhere else
// or Escape closes it again.
function setLayersOpen(open) {
  document.getElementById('layerspanel').hidden = !open;
  document.getElementById('layersbtn').setAttribute('aria-expanded', String(open));
}
document.getElementById('layersbtn').onclick = () =>
  setLayersOpen(document.getElementById('layerspanel').hidden);
document.addEventListener('pointerdown', e => {
  if (!document.getElementById('layers').contains(e.target)) setLayersOpen(false);
});
window.addEventListener('keydown', e => {
  if (e.target.tagName === 'SELECT') return;
  // The clip player over the summary: Escape closes it, space plays (a
  // focused button already answers space with a click of its own).
  if (clip) {
    if (e.key === 'Escape') dismissClip();
    else if (e.key === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); togglePlay(); }
    return;
  }
  // The Summary tab hides the playback, and the landing page has none; their
  // keys are the page's own.
  if (!data || document.body.classList.contains('summary-tab') ||
      document.body.classList.contains('home')) return;
  if (e.key === 'Escape') setLayersOpen(false);
  // A field answers its own keys (the Layers checkboxes take space, a text
  // box takes Home and End).
  if (e.target.tagName === 'TEXTAREA' || (e.target.tagName === 'INPUT' && e.target.type !== 'range')) return;
  // A FOCUSED slider would step natively on top of this, and since it carries
  // step="any" (so the thumb can glide between samples during playback) the
  // browser's own arrow step is a hundredth of the whole timeline rather than
  // one frame. Suppressing it there leaves one frame per press, from here.
  const onSlider = e.target.id === 'slider';
  if (e.key === 'ArrowLeft') { stopPlay(); go(idx - 1); if (onSlider) e.preventDefault(); }
  else if (e.key === 'ArrowRight') { stopPlay(); go(idx + 1); if (onSlider) e.preventDefault(); }
  // The strip has no first/last buttons; the slider's ends and these keys do it.
  else if (e.key === 'Home') { stopPlay(); go(0); e.preventDefault(); }
  else if (e.key === 'End') { stopPlay(); go(data.frameCount - 1); e.preventDefault(); }
  else if (e.key === ' ') { e.preventDefault(); togglePlay(); }
});

// ---- loading --------------------------------------------------------------
function setEmpty(msg) {
  emptyEl.style.display = msg ? 'flex' : 'none';
  emptyEl.textContent = msg || '';
}

// ---- "not simulated yet" ---------------------------------------------------
// A /replays/<gameId> link to a game nothing is published for — most often a
// game that was played but never re-simulated. Instead of the bucket's 404
// page, say so and offer to queue the re-simulation: the open POST
// /api/resim/request (app.ts), capped server-side by how many such requests
// may wait at once. A game already queued answers with that job, so the
// button doubles as "follow the run". Once the job reports done, the replay
// loads in place.
function showNotSimulated(id, row) {
  // Nothing to play: the playback strip, the game card, the Layers button
  // and the Replay/Summary sub menu all describe a replay that is not there.
  document.body.classList.add('no-replay');
  document.body.classList.remove('summary-tab'); // a ?tab=summary link too
  const gameId = /^[0-9a-f]{32}$/.test(id) ? id : null;
  emptyEl.textContent = '';
  emptyEl.style.display = 'flex';
  const box = document.createElement('div');
  box.className = 'notsim';
  const h = document.createElement('h2');
  const p = document.createElement('p');
  box.append(h, p);
  emptyEl.appendChild(box);
  if (!gameId) {
    h.textContent = 'No such replay';
    p.textContent = 'Check the link.';
    return;
  }
  const busy = row && row.placeholder && row.processing;
  h.textContent = 'Not simulated yet';
  p.textContent = busy ? 'It is being simulated right now.' : 'Request it and it joins the replay queue.';
  const btn = document.createElement('button');
  btn.className = 'notsim-go';
  const status = document.createElement('p');
  status.className = 'notsim-status';
  btn.textContent = busy ? 'Follow progress' : 'Request replay';
  box.append(btn, status);
  const say = (text, cls) => { status.textContent = text || ''; status.className = 'notsim-status' + (cls ? ' ' + cls : ''); };
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    say('requesting…');
    let r, resp;
    try {
      r = await fetch('/api/resim/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gameId }),
      });
      resp = await r.json().catch(() => ({}));
    } catch (err) {
      btn.disabled = false;
      say('The request did not go through: ' + (err.message || err), 'error');
      return;
    }
    if (r.status === 404 && resp.status !== 'unknown') {
      say('This site does not take re-simulation requests.', 'error');
      return;
    }
    if (!r.ok) {
      if (r.status === 429 || r.status >= 500) btn.disabled = false;
      say(resp.status === 'unknown'
        ? 'BAR has no record of this game, so there is nothing to simulate.'
        : (resp.error ? resp.error[0].toUpperCase() + resp.error.slice(1) + '.' : `The request was refused (HTTP ${r.status}).`), 'error');
      return;
    }
    if (resp.status === 'published') { loadReplay(id); return; }
    if (resp.status === 'disabled') {
      say('This game’s simulation has been put on hold by an admin.', 'error');
      return;
    }
    btn.style.display = 'none';
    p.style.display = 'none';
    say(resp.status === 'duplicate' ? 'Already queued. It opens here when ready.' : 'Queued. It opens here when ready.', 'ok');
    const gen = loadGen;
    pollJob(resp.job, gameId, (text, cls) => { if (gen === loadGen) say(text, cls); }, {
      slowIntervalMs: 30_000,
      stop: () => gen !== loadGen,
      waiting: 'Queued. It opens here when ready.',
      processing: (j) => 'Simulating' + (j.progress ? ': ' + progressText(j.progress) : '…'),
      onDone: () => { if (gen === loadGen) loadReplay(id); },
    });
  });
}

async function loadReplay(id) {
  stopPlay();
  document.body.classList.remove('no-replay');
  setEmpty('Loading…');
  // Invalidate any in-flight chunk fetches from the previous replay.
  loadGen++;
  const gen = loadGen;
  fetchQueue = [];
  inflight = 0;
  clearTimeout(scrubTimer);
  damageFlash.clear();
  ghostBuildings.clear();
  ghostIndex = new Map();
  marks = [];
  chatLines = [];
  chatBuilt = false;
  bubbleAnchor = new Map();
  bubbleExpiry = new Map();
  bubbleText = new Map();
  teamLastSeen = new Map();
  quietAnchor = null;
  flashSeenIdx = -1;
  currentRequest = id;
  // The shareable URL carries the BARE game id; the pieces are served under
  // the catalog row's current revision. Resolve before fetching anything.
  const file = await resolveReplayFile(id);
  if (gen !== loadGen) return; // another replay was opened while resolving
  currentFile = file;
  brpWhole = null;
  let head;
  resetSummary();
  applyReplayTab();
  try {
    // The .brp itself; a replay without one is an older bundle with a .brw.
    head = await loadBrpHead(file);
    if (!head && gen === loadGen) {
      const r = await fetch(dataURL('/replays/' + ridPath(file) + '.brw'));
      // Neither a .brp nor an older bundle: nothing is published under this
      // id. Not an error to print — the bucket's 404 page is a whole HTML
      // document — but the usual case of a game nobody has simulated yet.
      if (r.status === 404) throw Object.assign(new Error('not published'), { notPublished: true });
      if (!r.ok) throw new Error(await r.text());
      head = await decodeHead(await r.arrayBuffer());
    }
  } catch (err) {
    if (gen !== loadGen) return;
    data = null;
    if (err.notPublished) { showNotSimulated(id, resolvedRow); return; }
    setEmpty('Failed to load ' + file + ': ' + err.message);
    return;
  }
  if (gen !== loadGen) return;
  data = head;
  codecVer = data.codecVer || 4; // published v4 bundles keep playing
  data.chunks = data.chunks || [];
  data.frameCount = data.frameCount || 0;
  data.frames = new Array(data.frameCount); // sparse: filled as chunks stream in
  chunkStartIdx = [];
  chunkState = new Array(data.chunks.length).fill(0);
  keyFrames = new Array(data.chunks.length).fill(null);
  pendingDelta = new Array(data.chunks.length).fill(null);
  let acc = 0;
  for (const c of data.chunks) { chunkStartIdx.push(acc); acc += c.count; }
  if (!data.frameCount) {
    setEmpty('No frames in this capture (the widget may never have sampled — see the GPU/headless note in CLAUDE.md).');
    // Still render meta/teams so the sidebar isn't blank.
  } else {
    setEmpty('');
  }
  // The effects switch only means something for a capture that has effects.
  document.getElementById('fxlayer').style.display = data.fxAt ? '' : 'none';
  // ...and the shields switch for one with a shield generator among its defs.
  document.getElementById('shieldlayer').style.display = shieldDefTable() ? '' : 'none';
  buildDefTables();
  buildCommanderDefs();
  buildDestroyedIndex();
  applyTeamColors();
  watchedPlayer = null; // a watch is of one game's player
  orders = null;
  buildCommIndex();
  renderChat();      // after applyTeamColors: rows are coloured by the author's team
  renderChatFilter();
  lastTimeText = null;
  lastSliderPos = -1;
  secPerFrame = data.sampleEvery > 0 ? data.sampleEvery / 30 : 1;
  renderReplayTitle();
  initViewMark(data.gameId);   // best-effort, never blocks playback
  document.getElementById('slider').max = Math.max(0, data.frameCount - 1);
  document.getElementById('timetotal').textContent =
    data.frameCount ? ' / ' + fmtTime(frameNumAt(data.frameCount - 1) / 30) : '';
  resetStrip();
  idx = 0;
  playPos = 0;
  dispIdx = -1;
  // Pre-warm the icon set (only a few dozen distinct unit types per replay) so
  // they're ready on the first paint.
  Object.values(data.unitIcons || {}).forEach(info => getImage(info.p));
  loadMap(data.mapName, data.gameId);
  resize();      // sets canvas size
  fitView();     // fit map to viewport
  updateBuffBar();
  // Start streaming: the keys stream first (all keyframes — the whole
  // timeline becomes scrubbable within seconds), the playhead's delta chunk
  // in parallel, then the rest sequentially in the background.
  streamKeys(loadGen);
  ensureChunk(0, { urgent: true });
  ensureChunk(1);
  pumpBackground();
  loadResources(file, loadGen); // economy timeline for the player-list bars (async)
  if (showEffects) loadEffects(file, loadGen); // projectiles, beams, blasts (async)
  loadShields(file, loadGen); // shield charge (async; fx-shields.js)
  show();
  seekFromURL();
  if (clip) startClip(); // a clip was asked for while the replay loaded
  if (embedClip && parent !== window) parent.postMessage({ type: 'barreplay:ready' }, '*');
}

// The BAR maps API, through the worker's caching proxy (app.ts barProxy):
// /maps/<file> gives the map's extent, /maps/<file>/texture-mq.jpg is the
// terrain image drawn behind the units, and /replays/<gameId> the fallback
// that names a map's file. Fetched from api.bar-rts.com directly, none of it
// was browser-cacheable (no cache-control on the JSON, max-age=0 on the
// images), so every replay load downloaded its terrain again.
const MAP_API = '/api/bar';
// The API reports map width/height in map units; 1 map unit = 512 elmos.
const MAP_ELMOS_PER_UNIT = 512;

// mapFileGuess turns the capture's map name ("Supreme Isthmus v2.1") into the
// API's file-name form ("supreme_isthmus_v2.1").
//
// It is only a guess: the API keys maps on the *archive file name* the map's
// author uploaded, and that is not a function of the name in the startscript.
// It usually is the lowercased, underscored name (~85% of BAR's map list), but
// "Frozen_Ford_V2" keeps its capitals (`frozen_ford_v2` 404s), "Eye Of Horus
// 1.6" is stored as "Eye Of Horus_1.6" (spaces and all), and "Desolation v1" is
// just "desolation". resolveMapFile covers everything this can't spell.
function mapFileGuess(display) {
  return (display || '').trim().toLowerCase().replace(/ /g, '_');
}

// resolveMapFile returns the API's map record ({fileName,width,height,…}) for
// this replay, or null. It tries the cheap name guess first, and falls back to
// the map record embedded in the replay's own metadata (…/replays/<gameId>
// carries `Map`), which is authoritative — and also covers a capture with no
// map name at all (a `.brp` packed with `pack -no-demo`).
async function resolveMapFile(name, gameId) {
  const guess = mapFileGuess(name);
  if (guess) {
    const res = await fetch(MAP_API + '/maps/' + encodeURIComponent(guess));
    if (res.ok) return await res.json();
  }
  if (!gameId) return null;
  const res = await fetch(MAP_API + '/replays/' + encodeURIComponent(gameId));
  if (!res.ok) return null;
  return (await res.json()).Map || null;
}

// The high-res map images live only in the production bucket, so they are
// always read from its CDN hostname — also under `vite dev`, whose data origin
// is the local simulator bucket. Its CORS policy (r2-cors.json) lists the dev
// server's origins.
const HIGHRES_MAP_ORIGIN = DATA_BASE || 'https://cdn-bar.fogofwar.dev';

// highResMapFile names the BAR team's high-res image of a map in the bucket
// (maps/highres/, uploaded by cmd/upload-maps), or '' when it cannot be named.
// The files are "<map name, spaces as _>_<W>x<H>.png": the name exactly as the
// startscript spells it (R2 keys are case-sensitive, and it is the API's
// scriptName too), and the image's size, 4096 on the long side and the short
// side scaled to the map's aspect, rounded DOWN to a multiple of 4. Checked
// against all 124 uploaded files: every one the API knows matches. Nothing is
// asked to find it — the size comes from the map record loadMap already has —
// so a map with no image costs one cached 404 on the data origin.
function highResMapFile(name, mapUnitsW, mapUnitsH) {
  if (!name || !(mapUnitsW > 0) || !(mapUnitsH > 0)) return '';
  const long = Math.max(mapUnitsW, mapUnitsH);
  const side = (u) => u === long ? 4096 : Math.floor(Math.floor(4096 * u / long) / 4) * 4;
  return name.trim().replace(/ /g, '_') + '_' + side(mapUnitsW) + 'x' + side(mapUnitsH) + '.png';
}

// Fetch this replay's map extent + terrain texture straight from the BAR maps
// API, using the map name stored in the capture's meta. Best-effort: if the
// map is unknown or the API unreachable, the viewer just keeps the plain
// background (and falls back to unit bounds for the field extent).
//
// The API's texture (1-2 MB) is drawn first; when the bucket holds the
// high-res image of the map (highResMapFile, ~20 MB) it replaces that once it
// has downloaded, and a missing one simply leaves the API's texture in place.
async function loadMap(name, gameId) {
  const gen = loadGen; // ignore responses if the user switched replays mid-fetch
  mapW = mapH = 0;
  mapTex = null;
  mapCredit = name ? { name, author: '' } : null;
  mapTexGen++;
  let file = mapFileGuess(name);
  let hiRes = '';
  try {
    const info = await resolveMapFile(name, gameId);
    if (gen !== loadGen) return;
    if (info) {
      file = info.fileName || file;
      mapW = (info.width || 0) * MAP_ELMOS_PER_UNIT;
      mapH = (info.height || 0) * MAP_ELMOS_PER_UNIT;
      const mapName = info.scriptName || info.name || name;
      if (mapName) mapCredit = { name: mapName, author: info.author || '' };
      hiRes = highResMapFile(name || info.scriptName, info.width, info.height);
    }
  } catch (_) { /* offline/unknown: keep unit-bounds extent, still try the texture */ }
  if (gen !== loadGen || !file) return;
  let hiResShown = false;
  const img = new Image();
  img.crossOrigin = 'anonymous'; // the API sends CORS headers; keeps the canvas untainted
  img.onload = () => { if (gen !== loadGen || hiResShown) return; mapTex = img; mapTexGen++; draw(); };
  img.onerror = () => { /* no texture for this map: keep the plain background */ };
  img.src = MAP_API + '/maps/' + encodeURIComponent(file) + '/texture-mq.jpg';
  if (hiRes) {
    const hi = new Image();
    hi.crossOrigin = 'anonymous'; // the bucket's CORS policy allows the viewer's origins
    hi.onload = () => { if (gen !== loadGen) return; hiResShown = true; mapTex = hi; mapTexGen++; draw(); };
    hi.onerror = () => { /* no high-res image of this map: keep the API's texture */ };
    hi.src = HIGHRES_MAP_ORIGIN + '/maps/highres/' + encodeURIComponent(hiRes);
  }
  draw(); // reflect the (possibly updated) map extent immediately
}

// initCredits wires the menu's Credits entry to its dialog. The dialog's text
// is static (index.html) except for the line naming the open replay's map and
// who made it, filled in each time it opens. Closes on ✕, Escape (native) and
// a backdrop click, like the lavabalance preview.
function initCredits() {
  const dialog = document.getElementById('creditsdialog');
  const button = document.getElementById('railcredits');
  if (!dialog || !button) return;
  button.addEventListener('click', () => {
    const line = document.getElementById('creditsmap');
    const onReplay = document.body.classList.contains('replay-page');
    if (line && onReplay && mapCredit) {
      line.textContent = 'This replay: ' + mapCredit.name;
      if (mapCredit.author) {
        const who = document.createElement('span');
        who.className = 'who';
        who.textContent = ' by ' + mapCredit.author;
        line.append(who);
      }
      line.style.display = '';
    } else if (line) {
      line.style.display = 'none';
    }
    dialog.showModal();
  });
  document.getElementById('creditsclose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (ev) => { if (ev.target === dialog) dialog.close(); });
}

// Render-smoothness FPS monitor. Fully self-contained: when enabled (?debug, any value)
// it drops a small overlay in the top-left of the map and runs its own
// requestAnimationFrame loop, counting real browser animation frames (not sim
// frames). It shows frames drawn in the last full second and in the last 5
// seconds, each refreshed on every whole-second boundary, plus which shield look
// is drawn (fx-shields.js drops to the simple one when paints slow down) and the
// average interval between the paints that drew shields. Nothing else in the
// app references it — remove this one call and function to drop the feature.
function startFpsMonitor() {
  const el = document.createElement('div');
  el.id = 'fpsmon';
  el.style.cssText =
    'position:absolute;left:8px;top:8px;z-index:20;pointer-events:none;' +
    'background:var(--float);border:1px solid var(--line);border-radius:4px;' +
    'padding:3px 7px;font:11px/1.5 monospace;color:var(--muted);' +
    'font-variant-numeric:tabular-nums;white-space:pre;';
  (document.getElementById('left') || document.body).appendChild(el);

  let frames = 0;          // frames since the last whole-second boundary
  let secStart = null;     // timestamp of the current second window
  const last5 = [];        // per-second frame counts, most-recent-last (max 5)

  const tick = (ts) => {
    if (secStart === null) secStart = ts;
    frames++;
    if (ts - secStart >= 1000) {
      last5.push(frames);
      if (last5.length > 5) last5.shift();
      const fps5 = last5.reduce((a, b) => a + b, 0);
      const sh = window.__shieldStats;
      const shLine = sh && sh.n ? `\nshields ${sh.level ? 'simple' : 'full'}${sh.avgPaintMs ? ', ' + sh.avgPaintMs.toFixed(0) + ' ms/paint' : ''}` : '';
      el.textContent = `${frames} fps\n${fps5} / 5s${shLine}`;
      frames = 0;
      secStart = ts;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---- replay list / home view ----------------------------------------------
// The catalog: [{id, rid, startUnix, durationSec, map, gameSize, sizeBytes}],
// served by GET /api/replays (the worker's Durable Object table), filtered and
// paged on the server. It is the only listing: nothing walks the bucket to
// build one.
async function fetchReplayList() {
  const params = new URLSearchParams(filterQuery());
  // One row MORE than a page: whether it came back is the entire answer to
  // "is there a next page", and it costs no count query.
  params.set('limit', String(PAGE_SIZE + 1));
  params.set('offset', String(homePage * PAGE_SIZE));
  const r = await fetch('/api/replays?' + params.toString());
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const catalog = await r.json();
  const hasNext = catalog.length > PAGE_SIZE;
  return { rows: hasNext ? catalog.slice(0, PAGE_SIZE) : catalog, hasNext };
}

// ---- catalog filters -------------------------------------------------------
// The filter bar narrows GET /api/replays server-side (the Worker's catalog is
// SQLite, indexed on each of these), so the list stays honest as the archive
// grows past what a page can hold. The controls' state lives in the PAGE URL —
// a filtered list is then shareable and survives a refresh, and openReplay's
// replayHref carries it into a replay so the back button returns to the same
// filtered list.
//
// The bar is shown only once /api/replays/maps answers: a backend with no
// filtering behind its catalog (a plain static host) must not show one, since
// a filter bar that silently does nothing is worse than none. That one
// small request (a maintained list, cached a minute in the worker) is all the
// bar needs from the server — every other control is hardcoded here: the
// settings chips are a fixed vocabulary (SETTINGS_BADGES), the two ranges
// have fixed domains, the player and id fields are free text. The facets
// endpoint that used to feed them scanned the whole catalog per page load.
const FILTER_KEYS = ['from', 'to', 'map', 'minPlayers', 'maxPlayers', 'minDuration', 'maxDuration', 'id', 'player', 'settings'];
let knownMaps = [];

// filterQuery renders the active filters as a query string (empty when none
// are set). Read from the URL, so it is the same source the controls restore
// from and there is no second copy of the state to drift.
function filterQuery() {
  const cur = new URLSearchParams(location.search);
  const out = new URLSearchParams();
  for (const k of FILTER_KEYS) {
    const v = (cur.get(k) ?? '').trim();
    if (v) out.set(k, v);
  }
  return out.toString();
}

// setFilter writes one control's value into the URL without a history entry
// (filtering is not navigation — the back button should leave the list, not
// step through every keystroke) and reloads the list.
function setFilter(key, value) {
  const u = new URL(location.href);
  if (value === '' || value === null || value === undefined) u.searchParams.delete(key);
  else u.searchParams.set(key, value);
  history.replaceState(null, '', u);
  reloadList();
}

let reloadSeq = 0;
// The filters the replay list was last read with: a filter changed on the
// Games section (the bar is shared) leaves the list stale, and applyHomeTab
// re-reads it on the way back.
let listQuery = '';
// keepPage is for the pager itself; every other caller is a filter change,
// and staying on page 4 of a listing that just became something else would
// show an empty table for no visible reason.
async function reloadList(keepPage) {
  // The bar also filters the Games section (applyHomeTab moves it there),
  // whose listing is cursor-paged: a filter change starts it over.
  if (homeTab() === 'games') {
    gamesAfter = null; gamesNext = null; gamesBefore = 0; gamesTrail = [];
    listQuery = null; // the replay list is re-read when it is next shown
    refreshGames();
    return;
  }
  if (!keepPage) homePage = 0;
  listQuery = filterQuery();
  const seq = ++reloadSeq;
  try {
    const page = await fetchReplayList();
    if (seq !== reloadSeq) return; // a newer filter change already went out
    replayList = page.rows;
    homeHasNext = page.hasNext;
    homeDataLoaded = true;
    renderHome();
  } catch (err) {
    if (seq !== reloadSeq) return;
    homeDataLoaded = true;
    renderHome('Could not list replays: ' + err.message);
  }
}

/** Rows per page. The list is one screenful of a growing archive, not the
 * archive. */
const PAGE_SIZE = 50;
let homePage = 0;
let homeHasNext = false;

// goPage steps the listing. Bounded below at the first page; above, by
// homeHasNext — the pager cannot offer a page that was never shown to exist.
function goPage(delta) {
  const next = Math.max(0, homePage + delta);
  if (next === homePage || (delta > 0 && !homeHasNext)) return;
  homePage = next;
  reloadList(true);
  // Paging is a new screenful of rows: read it from the top, as with any
  // other page of results.
  window.scrollTo({ top: 0 });
}

// renderPager updates the Prev/Next controls above the table. It shows the
// RANGE, never a page count: counting the pages would mean counting the whole
// catalog on every listing, and "51–100" answers the only question the number
// was for — where am I.
function renderPager() {
  const box = document.getElementById('homepager');
  if (!box) return;
  const prev = document.getElementById('p_prev');
  const next = document.getElementById('p_next');
  const range = document.getElementById('p_range');
  const paged = homePage > 0 || homeHasNext;
  box.style.display = paged ? '' : 'none';
  if (!paged) return;
  prev.disabled = homePage === 0;
  next.disabled = !homeHasNext;
  prev.onclick = () => goPage(-1);
  next.onclick = () => goPage(1);
  const first = homePage * PAGE_SIZE + 1;
  range.textContent = replayList.length ? `${first}–${first + replayList.length - 1}` : '—';
}

// gameIdIn pulls a game id out of whatever was pasted into the id filter: the
// bare id, a link containing it, a log line. The rule is "the longest run of
// hex in there", which is what an id is among URL punctuation, and it falls
// back to the trimmed text so a half-typed prefix still filters (and so a
// paste of something that is not an id at all reaches the server, which says
// so — better than a silently empty list).
//
// Deliberately NOT the worker's parseGameId (src/worker/gameid.ts): that one
// insists on a whole 32-character id because it feeds an hour of engine time,
// where this only has to narrow a list.
function gameIdIn(raw) {
  const s = (raw ?? '').trim().toLowerCase();
  if (/^[0-9a-f]*$/.test(s)) return s;
  const runs = s.match(/[0-9a-f]{4,}/g);
  return runs ? runs.reduce((a, b) => (b.length >= a.length ? b : a)) : s;
}

// initFilters builds the bar and restores the controls from the URL. The one
// thing fetched is the map list (the combobox's choices, so every map offered
// matches at least one replay); a backend without the endpoint leaves the bar
// hidden.
async function initFilters() {
  try {
    const r = await fetch('/api/replays/maps');
    if (!r.ok) return;
    knownMaps = (await r.json()).maps || [];
  } catch (_) { return; }

  const box = document.getElementById('filters');
  const cur = new URLSearchParams(location.search);
  const el = (id) => document.getElementById(id);

  // Map: a combobox — an input over a datalist of the catalog's maps, so
  // typing part of a name shrinks the list to the maps containing it (the
  // browser's own substring matching does the shrinking). ?map= stays an
  // EXACT match server-side, so free text applies once it names one map: the
  // full name (case-insensitively, usually via a datalist pick, which fills
  // the input) or a fragment that only one map contains — "glitters" filters
  // without the pick. An ambiguous fragment changes nothing; the narrowing
  // datalist is what resolves it. Debounced like the player field: every
  // apply is a query.
  const mapIn = el('f_map');
  const mapList = document.getElementById('f_maps');
  mapList.innerHTML = '';
  knownMaps.forEach(m => {
    const o = document.createElement('option');
    o.value = m;
    mapList.appendChild(o);
  });
  mapIn.value = cur.get('map') ?? '';
  let mapTyping = null;
  mapIn.oninput = () => {
    clearTimeout(mapTyping);
    mapTyping = setTimeout(() => {
      const v = mapIn.value.trim().toLowerCase();
      if (v === '') { setFilter('map', ''); return; }
      const exact = knownMaps.find(m => m.toLowerCase() === v);
      const holding = knownMaps.filter(m => m.toLowerCase().includes(v));
      const pick = exact ?? (holding.length === 1 ? holding[0] : null);
      if (pick) setFilter('map', pick);
    }, 300);
  };
  // The datalist is the CATALOG's maps; the games mirror holds many more
  // (every map BAR played), so on the Games section a typed name the list
  // cannot resolve still applies, as typed, once it is committed (Enter or
  // leaving the field).
  mapIn.onchange = () => {
    if (homeTab() !== 'games') return;
    clearTimeout(mapTyping);
    const v = mapIn.value.trim();
    const exact = knownMaps.find(m => m.toLowerCase() === v.toLowerCase());
    setFilter('map', exact ?? v);
  };

  // Players: a range with two thumbs. Both bounds are one gesture — drag the
  // left thumb for the fewest, the right for the most — where the exact-count
  // select it replaced could only ever ask for one size at a time, so
  // "everything bigger than a duel" meant editing the URL by hand. The API
  // took min/max all along.
  initSizeRange(cur);
  // Duration is the same control over a fixed 0..1h domain — see
  // DURATION_MAX_SEC for why it is fixed and what its top end means.
  initDurationRange(cur);

  const from = el('f_from'), to = el('f_to');
  from.value = ymd(cur.get('from'));
  to.value = ymd(cur.get('to'));
  from.onchange = () => setFilter('from', from.value);
  to.onchange = () => setFilter('to', to.value);

  // Player: free text, matched as a prefix server-side. There is no
  // completion list behind it any more — the facets endpoint used to walk
  // every roster in the catalog to offer one, which cost far more than an
  // input box is worth.
  const player = el('f_player');
  player.value = cur.get('player') ?? '';
  // Typing filters on every keystroke, so debounce: each change is a query.
  let typing = null;
  player.oninput = () => {
    clearTimeout(typing);
    typing = setTimeout(() => setFilter('player', player.value.trim()), 300);
  };

  // Game id. Nobody types 32 hex characters, so this field exists to be
  // pasted into — and what gets pasted is as often a LINK (a gex or bar-rts
  // URL, a line out of a log) as the bare id. gameIdIn lifts the id out of
  // whatever arrives, so all of those work and the server still only ever
  // sees hex. Debounced like the others; a prefix is a valid filter, so it
  // narrows as the paste is trimmed by hand.
  const idIn = el('f_id');
  idIn.value = cur.get('id') ?? '';
  let idTyping = null;
  idIn.oninput = () => {
    clearTimeout(idTyping);
    idTyping = setTimeout(() => setFilter('id', gameIdIn(idIn.value)), 300);
  };

  // Settings chips: HARDCODED from the badge vocabulary rather than read off
  // the catalog — the set of flags a publish can record is fixed (the server
  // refuses anything else), so there is nothing to ask the server for. The
  // HIDDEN_SETTINGS flags are simply not in SETTINGS_BADGES: filtering by a
  // flag the list never shows would be filtering by something invisible.
  const chips = el('f_settings');
  chips.innerHTML = '';
  const active = new Set((cur.get('settings') ?? '').split(',').filter(Boolean));
  for (const [flag] of SETTINGS_BADGES) {
    const chip = document.createElement('span');
    chip.className = 'chip' + (active.has(flag) ? ' on' : '');
    chip.textContent = settingsLabel(flag);
    chip.onclick = () => {
      if (active.has(flag)) active.delete(flag); else active.add(flag);
      chip.classList.toggle('on');
      setFilter('settings', [...active].join(','));
    };
    chips.appendChild(chip);
  }

  el('f_clear').onclick = () => {
    const u = new URL(location.href);
    FILTER_KEYS.forEach(k => u.searchParams.delete(k));
    history.replaceState(null, '', u);
    initFilters();   // rebuild the controls from the now-empty URL
    reloadList();
  };


  box.style.display = '';
}

// initDualRange wires one two-thumb filter: two <input type=range> stacked
// over a single track, the left thumb writing `o.minParam` and the right
// `o.maxParam`. Both filters in the bar are this function; only the domain,
// the step and the wording differ.
//
// A thumb parked at its END writes NO param. That is what makes the full span
// "no filter" rather than a filter matching everything — it keeps a fresh
// visit's URL clean — and it is also what
// gives the duration filter its open top end: the max thumb at 1h simply
// stops restricting, so every longer game is included.
function initDualRange(o) {
  const box = document.getElementById(o.boxId);
  const rail = document.getElementById(o.railId);
  const smin = document.getElementById(o.minId);
  const smax = document.getElementById(o.maxId);
  const fill = document.getElementById(o.fillId);
  const out = document.getElementById(o.outId);
  if (!box || !rail || !smin || !smax) return;

  const lo = o.lo, hi = o.hi;
  // A slider needs somewhere to slide: an empty or single-valued domain means
  // there is nothing to choose, so the control is left out rather than shown
  // inert — the same reason the whole bar hides when the backend cannot
  // filter.
  box.style.display = hi > lo ? '' : 'none';
  if (hi <= lo) return;

  const bound = (raw, dflt) => {
    const n = parseInt(raw ?? '', 10);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  for (const inp of [smin, smax]) {
    inp.min = String(lo);
    inp.max = String(hi);
    inp.step = String(o.step);
  }
  smin.value = String(bound(o.cur.get(o.minParam), lo));
  smax.value = String(bound(o.cur.get(o.maxParam), hi));
  // A hand-edited URL can name a min above its max; the filter would then
  // match nothing while the thumbs looked crossed.
  if (+smin.value > +smax.value) smin.value = smax.value;

  const paint = () => {
    const a = +smin.value, b = +smax.value, span = hi - lo;
    fill.style.left = ((a - lo) / span) * 100 + '%';
    fill.style.right = ((hi - b) / span) * 100 + '%';
    // "any" is the mechanism speaking, not the wording: a span reaching both
    // ends writes no params at all, so it is not a filter and must not read
    // like one. Only the narrowed cases are the caller's to phrase.
    out.textContent = a === lo && b === hi ? 'any' : o.format(a, b);
    rail.classList.toggle('narrowed', !(a === lo && b === hi));
  };

  let timer = null;
  let applied = smin.value + '-' + smax.value;
  const apply = () => {
    clearTimeout(timer);
    timer = null;
    const key = smin.value + '-' + smax.value;
    // A drag ends with a change event after the debounce has already sent the
    // same bounds; without this that lands as a second identical query.
    if (key === applied) return;
    applied = key;
    const a = +smin.value, b = +smax.value;
    const u = new URL(location.href);
    if (a > lo) u.searchParams.set(o.minParam, String(a)); else u.searchParams.delete(o.minParam);
    if (b < hi) u.searchParams.set(o.maxParam, String(b)); else u.searchParams.delete(o.maxParam);
    history.replaceState(null, '', u);
    reloadList();
  };
  // Dragging fires input continuously, and each apply is a query: paint every
  // frame, ask the server on a pause. `change` (drag end, keyboard commit)
  // skips the wait.
  const nudge = () => {
    clearTimeout(timer);
    timer = setTimeout(apply, 250);
  };
  smin.oninput = () => {
    if (+smin.value > +smax.value) smin.value = smax.value;  // thumbs push, never cross
    paint();
    nudge();
  };
  smax.oninput = () => {
    if (+smax.value < +smin.value) smax.value = smin.value;
    paint();
    nudge();
  };
  smin.onchange = smax.onchange = apply;

  // The two inputs are full-width and stacked, so which thumb a press grabs is
  // decided by paint order, not by which one the pointer is nearest. Hit
  // testing happens before the press is dispatched, so the layering has to be
  // settled on HOVER: the nearer thumb goes on top — and when the two sit on
  // the same value, where they overlap exactly, the side of them the pointer
  // is on says which one is meant. A touch has no hover, so it settles the
  // layering for the NEXT press; the keyboard moves either thumb regardless.
  const priority = (clientX) => {
    const r = rail.getBoundingClientRect();
    if (!r.width) return;
    const at = lo + ((clientX - r.left) / r.width) * (hi - lo);
    const a = +smin.value, b = +smax.value;
    const wantMin = a === b ? at < a : Math.abs(at - a) <= Math.abs(at - b);
    smin.style.zIndex = wantMin ? '4' : '3';
    smax.style.zIndex = wantMin ? '3' : '4';
  };
  rail.onpointermove = (ev) => { if (ev.buttons === 0) priority(ev.clientX); };
  rail.onpointerdown = (ev) => priority(ev.clientX);

  paint();
}

/** The player-count filter's domain. Hardcoded, like the duration's: it used
 * to span the distinct sizes the catalog held (a facet computed server-side
 * per page load), but 2..32 covers every game BAR runs, and a thumb parked at
 * an end writes no bound at all — so the top end is open ("16+") and nothing
 * larger is ever cut off. */
const PLAYERS_MIN = 2;
const PLAYERS_MAX = 32;

// initSizeRange is the Players filter: a fixed 2..32 range, step 1, because
// the server's >= / <= do not care which counts in between any game has.
function initSizeRange(cur) {
  initDualRange({
    boxId: 'f_sizefilter', railId: 'f_sizerange', minId: 'f_smin', maxId: 'f_smax',
    fillId: 'f_sizefill', outId: 'f_sizeout',
    lo: PLAYERS_MIN, hi: PLAYERS_MAX,
    step: 1, minParam: 'minPlayers', maxParam: 'maxPlayers', cur,
    // The top end reads "16+" rather than "16–32": the max thumb parked at
    // the end writes no bound, so bigger games are included, not capped.
    format: (a, b) => (b === PLAYERS_MAX ? `${a}+` : a === b ? String(a) : `${a}–${b}`),
  });
}

/** The duration filter's top end, in seconds. Game length is continuous, and
 * a domain drawn from the catalog's longest game would put most of the track
 * past where anyone wants to point. An hour covers all but the outliers, and
 * the top thumb there means "and longer" — it writes no bound at all, so
 * nothing is cut off; see initDualRange. */
const DURATION_MAX_SEC = 3600;

// initDurationRange is the Duration filter: 0 to DURATION_MAX_SEC in minutes.
function initDurationRange(cur) {
  const mins = (s) => (s === DURATION_MAX_SEC ? '1h' : `${Math.round(s / 60)}m`);
  initDualRange({
    boxId: 'f_durfilter', railId: 'f_durrange', minId: 'f_dmin', maxId: 'f_dmax',
    fillId: 'f_durfill', outId: 'f_durout',
    lo: 0, hi: DURATION_MAX_SEC, step: 60,
    minParam: 'minDuration', maxParam: 'maxDuration', cur,
    // The top end reads "20m+" rather than "20m–1h", because that is what it
    // filters: a game of any length at all, as long as it ran 20 minutes.
    format: (a, b) => (b === DURATION_MAX_SEC ? `${mins(a)}+` : a === 0 ? `≤${mins(b)}` : `${mins(a)}–${mins(b)}`),
  });
}

// ymd renders a filter date for an <input type=date>: the URL value when it is
// already YYYY-MM-DD, else nothing. An unfiltered visit's inputs stay empty on
// purpose — prefilling them with anything would make every visit look
// filtered.
function ymd(urlValue) {
  const v = (urlValue ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  if (/^\d+$/.test(v)) return new Date(Number(v) * 1000).toISOString().slice(0, 10);
  return '';
}

// settingsLabel is the badge text for a settings flag, so a chip and the row
// badge it matches read the same.
function settingsLabel(flag) {
  const known = SETTINGS_BADGES.find(b => b[0] === flag);
  return known ? known[1] : flag;
}

// urlId is the id a replay's pieces are actually served under: the catalog
// row's current revision when it has one, the bare id otherwise.
function urlId(e) {
  return e.rid || e.id;
}

// knownReplayURL says whether a ?replay= value is worth loading: a listed
// replay, or any <gameId>-<8 hex> revision of a cataloged game — superseded
// revisions are hidden from the list but never deleted, so an old shared
// link keeps playing.
//
// replayList is no longer the whole catalog — it is what the current FILTERS
// matched —
// so a miss here is not evidence that the replay does not exist. A well-formed
// id is therefore worth trying on its own: loadReplay fetches one head and
// reports a real failure if the bytes are not there, which beats silently
// dropping the visitor on the list with no explanation.
function knownReplayURL(wanted) {
  if (replayList.some(e => e.id === wanted || e.rid === wanted)) return true;
  const m = /^(?:[^/]+\/)?(.+?)(?:-[0-9a-f]{8})?$/.exec(wanted);
  if (m && replayList.some(e => e.id === m[1])) return true;
  return /^(?:(?:\d{4}-(?:0[1-9]|1[0-2])|undated)\/)?[A-Za-z0-9_-]{1,128}$/.test(wanted);
}

// resolveReplayFile maps a ?replay= value to the id the pieces are actually
// SERVED under. Shareable links carry the bare game id, but a revisioned
// publish stores its files at <gameId>-<8 hex> and only the catalog row's rid
// says which revision is current — so a bare id must be resolved before
// anything is fetched. The loaded listing answers for free (a list click);
// a direct link asks the catalog for the one row (?id= is an indexed lookup).
// Everything else — an explicit revision id (an alt-upload link, an old
// shared URL), an unrevisioned file, a catalog miss — comes
// back unchanged and the head fetch is the arbiter, exactly as before.
// The catalog row resolveReplayFile last fetched for a bare id, or null: the
// "not simulated yet" page reads a placeholder's processing state off it.
let resolvedRow = null;

async function resolveReplayFile(id) {
  resolvedRow = null;
  const hit = replayList.find(e => e.id === id);
  if (hit) return urlId(hit);
  // A revision id names its file directly; a non-hex value cannot be a game
  // id, so the catalog could not answer for it either way.
  if (!/^[0-9a-f]{8,64}$/.test(id)) return id;
  try {
    const r = await fetch('/api/replays?' + new URLSearchParams({ id, limit: '2' }));
    if (r.ok) {
      const rows = await r.json();
      // ?id= matches by PREFIX; only the row whose id IS this id answers.
      const e = Array.isArray(rows) ? rows.find(x => x && x.id === id) : null;
      resolvedRow = e || null; // a placeholder says the game is being worked on
      if (e && e.rid) return e.rid;
    }
  } catch (_) { /* no catalog (static host): the direct fetch decides */ }
  return id;
}

let replayList = [];

// What the Players column shows: the rosters, or the LOBBY NAME the game was
// played under (joined from the games mirror; only the worker backend has
// one). Clicking the column header swaps them. The choice lives in the URL
// (?col=lobby) like the filters — written with replaceState, so swapping is
// not navigation — which makes it shareable and survive a refresh, and
// replayHref carries it into a replay so back returns to the same view. The
// default (players) writes NO param, keeping a fresh visit's URL clean.
function playersColumn() {
  return new URLSearchParams(location.search).get('col') === 'lobby' ? 'lobby' : 'players';
}

function showHome() {
  stopPlay();
  leaveReplayTabs();
  document.body.classList.add('home');
  document.getElementById('home').style.display = '';
  document.getElementById('rail').style.display = '';
  document.getElementById('subtitle').textContent = 'replay state viewer';
  document.getElementById('subtitle').title = '';
  document.getElementById('viewmark').style.display = 'none';
  renderHome();
  ensureHomeData();
  applyHomeTab();
}

// ensureHomeData loads what only the replay TABLE needs — the catalog listing
// and the filter bar's map list — the first time the list view is shown, and
// never again (filter changes go through reloadList).
//
// It is deliberately not part of startup. Opening ?replay=<id> directly needs
// neither: loadReplay fetches that replay's own pieces, and knownReplayURL
// accepts any well-formed id without consulting the list. Fetching them up
// front made every shared link pay for /api/replays and the filter data
// before it could start on the replay itself — two requests feeding a table
// that visit never renders.
let homeDataPending = null;
let homeDataLoaded = false; // false = the listing has not come back yet
function ensureHomeData() {
  if (!homeDataPending) {
    // Independent of each other: a backend with no /api/replays/maps simply
    // leaves the filter bar hidden, which must not stop the listing from
    // loading.
    homeDataPending = Promise.all([initFilters(), reloadList()]);
  }
  return homeDataPending;
}

// ---- home sections (the left menu) -----------------------------------------
// The landing page holds more than the catalog now, so which section is shown
// lives in the URL — as the PATH (/queue, /games, /sqlstats; "/" is the
// replay list), so a menu pick is shareable and survives a refresh. Unlike a
// filter change this IS navigation between screens, so it pushes a history
// entry; the back button restores the previous screen through history, not
// through anything carried in the replay's own URL. Legacy ?tab= links keep
// resolving (init normalizes them to the path form).
const HOME_TABS = ['replays', 'queue', 'games', 'sqlstats'];
// Sections only an admin may see. The menu entry is hidden by CSS; this is
// what keeps a shared /queue link from opening the section anyway.
const ADMIN_TABS = new Set(['queue', 'sqlstats']);

function homeTab() {
  const seg = String(location.pathname || '/').replace(/^\/+|\/+$/g, '');
  const t = HOME_TABS.includes(seg) ? seg : new URLSearchParams(location.search).get('tab');
  if (!HOME_TABS.includes(t)) return 'replays';
  return ADMIN_TABS.has(t) && !adminMode() ? 'replays' : t;
}

// homeTabURL is where a section lives: its path, keeping the current query
// (the list's filters and ?col= carry over, as they do into a replay) minus
// what only a replay page means.
function homeTabURL(tab) {
  const u = new URL(location.href);
  u.pathname = tab === 'replays' ? '/' : '/' + tab;
  u.searchParams.delete('tab');    // the legacy form the path supersedes; a replay's ?tab=summary
  u.searchParams.delete('replay'); // defensive: the home view names none
  u.searchParams.delete('f');      // a replay's seek frame
  return u;
}

// setHomeTab is a pick in the left menu. The menu is the same on every page,
// so it can come from a replay page too, which then gives way to the list.
function setHomeTab(tab) {
  const u = homeTabURL(tab);
  if (u.href !== location.href) history.pushState(null, '', u);
  if (document.body.classList.contains('home')) applyHomeTab();
  else showHome(); // applies the section itself
}

// markRail marks where the reader is in the left menu, which never changes
// its entries: on the landing page the section shown; on a replay page
// Replays, opened onto its sub menu (#replaytabs, marked by applyReplayTab).
// It also keeps every entry's href current, so a middle-click opens the
// section as it would be reached from here.
function markRail() {
  const home = document.body.classList.contains('home');
  const replay = document.body.classList.contains('replay-page');
  const tab = home ? homeTab() : null;
  for (const a of document.querySelectorAll('#rail .railitem[data-tab]')) {
    const on = a.dataset.tab === tab;
    a.classList.toggle('active', on);
    a.classList.toggle('open', replay && a.dataset.tab === 'replays');
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
    const u = homeTabURL(a.dataset.tab);
    a.href = u.pathname + u.search;
  }
}

// applyHomeTab shows the selected section and marks its menu entry. It also
// owns the queue's polling: a section that isn't on screen must not keep
// asking the server for it.
function applyHomeTab() {
  const tab = homeTab();
  markRail();
  for (const name of HOME_TABS) {
    document.getElementById('tab-' + name).style.display = name === tab ? '' : 'none';
  }
  // One read when an ADMIN's landing page is shown, whichever section it is:
  // opening the Queue must show something, and the menu's in-flight count is
  // worth having before the section has ever been opened. It stays a single
  // read — the Reload button is what asks again — and refreshQueue itself is
  // the no-op for everyone else.
  refreshQueue();
  // The SQL section has no badge on the menu, so nothing needs it before it
  // is on screen; it re-reads on every open, since opening it is asking.
  if (tab === 'sqlstats') refreshSqlStats();
  // The Games section likewise reads when opened (the mirror gains a game a
  // minute, so a page shown an hour ago is stale), staying on its page.
  if (tab === 'games') refreshGames();
  placeFilters(tab);
  if (tab === 'replays' && listQuery !== filterQuery()) reloadList();
}

// placeFilters moves the one filter bar into the section shown: the replay
// list and the games mirror share it, and its state, which lives in the URL,
// carries from one to the other. The Player field is the one control the
// games listing does not take (its rosters are indexed nowhere).
function placeFilters(tab) {
  const box = document.getElementById('filters');
  if (!box) return;
  const host = document.getElementById(tab === 'games' ? 'tab-games' : 'tab-replays');
  if (box.parentElement !== host) host.insertBefore(box, host.firstChild);
  document.getElementById('f_playerfilter').style.display = tab === 'games' ? 'none' : '';
  if (tab === 'games') document.getElementById('f_count').textContent = '';
}

// gamesQuery is the filter bar's state as GET /api/games takes it: the game
// id is a PREFIX there under idPrefix (?id= names whole games to fetch), and
// a player name is not a filter it offers.
function gamesQuery() {
  const q = new URLSearchParams(filterQuery());
  q.delete('player');
  const id = q.get('id');
  q.delete('id');
  if (id) q.set('idPrefix', id);
  const s = q.toString();
  return s ? '&' + s : '';
}

function initHomeNav() {
  for (const a of document.querySelectorAll('#rail .railitem[data-tab]')) {
    a.addEventListener('click', (e) => {
      // Modified clicks keep the browser's new-tab meaning, as on the
      // replay's sub menu; a middle-click never reaches here (an auxclick).
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      setHomeTab(a.dataset.tab);
    });
  }
}

// ---- sql stats section (admin) ---------------------------------------------
// What each Durable Object method has cost in SQLite rows since its instance
// started — GET /api/admin/sqlstats, the live counterpart of the repo's rowcost
// test suite. Admin-only like the Queue and read on demand. The window is the
// DO instance's lifetime (a deploy or eviction resets it), so the header
// always states when the counting started; the /day columns project each
// method's spend onto the free plan's daily allowances, which is the number
// that says whether a method will exhaust a budget before midnight.
const SQL_READS_PER_DAY = 5000000; // Workers Free plan daily allowances — the
const SQL_WRITES_PER_DAY = 100000; // budgets the "/day · budget" columns are % of
const SQLSTATS_UNSUPPORTED =
  "This server does not meter SQL — its catalog is computed from local files, not the worker's SQLite.";
let sqlStatsSupported = true; // cleared by a 404: a backend won't grow the route
let sqlStatsSeq = 0;          // ignore a reply overtaken by a newer request

async function refreshSqlStats() {
  if (!adminMode()) return;
  if (!sqlStatsSupported) { renderSqlStats(null, SQLSTATS_UNSUPPORTED); return; }
  const seq = ++sqlStatsSeq;
  let report;
  try {
    const r = await fetch('/api/admin/sqlstats');
    if (r.status === 401) { adminSignedOut(); return; }
    if (r.status === 404 || r.status === 405) {
      sqlStatsSupported = false;
      renderSqlStats(null, SQLSTATS_UNSUPPORTED);
      return;
    }
    if (!r.ok) { renderSqlStats(null, `Could not read the SQL stats: HTTP ${r.status}`); return; }
    report = await r.json();
    if (!report || !Array.isArray(report.ops) || !report.totals) throw new Error('unexpected reply');
  } catch (err) {
    renderSqlStats(null, 'Could not read the SQL stats: ' + (err.message || err));
    return;
  }
  if (seq !== sqlStatsSeq) return; // a newer read already went out
  renderSqlStats(report);
}

function renderSqlStats(report, errMsg) {
  const head = document.getElementById('sqlstatshead');
  const msg = document.getElementById('sqlstatsmsg');
  const table = document.getElementById('sqlstatstable');
  const tbody = table.querySelector('tbody');
  const tfoot = table.querySelector('tfoot');
  tbody.textContent = '';
  tfoot.textContent = '';
  if (errMsg) {
    head.textContent = '';
    table.style.display = 'none';
    msg.textContent = errMsg;
    msg.style.display = '';
    return;
  }
  msg.style.display = 'none';
  table.style.display = '';
  head.textContent = `Counting since ${fmtDate(Math.round(report.since / 1000))} — `
    + `${fmtDuration(Math.max(report.elapsedSec, 0))} so far. The window is the Durable Object `
    + `instance's lifetime: a deploy or an eviction starts it over.`;
  // A projection off a seconds-old window is noise, not a rate.
  const projectable = report.elapsedSec >= 60;
  const num = (n) => n.toLocaleString('en-US');
  const projCell = (rows, budget) => {
    if (!projectable) return null;
    const perDay = rows / report.elapsedSec * 86400;
    return `${num(Math.round(perDay))} · ${(perDay / budget * 100).toFixed(1)}%`;
  };
  const emit = (label, calls, rowsRead, rowsWritten, into) => {
    const tr = document.createElement('tr');
    const cell = (text, cls) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      if (text == null) td.classList.add('dim');
      td.textContent = text ?? '—';
      tr.appendChild(td);
    };
    cell(label, 'op');
    cell(calls == null ? null : num(calls));
    cell(num(rowsRead));
    cell(calls ? num(Math.round(rowsRead / calls)) : null);
    cell(projCell(rowsRead, SQL_READS_PER_DAY));
    cell(num(rowsWritten));
    cell(calls ? num(Math.round(rowsWritten / calls)) : null);
    cell(projCell(rowsWritten, SQL_WRITES_PER_DAY));
    into.appendChild(tr);
  };
  for (const o of report.ops) emit(o.op, o.calls, o.rowsRead, o.rowsWritten, tbody);
  emit('total', null, report.totals.rowsRead, report.totals.rowsWritten, tfoot);
}

// ---- queue section ---------------------------------------------------------
// The ingest queue: what happened to the drag&drop uploads and to the re-sims
// requested from the box above the table. GET /api/admin/queue is
// the Worker's job table (pending/processing first, then what recently
// finished); a backend with no ingest pipeline (a plain static host) has no
// such route, and a missing one says so plainly rather than showing an empty
// table that looks like "nothing is queued".
// It is read ON DEMAND ONLY — opening the section, paging, the Reload button,
// and one's own upload landing. Nothing here refreshes itself on a timer: a
// job's state changes on the scale of minutes, and a table that rewrites
// itself under the cursor is worse than a button that says when it was read.
// The failure kinds the daemon can name (worker/src/worker/jobs.ts
// JOB_ERROR_KINDS), and how the row says so. A closed set on both sides: the
// worker drops a kind it does not know, and anything not listed here renders as
// a plain error, which is what every unclassified failure already does.
const ERROR_KIND_LABELS = {
  oom: {
    label: 'out of memory',
    title: 'The host ran out of memory and the daemon stopped the engine before the kernel could '
      + 'OOM-kill it. This is about the MACHINE, not the replay — the same game on a host with '
      + 'more RAM would have worked.',
  },
};

const QUEUE_PAGE = 25;         // rows per page (the worker caps a page at QUEUE_LIMIT_MAX = 100)
const QUEUE_UNSUPPORTED =
  'This server does not run an ingest queue — uploads are published from the command line with: go run ./cmd/pack -upload r2 <capture>.';
let queuePage = null;      // last fetched {jobs, total, active}, so a re-render needs no fetch
let queueOffset = 0;       // first row of the page being shown
let queueReadAt = 0;       // when that page was read (the pager says so)
let queueSeq = 0;          // ignore a reply overtaken by a newer request
let queueSupported = true; // cleared by a 404: a backend won't grow the route
// When set, the queue shows only the jobs of one FogOfWar.exe install (an
// "Install" line in a row's details sets it; the pager's "show all" clears it).
let queueInstall = null;
const queueOpen = new Set();     // job ids whose processing details are expanded
// Whether the game-time column shows when each game STARTED or ENDED. A
// viewing preference, kept per browser (best-effort), not in the URL.
let queueTimeCol = (() => {
  try { return localStorage.getItem('barreplay.queuetime') === 'end' ? 'end' : 'start'; } catch { return 'start'; }
})();

// refreshQueue reads one page. Every caller is an explicit action; there is no
// timer behind it.
async function refreshQueue() {
  // Nobody but an admin can see the section, so nobody else asks for it —
  // which also keeps the landing page's one read off an ordinary visit.
  if (!adminMode()) return;
  if (!queueSupported) { renderQueue(QUEUE_UNSUPPORTED); return; }
  const seq = ++queueSeq;
  // Every read here is an explicit act, and a running job's curve grows — so
  // drop the cached series with it rather than showing a fresh page beside a
  // stale chart.
  queueSamples.clear();
  let page;
  try {
    const inst = queueInstall ? `&install=${encodeURIComponent(queueInstall)}` : '';
    const r = await fetch(`/api/admin/queue?offset=${queueOffset}&limit=${QUEUE_PAGE}${inst}`);
    if (r.status === 401) { adminSignedOut(); return; }
    if (r.status === 404 || r.status === 405) {
      // A backend without the endpoint will not grow one while the page is
      // open, so stop asking it anything.
      queueSupported = false;
      renderQueue(QUEUE_UNSUPPORTED);
      return;
    }
    if (!r.ok) { renderQueue(`Could not read the queue: HTTP ${r.status}`); return; }
    page = await r.json();
    if (!page || !Array.isArray(page.jobs)) throw new Error('unexpected reply');
  } catch (err) {
    renderQueue('Could not read the queue: ' + (err.message || err));
    return;
  }
  if (seq !== queueSeq) return; // a newer read already went out
  // The page can outlive its rows (a job list only ever grows at the front, but
  // an offset saved from a longer table lands past the end): snap to the last
  // page that has anything on it.
  if (page.jobs.length === 0 && queueOffset > 0 && page.total > 0) {
    queueOffset = Math.max(0, Math.ceil(page.total / QUEUE_PAGE) - 1) * QUEUE_PAGE;
    return refreshQueue();
  }
  queuePage = page;
  queueReadAt = Date.now();
  renderQueue();

  // No catalog read here: each row says itself whether its game is published
  // (QueueJob.published). This used to wait for the replay list and then
  // re-read it whenever a finished job's game was not on its first page —
  // nearly every landing-page load, so /api/replays went out twice.
}

// ---- a job's processing record ---------------------------------------------
// What the daemon measured while it worked (cmd/bringest's jobStats). The
// table shows the one number worth scanning a column for — how long it took —
// and everything else expands on click: a re-sim's load/sim split and speed,
// what its engine log said, and the .brp size breakdown `pack -stats` prints,
// which otherwise only exists in the daemon's own log on some other machine.

// fmtDur renders a duration in seconds the way a person reads a wait: seconds
// under a minute, minutes and seconds under an hour, hours and minutes above.
function fmtDur(sec) {
  const s = Math.round(sec);
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + String(s % 60).padStart(2, '0') + 's';
  return Math.floor(s / 3600) + 'h ' + String(Math.floor((s % 3600) / 60)).padStart(2, '0') + 'm';
}

// statsLines turns the record into label/value pairs, skipping what this job
// did not measure — an upload has no engine run, an old daemon reports less,
// and a failed job reports only what it got to.
function statsLines(j, s) {
  const out = [];
  const add = (k, v) => { if (v) out.push([k, v]); };
  // FogOfWar.exe: which app, on which install, asked how.
  if (s.app) {
    const a = s.app;
    const bits = [(a.name || 'FogOfWar') + ' ' + (a.version || '?')];
    bits.push(a.auto ? 'picked by auto-replay' : 'pasted by the user');
    if (a.runs != null) bits.push(`run ${(a.runs + 1).toLocaleString()} on this install`);
    add('App', bits.join(' · '));
    const set = [];
    if (a.patchedEngine != null) set.push(a.patchedEngine ? 'faster engine on' : 'faster engine off');
    if (a.minFreeMB) set.push(`stop under ${a.minFreeMB} MB free`);
    add('App settings', set.join(' · ') || null);
  }
  if (j.installId) add('Install', installLink(j.installId));
  // An app run's .brp is published on the site by an ordinary upload job,
  // shown here rather than as a second row: its own numbers (and the
  // publishing server's bringest) are about the publish, not the re-sim.
  if (j.publish) add('Published', publishText(j.publish));
  else if (s.uploadJob) add('Upload job', s.uploadJob);
  if (s.phases && s.phases.length) {
    add('Phases', s.phases.map(p => `${p.phase} ${fmtDur(p.sec)}`).join(' · '));
  }
  if (s.resimSec) {
    let engine = fmtDur(s.resimSec);
    if (s.loadSec) engine += ` (load ${fmtDur(s.loadSec)} + sim ${fmtDur(s.simSec || s.resimSec - s.loadSec)})`;
    add('Engine', engine);
  }
  if (s.frames) {
    let sim = s.frames.toLocaleString() + ' frames';
    if (s.gameSec) sim += ` of ~${(s.gameSec * 30).toLocaleString()}`;
    if (s.samples) sim += `, ${s.samples.toLocaleString()} sampled`;
    if (s.speedUp) sim += `, ${s.speedUp.toFixed(1)}× realtime`;
    add('Simulated', sim);
  }
  if (s.engineVersion) {
    let ev = s.engineVersion;
    if (s.enginePatched) ev += ' · patched' + (s.patchedBuild ? ' (' + s.patchedBuild + ')' : '');
    else if (j.kind === 'app' && s.resimSec) ev += ' · stock';
    add('Engine version', ev);
  }
  add('Peak engine memory', s.peakRssBytes ? fmtSize(s.peakRssBytes)
    + (s.peakSwapBytes ? ` · ${fmtSize(s.peakSwapBytes)} swapped` : '') : null);
  if (s.infolog) {
    const i = s.infolog;
    const bits = [];
    if (i.bytes) bits.push(fmtSize(i.bytes));
    if (i.lastFrame) bits.push('last frame ' + i.lastFrame.toLocaleString());
    // Always stated, including the zero: "no desyncs" is the reassurance, and
    // a re-sim that desynced describes a game that never happened.
    const d = i.desyncs || 0;
    bits.push(d.toLocaleString() + ' desync' + (d === 1 ? '' : 's'));
    if (i.warnings) bits.push(i.warnings.toLocaleString() + ' warnings');
    add('Engine log', bits.join(' · '));
  }
  add('Packed in', s.packSec ? fmtDur(s.packSec) : null);
  add('Uploaded in', s.uploadSec ? fmtDur(s.uploadSec) : null);
  add('.brp', s.brpBytes ? fmtSize(s.brpBytes) : null);
  add('View check', s.viewCheck);
  add('Total', s.tookSec ? fmtDur(s.tookSec) : null);
  // WHAT made it: the daemon binary, the widget build, the .brp format.
  if (s.bringest) {
    const b = s.bringest;
    let v = b.sha ? b.sha.slice(0, 12) + (b.dirty ? ' (uncommitted changes)' : '') : 'unknown commit';
    if (b.commitTime) v += ' · committed ' + fmtIso(b.commitTime);
    add('bringest', v);
    add('bringest built', b.time ? fmtIso(b.time) : null);
  }
  if (s.widgetVersion || s.widgetSha) {
    let w = s.widgetVersion || 'unknown version';
    const extra = [s.widgetSha ? s.widgetSha.slice(0, 12) : null, s.widgetDate].filter(Boolean);
    if (extra.length) w += ' (' + extra.join(', ') + ')';
    if (j.kind === 'resim') w += ' · embedded in bringest';
    add('Widget', w);
  }
  add('.brp format', s.brpVersion ? 'v' + s.brpVersion : null);
  // WHERE it ran: the daemon's machine, which nobody else can see.
  if (s.host) {
    const h = s.host;
    add('Host', h.hostname || null);
    // RAM is sold in binary units: fmtSize's decimal GB reads a 16 GiB box as 17.2.
      add('Host RAM', h.memBytes ? (h.memBytes / 2 ** 30).toFixed(1) + ' GiB' : null);
    const n = h.cores && h.threads && h.cores !== h.threads ? `${h.cores} cores / ${h.threads} threads`
      : (h.cores || h.threads) ? `${h.cores || h.threads} cores` : null;
    add('Host CPU', [n, h.cpuModel].filter(Boolean).join(' · ') || null);
    add('Host OS', [h.os, h.osBuild].filter(Boolean).join(' · ') || null);
    add('Free at start', h.memFreeBytes ? (h.memFreeBytes / 2 ** 30).toFixed(1) + ' GiB RAM'
      + (h.diskFreeBytes ? ' · ' + fmtSize(h.diskFreeBytes) + ' disk' : '') : null);
  }
  return out;
}

// publishText says how far the site got publishing an app run's .brp, and
// what that cost — done by bringest on the site's server, not by the app.
function publishText(p) {
  const words = { pending: 'waiting for the site to publish it', processing: 'publishing',
    done: 'on the site', error: 'failed: ' + (p.error || 'unknown error') };
  const bits = [words[p.state] || p.state];
  const s = p.stats || {};
  if (s.packSec) bits.push('packed in ' + fmtDur(s.packSec));
  if (s.uploadSec) bits.push('stored in ' + fmtDur(s.uploadSec));
  if (s.bringest && s.bringest.sha) bits.push('by bringest ' + s.bringest.sha.slice(0, 12));
  return bits.join(' · ');
}

// installLink is an install id as a control that narrows the queue to every
// job that install made.
function installLink(id) {
  const b = document.createElement('button');
  b.className = 'linkish installid';
  b.textContent = id;
  b.title = 'Show every job from this FogOfWar.exe install';
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    queueInstall = id;
    queueOffset = 0;
    refreshQueue();
  });
  return b;
}

// fmtIso renders an RFC 3339 moment like the rest of the page's dates, or the
// raw text if it does not parse.
function fmtIso(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? fmtDate(Math.round(t / 1000)) : iso;
}

// progressLines is the same idea for a job that is still RUNNING: what the
// daemon said it was doing at its last healthcheck. The two sets never overlap
// — progress is cleared when a job reaches a terminal state and the stats are
// written at the same moment — so an expanded row shows one or the other, and
// briefly both when a heartbeat and a completion race.
function progressLines(p) {
  const out = [];
  const add = (k, v) => { if (v) out.push([k, v]); };
  add('Now', p.state);
  if (p.frame) {
    let sim = p.frame.toLocaleString();
    if (p.totalFrames) sim += ' / ' + p.totalFrames.toLocaleString();
    sim += ' frames';
    if (p.percent) sim += ` (${p.percent.toFixed(1)}%)`;
    if (p.simFps) sim += ` · ${p.simFps.toFixed(0)} sim-fps (${(p.simFps / 30).toFixed(1)}× realtime)`;
    add('Simulated', sim);
  }
  add('Running for', p.elapsedSec ? fmtDur(p.elapsedSec) : null);
  add('Remaining', p.etaSec ? fmtDur(p.etaSec) : null);
  add('Estimated total', p.etaSec && p.elapsedSec ? fmtDur(p.elapsedSec + p.etaSec) : null);
  // The engine's own footprint on whichever machine is running it — the only
  // window anybody has onto that host, which is somebody's workstation behind
  // NAT and reachable from here in no other way.
  add('Engine memory', p.rssBytes ? fmtSize(p.rssBytes) : null);
  // Stated even when it is zero — "none" is the reassurance, and it is the
  // usual answer, so a swap line that only appeared in the bad case would
  // leave every healthy run silent about the one thing being watched for.
  // Absent entirely means a daemon too old to report it, which is different.
  if (p.swapBytes !== undefined && p.swapBytes !== null) {
    out.push(['Engine swap', p.swapBytes ? fmtSize(p.swapBytes) : 'none']);
  }
  add('Engine CPU', p.cpuPct ? p.cpuPct.toFixed(0) + '% of one core' : null);
  return out;
}

// progressText is the one-line version for the Detail cell of a running job:
// the phase first, because it is the only part that is always there.
function progressText(p) {
  const bits = [];
  if (p.state) bits.push(p.state);
  if (p.percent) bits.push(p.percent.toFixed(0) + '%');
  if (p.etaSec) bits.push(fmtDur(p.etaSec) + ' left');
  if (p.rssBytes) bits.push(fmtSize(p.rssBytes));
  // Only when there IS swap: the one-liner is already five readings long, and
  // "0 B swap" on every healthy job is the least interesting of them. The
  // expanded grid states the zero case.
  if (p.swapBytes) bits.push(fmtSize(p.swapBytes) + ' swap');
  if (p.cpuPct) bits.push(p.cpuPct.toFixed(0) + '% CPU');
  return bits.join(' · ');
}

function statsTooltip(j, s, p) {
  const lines = [...(p ? progressLines(p) : []), ...(s ? statsLines(j, s) : [])];
  return lines.map(([k, v]) => k + ': ' + v).join('\n') || 'no processing details';
}

// statsRow is the expanded detail: what the run is doing right now (while it
// is), then the measured figures, then the size report verbatim (it is a
// fixed-width table, so it stays one).
function statsRow(j) {
  const tr = document.createElement('tr');
  tr.className = 'statsrow';
  const td = document.createElement('td');
  td.colSpan = 14;
  const dl = document.createElement('div');
  dl.className = 'statsgrid';
  const lines = [...(j.progress ? progressLines(j.progress) : []),
                 ...(j.stats ? statsLines(j, j.stats) : [])];
  for (const [k, v] of lines) {
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = k;
    const val = document.createElement('span');
    if (v instanceof Node) val.appendChild(v);
    else val.textContent = v;
    dl.append(key, val);
  }
  td.appendChild(dl);
  // Then the run's shape over time. The grid above is the newest reading (or
  // the final one); these are every reading, which is the only way to see a
  // memory climb or a stall — and they outlive the job, so a run that died at
  // minute forty still has its curve.
  td.appendChild(jobChartsFor(j));
  if (j.stats && j.stats.sizeReport) {
    const pre = document.createElement('pre');
    pre.className = 'sizereport';
    pre.textContent = j.stats.sizeReport.trimEnd();
    td.appendChild(pre);
  }
  tr.appendChild(td);
  return tr;
}

// ---- a job's healthcheck history, as charts -------------------------------
// The daemon beats every 10s while it works and the worker keeps every beat
// (job_samples). The collapsed row shows only the newest reading; expanding one
// asks for the whole series and draws it.
//
// Three SEPARATE charts, never one with three scales: bytes, percent-of-a-core
// and percent-of-a-game share no axis, and overlaying them on one would invent
// a correlation that is not in the data. They do share an X (the same beats),
// which is what lets one crosshair read all three at once.

const SVGNS = 'http://www.w3.org/2000/svg';
// The data hue, and the only colour in these charts. One series per chart, so
// colour carries no information and must not vary: the title says what is
// plotted. It is the same lilac the collapsed row's progress bar is filled with
// (style.css --lilac on --well, which is what the chart styles actually read).
const CHART_HUE = '#c3a9dc';
const CHART_SURFACE = '#110a0d';
// Plot box. The height INCLUDES the x-axis band, so the labels are inside the
// figure rather than in a scrollbar under it.
const CH_W = 340, CH_H = 84, CH_L = 52, CH_R = 6, CH_T = 12, CH_B = 16;

// What gets plotted, in reading order: the two the machine is spending, then
// what it bought.
//
// `max` fixes the domain where the whole is known — a percentage of the game is
// 0-100 whatever this run reached, and letting it autoscale would draw a
// stalled run exactly like a finished one.
//
// Two formatters, because an axis tick and a readout want different things: the
// tick has a 40px gutter and must stay in it, the tooltip has a line and can
// say what the number means.
// `max` fixes the domain where the whole is known — a percentage of the game is
// 0-100 whatever this run reached, and letting it autoscale would draw a
// stalled run exactly like a finished one.
//
// `mark` picks the one point that gets a direct label, and it differs because
// the axis already says different things. On an autoscaled chart the top tick
// IS the peak, so 'peak' draws a bare dot: WHEN it happened, which no tick can
// say. On the others the axis says nothing about this particular run, so 'last'
// labels where it ended up — for the ETA that is "how much was left when it
// stopped reporting", which for a run that died is the whole story.
// fmtSizeShort is fmtSize for an AXIS TICK, which lives in a 46px gutter: no
// decimal below a gigabyte, because "846.0 MB" is nine characters and runs off
// the left edge of the figure where "846 MB" does not. The precise value is on
// the direct label and in the tooltip, and a tick is supposed to be a round
// number anyway.
function fmtSizeShort(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n >= 1e6) return Math.round(n / 1e6) + ' MB';
  if (n >= 1e3) return Math.round(n / 1e3) + ' KB';
  return n + ' B';
}

const JOB_CHARTS = [
  { key: 'rssBytes', title: 'Engine memory', tick: (v) => fmtSizeShort(v), fmt: (v) => fmtSize(v), mark: 'peak' },
  { key: 'cpuPct', title: 'Engine CPU', tick: (v) => Math.round(v) + '%', fmt: (v) => Math.round(v) + '% of one core', mark: 'peak' },
  { key: 'percent', title: 'Simulation', tick: (v) => Math.round(v) + '%', fmt: (v) => v.toFixed(1) + '%', max: 100, mark: 'last' },
  // Time REMAINING, which is the only series here that should be going down.
  // A healthy run walks it towards zero at roughly the rate the clock moves;
  // a stretch where it climbs is the run getting slower faster than it is
  // getting on, which no other chart states outright.
  { key: 'etaSec', title: 'Estimated time left', tick: (v) => fmtDuration(v), fmt: (v) => fmtDur(v) + ' left', mark: 'last' },
  // Swap is the exception that skips itself. Zero is the healthy answer and
  // very nearly always the answer, and a flat line along the baseline of an
  // axis reading "1 B" is worse than no chart at all — so this one is drawn
  // only when the engine actually swapped, and its APPEARING is itself the
  // signal. The zero case is still stated in words in the grid above.
  { key: 'swapBytes', title: 'Engine swap', tick: (v) => fmtSizeShort(v), fmt: (v) => fmtSize(v) + ' swapped out', mark: 'peak', skipIfZero: true },
];

// Fetched per expanded row rather than with the queue page: 25 rows would
// otherwise carry thousands of points nobody looked at. Cleared by an explicit
// re-read (refreshQueue), so a running job's curve grows when the page is
// reloaded and not silently under the cursor.
const queueSamples = new Map(); // job id -> { state: 'loading' | 'ok', rows }

function loadJobSamples(id) {
  if (queueSamples.has(id)) return;
  queueSamples.set(id, { state: 'loading', rows: [] });
  fetch('/api/admin/jobs/' + encodeURIComponent(id) + '/samples')
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    // A backend without the route (the Go dev server) simply has no charts;
    // an empty series and a failed fetch say the same thing to the view.
    .then((j) => {
      queueSamples.set(id, { state: 'ok', rows: (j && Array.isArray(j.samples)) ? j.samples : [] });
      renderQueue();
    });
}

// jobChartsFor returns whatever the expanded row should show where the charts
// go: the figure, a note while it loads, or a note saying there is nothing to
// plot. It also KICKS OFF the fetch — expanding the row is the request.
function jobChartsFor(j) {
  loadJobSamples(j.id);
  const got = queueSamples.get(j.id);
  if (got && got.state === 'ok' && got.rows.length) {
    const fig = jobCharts(got.rows);
    if (fig) return fig;
  }
  const note = document.createElement('div');
  note.className = 'chartnote';
  note.textContent = !got || got.state === 'loading'
    ? 'Loading the healthcheck history…'
    // Three ways to get here, and the row cannot tell them apart: an upload
    // job (no engine to watch), a job from a daemon older than the beat, and a
    // backend with no ingest pipeline at all.
    : 'No healthchecks recorded for this job.';
  return note;
}

function svgEl(tag, attrs) {
  const n = document.createElementNS(SVGNS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  return n;
}

// jobCharts builds the whole figure for one job: the three plots and the one
// crosshair that reads across them.
function jobCharts(rows) {
  const box = document.createElement('div');
  box.className = 'jobcharts';
  const tip = document.createElement('div');
  tip.className = 'charttip';
  const t0 = rows[0].atUnix;
  const readouts = [];

  for (const spec of JOB_CHARTS) {
    const vals = rows.map((r) => (typeof r[spec.key] === 'number' ? r[spec.key] : null));
    const seen = vals.filter((v) => v !== null);
    // A measure this run never reported gets no plot at all. An upload job has
    // no engine, and a re-sim's first minutes have no simulation — an empty
    // axis would suggest a reading of zero, which is a different claim.
    if (!seen.length) continue;
    // ...and a measure whose every reading IS zero gets none either, where the
    // spec says so: see the swap entry in JOB_CHARTS.
    if (spec.skipIfZero && !seen.some((v) => v > 0)) continue;
    readouts.push(buildChart(box, spec, rows, vals, t0));
  }
  if (!readouts.length) return null;

  // One crosshair, every chart: the reader aims at a moment, not at a line,
  // and gets all three values for it.
  const move = (i) => { for (const r of readouts) r(i); showTip(tip, box, rows, t0, i); };
  const clear = () => { for (const r of readouts) r(null); tip.style.display = 'none'; };
  let at = -1;
  box.addEventListener('pointermove', (ev) => {
    const plot = ev.target.closest ? ev.target.closest('svg') : null;
    if (!plot) return;
    const r = plot.getBoundingClientRect();
    const x = (ev.clientX - r.left) * (CH_W / (r.width || CH_W));
    at = nearestSample(x, rows.length);
    move(at);
  });
  box.addEventListener('pointerleave', clear);
  // The same readings on keyboard focus as on hover, so the values are not
  // behind a pointer.
  box.tabIndex = 0;
  box.addEventListener('keydown', (ev) => {
    const step = ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : 0;
    if (step) {
      at = Math.max(0, Math.min(rows.length - 1, (at < 0 ? 0 : at) + step));
      move(at);
      ev.preventDefault();
    } else if (ev.key === 'Escape') { at = -1; clear(); }
  });
  box.addEventListener('blur', clear);
  box.appendChild(tip);
  return box;
}

function lastIndexWithValue(vals) {
  for (let i = vals.length - 1; i >= 0; i--) if (vals[i] !== null) return i;
  return -1;
}

function nearestSample(x, n) {
  if (n < 2) return 0;
  const f = (x - CH_L) / (CH_W - CH_L - CH_R);
  return Math.max(0, Math.min(n - 1, Math.round(f * (n - 1))));
}

// buildChart draws one measure and returns the function that moves its
// crosshair (null hides it).
function buildChart(box, spec, rows, vals, t0) {
  const card = document.createElement('div');
  card.className = 'chartcard';
  const h = document.createElement('div');
  h.className = 'charttitle';
  h.textContent = spec.title;
  card.appendChild(h);

  const top = spec.max || Math.max(...vals.filter((v) => v !== null)) || 1;
  const n = rows.length;
  const px = (i) => CH_L + (n < 2 ? 0 : (i / (n - 1)) * (CH_W - CH_L - CH_R));
  const py = (v) => CH_H - CH_B - (v / top) * (CH_H - CH_B - CH_T);
  const base = CH_H - CH_B;

  const svg = svgEl('svg', {
    width: CH_W, height: CH_H, class: 'chart', role: 'img',
    'aria-label': `${spec.title} over the run, peaking at ${spec.fmt(Math.max(...vals.filter((v) => v !== null)))}`,
  });

  // Recessive chrome first: hairline, solid, one step off the surface.
  for (const y of [CH_T, base]) {
    svg.appendChild(svgEl('line', { x1: CH_L, x2: CH_W - CH_R, y1: y, y2: y, class: 'chgrid' }));
  }
  const tick = (y, text) => {
    const t = svgEl('text', { x: CH_L - 6, y: y + 3, class: 'chtick' });
    t.textContent = text;
    svg.appendChild(t);
  };
  // On an autoscaled chart the top of the axis IS the peak, so this tick is
  // already the extreme's direct label — which is why the peak below gets a
  // dot (where it happened, which the axis cannot say) and no text.
  tick(CH_T, spec.tick(top));
  tick(base, '0');

  // The measure: a 10% wash under a 2px line, broken wherever the daemon
  // reported nothing (an unstarted engine is a gap, not a zero).
  const runs = [];
  let cur = null;
  vals.forEach((v, i) => {
    if (v === null) { cur = null; return; }
    if (!cur) { cur = []; runs.push(cur); }
    cur.push(i);
  });
  for (const run of runs) {
    const pts = run.map((i) => `${px(i).toFixed(1)} ${py(vals[i]).toFixed(1)}`);
    svg.appendChild(svgEl('path', {
      d: `M${px(run[0]).toFixed(1)} ${base} L${pts.join(' L')} L${px(run[run.length - 1]).toFixed(1)} ${base} Z`,
      class: 'charea',
    }));
    svg.appendChild(svgEl('path', { d: `M${pts.join(' L')}`, class: 'chline' }));
  }

  // One direct mark, chosen so it says something the axis does not — because a
  // label that repeats a tick is noise, and a number on every point is chaos.
  //
  // Autoscaled: a bare dot at the peak. The top tick already gives its value;
  // the dot gives WHEN, which no tick can.
  // Fixed domain: the axis says nothing about this run, so the END value is
  // labelled — "it got to 87%" is the whole story of a re-sim that stopped.
  let hi = 0;
  vals.forEach((v, i) => { if (v !== null && v > (vals[hi] ?? -Infinity)) hi = i; });
  const at = spec.mark === 'last' ? lastIndexWithValue(vals) : hi;
  if (at >= 0) {
    const x = px(at), y = py(vals[at]);
    svg.appendChild(svgEl('circle', { cx: x, cy: y, r: 4, class: 'chpeak' }));
    if (spec.mark === 'last') {
      // Anchored inward from the right edge it sits on, and dropped below the
      // mark when it would otherwise ride out of the top of the plot.
      const lab = svgEl('text', {
        x: x - 7, y: y < CH_T + 10 ? y + 12 : y - 7,
        class: 'chlabel', 'text-anchor': 'end',
      });
      lab.textContent = spec.fmt(vals[at]);
      svg.appendChild(lab);
    }
  }

  // Elapsed time, not clock time: "it spiked at minute 32" is the reading, and
  // a wall clock makes that arithmetic.
  const xlab = (i, x, anchor) => {
    const t = svgEl('text', { x, y: CH_H - 4, class: 'chtick', 'text-anchor': anchor });
    t.textContent = fmtDuration(Math.max(0, rows[i].atUnix - t0));
    svg.appendChild(t);
  };
  xlab(0, CH_L, 'start');
  if (n > 1) xlab(n - 1, CH_W - CH_R, 'end');

  const hair = svgEl('line', { y1: CH_T, y2: base, class: 'chhair' });
  const dot = svgEl('circle', { r: 4, class: 'chdot' });
  svg.append(hair, dot);
  card.appendChild(svg);
  box.appendChild(card);

  return (i) => {
    const v = i === null ? null : vals[i];
    const on = v !== null && v !== undefined;
    hair.style.display = i === null ? 'none' : '';
    dot.style.display = on ? '' : 'none';
    if (i === null) return;
    hair.setAttribute('x1', px(i));
    hair.setAttribute('x2', px(i));
    if (on) { dot.setAttribute('cx', px(i)); dot.setAttribute('cy', py(v)); }
  };
}

// showTip lists every measure at the hovered moment, plus what the run was
// doing then — which is what explains a flat stretch.
function showTip(tip, box, rows, t0, i) {
  const r = rows[i];
  tip.textContent = '';
  const head = document.createElement('div');
  head.className = 'tiphead';
  head.textContent = fmtDuration(Math.max(0, r.atUnix - t0)) + (r.state ? ' · ' + r.state : '');
  tip.appendChild(head);
  for (const spec of JOB_CHARTS) {
    const v = r[spec.key];
    if (typeof v !== 'number') continue;
    const row = document.createElement('div');
    row.className = 'tiprow';
    const key = document.createElement('span');
    key.className = 'tipkey';
    const val = document.createElement('strong');
    // Value first in weight, label second: the reader already knows which
    // series they are on and wants the number.
    val.textContent = spec.fmt(v);
    const name = document.createElement('span');
    name.textContent = spec.title;
    row.append(key, val, name);
    tip.appendChild(row);
  }
  tip.style.display = '';
  // Kept on the side of the figure the pointer is not, so it never covers the
  // stretch being read.
  tip.style.left = i > rows.length / 2 ? '8px' : 'auto';
  tip.style.right = i > rows.length / 2 ? 'auto' : '8px';
}

// setQueueOffset pages the table. The page is deliberately NOT in the URL:
// unlike a filtered replay list, "page 3 of the queue" describes a moment in a
// pipeline, not a set of replays, so it is nothing to share or restore.
function setQueueOffset(offset) {
  queueOffset = Math.max(0, offset);
  refreshQueue();
}

function initQueue() {
  document.getElementById('q_prev').onclick = () => setQueueOffset(queueOffset - QUEUE_PAGE);
  document.getElementById('q_next').onclick = () => setQueueOffset(queueOffset + QUEUE_PAGE);
  document.getElementById('q_reload').onclick = () => refreshQueue();
  document.getElementById('sql_reload').onclick = () => refreshSqlStats();
  document.getElementById('g_prev').onclick = () => gamesPagePrev();
  document.getElementById('g_next').onclick = () => gamesPageNext();
  document.getElementById('g_reload').onclick = () => refreshGames();
}

// ---- games section --------------------------------------------------------
// The games MIRROR: every game BAR published that the worker's cron has
// recorded, whether or not anybody captured it — the other half of the
// catalog, and the list the re-sim backfill draws from. Open to every visitor
// (unlike Queue and SQL: these are public games, not the pipeline's state).
// GET /api/games is the Worker's alone (a backend without the mirror 404s
// it, which the section says rather than showing an empty table that reads
// as "BAR played nothing").
//
// CURSOR-paged, Prev/Next, with NO total and NO page count, like the replay
// list: counting the mirror means reading a table that grows ~2000 rows a
// day, and the range ("21–40") answers what the number was for. Each reply
// carries `next`, the cursor of the page after it (null on the last page),
// and Next hands it back; Prev walks back down the stack of cursors this
// visit came through, since a keyset cursor has no "previous" of its own.
// The cursors are plain component state, not in the URL, for the queue's
// reason: "page 3" describes a moment in a list that gains a game a minute,
// not a set of games — and a cursor is only meaningful against the reply
// that issued it.
const GAMES_PAGE = 20; // rows per page (the worker caps a page at GAMES_LIMIT_MAX = 100)
const GAMES_UNSUPPORTED =
  'This server keeps no mirror of BAR\'s game history — that is the Cloudflare worker\'s cron, and its catalog is computed from local files.';
let gamesRows = null;        // last fetched page's rows (GAMES_PAGE at most)
let gamesAfter = null;       // cursor the shown page was read with (null = first page)
let gamesNext = null;        // cursor of the page after it, from the reply (null = last page)
let gamesBefore = 0;         // rows on the pages before this one, for the range
let gamesTrail = [];         // [{after, before}] of the pages Prev returns to
let gamesSeq = 0;            // ignore a reply overtaken by a newer request
let gamesSupported = true;   // cleared by a 404: a backend won't grow the route
let gamesPartial = false;    // the reply stopped searching before filling the page
let gamesFiltered = false;   // the shown page was read with filters
// lavabalance (the sibling LOS-ratings worker) takes a game as the verbatim
// BAR API replay detail, POSTed to this URL; the admin LOS button on each
// row previews exactly that (previewLavabalance below).
const LAVABALANCE_UPLOAD_URL = 'https://lavabalance.fogofwar.dev/api/games';
const BAR_API_REPLAY_URL = 'https://api.bar-rts.com/replays/';

async function refreshGames() {
  if (!gamesSupported) { renderGames(GAMES_UNSUPPORTED); return; }
  const seq = ++gamesSeq;
  let page;
  try {
    const after = gamesAfter ? `&after=${encodeURIComponent(gamesAfter)}` : '';
    const filters = gamesQuery();
    gamesFiltered = filters !== '';
    const r = await fetch(`/api/games?limit=${GAMES_PAGE}${after}${filters}`);
    if (r.status === 404 || r.status === 405) {
      gamesSupported = false;
      renderGames(GAMES_UNSUPPORTED);
      return;
    }
    if (r.status === 400 || r.status === 503) {
      // 400: a malformed filter. 503: the catalog cannot filter yet (an older
      // build mid-deploy) — said, rather than listing games that do not match.
      const body = await r.json().catch(() => null);
      if (seq !== gamesSeq) return;
      gamesRows = [];
      gamesNext = null;
      const why = (body && body.error) || `HTTP ${r.status}`;
      renderGames(r.status === 400 ? 'Invalid filter: ' + why : 'Could not filter the games: ' + why);
      return;
    }
    if (!r.ok) { renderGames(`Could not read the games: HTTP ${r.status}`); return; }
    page = await r.json();
    if (!page || !Array.isArray(page.games)) throw new Error('unexpected reply');
  } catch (err) {
    renderGames('Could not read the games: ' + (err.message || err));
    return;
  }
  if (seq !== gamesSeq) return; // a newer read already went out
  gamesRows = page.games;
  gamesNext = typeof page.next === 'string' && page.next ? page.next : null;
  gamesPartial = page.partial === true && !!gamesNext;
  renderGames();
}

// gamesPageNext / gamesPagePrev step the listing. Next is bounded by the
// reply's own cursor — the pager cannot offer a page that was never shown to
// exist — and Prev by the trail of pages this visit came through.
function gamesPageNext() {
  if (!gamesNext || !gamesRows) return;
  gamesTrail.push({ after: gamesAfter, before: gamesBefore });
  gamesBefore += gamesRows.length;
  gamesAfter = gamesNext;
  gamesNext = null;
  refreshGames();
  window.scrollTo({ top: 0 });
}

function gamesPagePrev() {
  const back = gamesTrail.pop();
  if (!back) return;
  gamesAfter = back.after;
  gamesBefore = back.before;
  gamesNext = null;
  refreshGames();
  window.scrollTo({ top: 0 });
}

// gameHaveLabel says what this deployment has of a mirrored game, for the
// Here column: a replay to play, a job doing something about it, or nothing.
// [text, class-suffix]; the ordering matters — a published game that is also
// being re-simulated again is still, first of all, published.
function gameHaveLabel(g) {
  if (g.published) return ['published', 'published'];
  if (g.jobState === 'processing') return ['processing', 'processing'];
  if (g.jobState === 'pending') return ['queued', 'pending'];
  if (g.jobState === 'error') return ['failed', 'error'];
  if (g.jobState === 'done') return ['done, unpublished', 'error'];
  return ['—', 'none'];
}

// queueGameButton is the Games row's admin Queue button: it asks for a
// re-simulation of that game through the same admin route the queue page's
// paste box uses, with force, so a published game (a one-sided upload, a
// capture worth redoing) can be queued too. A game with a job already
// queued or running gets a disabled button saying so; asking twice is
// harmless anyway (the route hands back the job in flight).
function queueGameButton(g) {
  const btn = document.createElement('button');
  btn.className = 'queue';
  const active = g.jobState === 'pending' || g.jobState === 'processing';
  btn.textContent = active ? 'Queued' : 'Queue';
  btn.disabled = active;
  btn.title = active ? 'A re-simulation of this game is already queued or running'
    : g.published ? 'Queue a re-simulation of this game, although a replay of it is published'
    : 'Queue a re-simulation of this game';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '…';
    let r, resp;
    try {
      r = await fetch('/api/admin/resim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ link: g.id, force: true }),
      });
      resp = await r.json().catch(() => ({}));
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Queue';
      btn.title = 'request failed: ' + (err.message || err);
      return;
    }
    if (r.status === 401) {
      adminSignedOut();
      btn.disabled = false;
      btn.textContent = 'Queue';
      return;
    }
    if (!r.ok) {
      btn.disabled = false;
      btn.textContent = 'Queue';
      btn.textContent = 'Failed';
      btn.title = (resp.error || `request rejected: HTTP ${r.status}`) + ' — click to try again';
      return;
    }
    btn.textContent = 'Queued';
    btn.title = resp.status === 'duplicate' ? 'Already queued: following that job' : 'Queued for re-simulation';
  });
  return btn;
}

// lavabalanceCurl is the upload as a shell command: fetch the BAR API's
// replay detail and POST it, wrapped in the one-element array lavabalance's
// endpoint takes, straight through — the body is never inlined, since a
// 16-player detail is kilobytes of JSON that would have to survive shell
// quoting, and piping needs nothing but curl.
function lavabalanceCurl(id) {
  const q = (u) => `'${u.replace(/'/g, "'\\''")}'`;
  return [
    `curl -sS ${q(BAR_API_REPLAY_URL + encodeURIComponent(id))} \\`,
    `  | { printf '['; cat; printf ']'; } \\`,
    `  | curl -sS -X POST ${q(LAVABALANCE_UPLOAD_URL)} \\`,
    `      -H 'content-type: application/json' --data-binary @-`,
  ].join('\n');
}

// lavabalanceStatus writes the dialog's one status line (empty = clear).
function lavabalanceStatus(text, cls) {
  const el = document.getElementById('lbstatus');
  el.textContent = text || '';
  el.className = 'hint' + (cls ? ' ' + cls : '');
}

// previewLavabalance opens the dialog for one game: the curl at once (it
// needs only the id), then the body once the BAR API answers. The detail is
// fetched by the BROWSER — the API allows any origin, as the map loader
// relies on — so no route of ours is involved. A game the API does not know,
// or a network failure, is
// reported in the status line; the curl stays, since it may well work later.
async function previewLavabalance(id) {
  const dialog = document.getElementById('lbdialog');
  document.getElementById('lbtitle').textContent = `lavabalance upload · ${id}`;
  document.getElementById('lbcurl').textContent = lavabalanceCurl(id);
  document.getElementById('lbjson').textContent = '';
  lavabalanceStatus('Fetching the replay detail from the BAR API…');
  if (!dialog.open) dialog.showModal();
  try {
    const r = await fetch(BAR_API_REPLAY_URL + encodeURIComponent(id));
    if (r.status === 404) throw new Error('the BAR API does not know this game');
    if (!r.ok) throw new Error(`BAR API: HTTP ${r.status}`);
    const detail = await r.json();
    const body = [detail];
    document.getElementById('lbjson').textContent = JSON.stringify(body, null, 2);
    const teams = Array.isArray(detail.AllyTeams) ? detail.AllyTeams.length : 0;
    const players = Array.isArray(detail.AllyTeams)
      ? detail.AllyTeams.reduce((n, t) => n + (Array.isArray(t.Players) ? t.Players.length : 0), 0) : 0;
    lavabalanceStatus(`This is the body POST ${LAVABALANCE_UPLOAD_URL} would receive: `
      + `${detail.Map?.scriptName || 'unknown map'}, ${teams} teams, ${players} players. Nothing has been sent.`, 'ok');
  } catch (err) {
    lavabalanceStatus(`Could not build the body: ${err.message || err}`, 'error');
  }
}

// initLavabalanceDialog wires the dialog's own controls once: close (button,
// backdrop click — a click whose target is the dialog element itself lands
// on the backdrop, since the content fills it), and copy, which puts the curl
// on the clipboard and says so on the button for a moment.
function initLavabalanceDialog() {
  const dialog = document.getElementById('lbdialog');
  if (!dialog) return;
  document.getElementById('lbclose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (ev) => { if (ev.target === dialog) dialog.close(); });
  const copy = document.getElementById('lbcopy');
  copy.addEventListener('click', async () => {
    const text = document.getElementById('lbcurl').textContent;
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = 'copied';
    } catch (err) {
      copy.textContent = 'copy failed';
      lavabalanceStatus(`Clipboard: ${err.message || err}`, 'error');
    }
    setTimeout(() => { copy.textContent = 'copy'; }, 1200);
  });
}

function renderGames(errMsg) {
  const rows = gamesRows || [];
  const tbody = document.querySelector('#gamestable tbody');
  const msg = document.getElementById('gamesmsg');
  const pager = document.getElementById('gamespager');
  tbody.textContent = '';
  if (errMsg) {
    pager.style.display = 'none';
    msg.textContent = errMsg;
    msg.style.display = '';
    return;
  }
  for (const g of rows) {
    const tr = document.createElement('tr');
    const cell = (text, cls) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      if (text == null) td.classList.add('dim');
      td.textContent = text ?? '—';
      tr.appendChild(td);
      return td;
    };
    // Ended, not started: the list is in end order (the order the mirror
    // learns games in), and a column that reads in the order it is sorted
    // by is the one that needs no explaining.
    {
      const end = g.startUnix != null ? g.startUnix + (g.durationSec || 0) : null;
      const td = cell(end != null ? fmtDateShort(end) : null);
      if (g.startUnix != null) td.title = 'started ' + fmtDate(g.startUnix);
    }
    {
      const td = cell(g.durationSec != null ? fmtGameDuration(g.durationSec) : null);
      if (g.durationSec != null) td.title = fmtDur(g.durationSec) + ' of game time';
    }
    // Map, with the same lazy terrain thumbnail the replay list draws; the
    // mirror always knows the archive file name, so no guess is needed.
    {
      const td = document.createElement('td');
      td.className = 'map';
      if (g.map == null) td.classList.add('dim');
      const file = g.mapFile ?? (g.map ? mapFileGuess(g.map) : null);
      if (file) {
        const img = document.createElement('img');
        img.className = 'mapthumb';
        img.loading = 'lazy';
        img.alt = '';
        img.onerror = () => { img.style.display = 'none'; };
        img.src = `${MAP_API}/maps/${encodeURIComponent(file)}/texture-thumb.jpg`;
        td.appendChild(img);
      }
      const s = document.createElement('span');
      s.textContent = g.map ?? '—';
      td.appendChild(s);
      tr.appendChild(td);
    }
    {
      const td = cell(sizeLabel(g.gameSize), 'size');
      if (g.gameSize) td.title = g.gameSize + ' — the team spec BAR recorded';
    }
    cell(g.preset);
    // Players: each side's top names by OS, three per side for a two-team
    // game and one when there are more sides, in the viewer's per-ally
    // colours; the full known roster with OS rides each side's tooltip.
    {
      const td = document.createElement('td');
      td.className = 'players';
      const groups = Array.isArray(g.players) ? g.players : [];
      if (!groups.length) {
        td.classList.add('dim');
        td.textContent = '—';
      } else {
        const per = groups.length === 2 ? 3 : 1;
        const { shown: sides, hidden } = sidesShown(groups);
        sides.forEach((grp, i) => {
          if (i) {
            const sep = document.createElement('span');
            sep.className = 'vs';
            sep.textContent = 'v';
            td.appendChild(sep);
          }
          const s = document.createElement('span');
          s.style.color = `hsl(${ALLY_HUES[i % ALLY_HUES.length]} 62% 62%)`;
          const shown = (grp.players || []).slice(0, per);
          let text = shown.map(p => p.name).join(', ');
          if (grp.count > shown.length) text += ` +${grp.count - shown.length}`;
          s.textContent = text;
          let tip = (grp.players || [])
            .map(p => (p.os != null ? `${p.name} (${p.os.toFixed(1)})` : p.name))
            .join('\n');
          if (grp.count > (grp.players || []).length) tip += `\n+${grp.count - grp.players.length} more`;
          s.title = tip;
          td.appendChild(s);
        });
        if (hidden) td.appendChild(moreSidesSpan(hidden));
      }
      tr.appendChild(td);
    }
    {
      const td = cell(g.lobbyName, 'lobby');
      if (g.lobbyName) td.title = g.lobbyName;
    }
    // Settings badges (empty cell — not a dash — when the game has none),
    // in the replay list's colours: the same flag reads the same in both
    // lists. Wrapped in a span like there, so the flex layout that wraps
    // them lives on the wrapper, not the table cell.
    {
      const td = document.createElement('td');
      td.className = 'settings';
      const wrap = document.createElement('span');
      for (const b of settingsBadges(g.settings)) {
        const s = document.createElement('span');
        s.className = 'badge badge-' + b.key.replace(/[^\w-]/g, '');
        s.textContent = b.label;
        wrap.appendChild(s);
      }
      td.appendChild(wrap);
      tr.appendChild(td);
    }
    // The engine build a re-sim of it must run; the game build in the tooltip.
    {
      const td = cell(g.engineVersion, 'engine');
      if (g.gameVersion) td.title = g.gameVersion;
    }
    // Out to gex and BAR's own page, always; and into the replay here once
    // there is one to play (an internal link, routed through the SPA).
    {
      const td = document.createElement('td');
      td.className = 'links';
      const ext = [
        ['gex', 'https://gex.honu.pw/match/' + encodeURIComponent(g.id)],
        ['BAR', 'https://bar-rts.com/replays/' + encodeURIComponent(g.id)],
      ];
      for (const [label, url] of ext) {
        const a = document.createElement('a');
        a.className = 'ext';
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = label;
        td.appendChild(a);
      }
      if (g.published) {
        const a = document.createElement('a');
        a.className = 'here';
        a.href = replayHref(g.id);
        a.textContent = 'replay';
        a.title = 'Play the replay published here';
        a.addEventListener('click', (ev) => {
          if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
          ev.preventDefault();
          openReplay(g.id);
        });
        td.appendChild(a);
      }
      tr.appendChild(td);
    }
    // What this site has of the game: the question the section exists for.
    {
      const td = document.createElement('td');
      const [text, kind] = gameHaveLabel(g);
      if (kind === 'none') {
        td.classList.add('dim');
        td.textContent = text;
      } else {
        const s = document.createElement('span');
        s.className = 'have have-' + kind;
        s.textContent = text;
        if (g.jobState) s.title = 'last ingest job: ' + g.jobState;
        td.appendChild(s);
      }
      tr.appendChild(td);
    }
    // Admin column (admin mode only): preview this game's upload to
    // lavabalance — the body it would POST and a paste-ready curl. Nothing
    // is sent from here; see previewLavabalance.
    {
      const td = document.createElement('td');
      td.className = 'admin';
      if (adminMode()) {
        const btn = document.createElement('button');
        btn.className = 'lavabalance';
        btn.textContent = 'LOS';
        btn.title = 'Preview the upload of this game to lavabalance (LOS ratings)';
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = '…';
          try {
            await previewLavabalance(g.id);
          } finally {
            btn.disabled = false;
            btn.textContent = 'LOS';
          }
        });
        td.appendChild(btn);
        td.appendChild(queueGameButton(g));
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  document.body.classList.toggle('admin-mode', adminMode());
  // The pager states the RANGE, never a count (see the section comment). It
  // stays up on a one-page mirror too: Reload lives there.
  pager.style.display = gamesRows !== null ? 'flex' : 'none';
  if (gamesRows !== null) {
    document.getElementById('g_range').textContent =
      rows.length ? `${gamesBefore + 1}–${gamesBefore + rows.length}` : '—';
    document.getElementById('g_prev').disabled = gamesTrail.length === 0;
    document.getElementById('g_next').disabled = !gamesNext;
  }
  const filtered = gamesFiltered;
  // A PARTIAL page: the worker stopped searching before the page filled (a
  // rare filter, see ReplayIndex.gamesPage), so a short page is not the end —
  // Next carries on from where it stopped.
  const text = gamesRows === null ? 'Reading the mirror…'
    : gamesPartial
      ? (rows.length ? 'Searched part of the mirror for these filters — Next keeps looking further back.'
        : 'Nothing matching yet in this stretch of the mirror — Next keeps looking further back.')
      : rows.length ? ''
        : filtered ? 'No games match these filters.'
          : 'The mirror is empty — the worker\'s cron has not recorded a game yet.';
  msg.textContent = text;
  msg.style.display = text ? '' : 'none';
}

// fillProgressCell renders a running job's live self-report into the Detail
// cell: a bar for the part that can be measured, and always the words.
//
// The bar appears only once there IS a percentage — i.e. once the engine is
// simulating. The minutes before that (demo download, content provisioning, the
// engine's own load) have nothing to measure, and a bar pinned at zero through
// them reads as a job that is stuck rather than one that is working.
function fillProgressCell(td, p) {
  td.textContent = '';
  td.classList.remove('dim');
  if (p.percent > 0) {
    const bar = document.createElement('div');
    bar.className = 'jobprog';
    const fill = document.createElement('span');
    fill.style.width = Math.min(100, p.percent) + '%';
    bar.appendChild(fill);
    td.appendChild(bar);
  }
  const line = document.createElement('div');
  line.className = 'jobprogtext';
  line.textContent = progressText(p) || 'working';
  td.appendChild(line);
}

// queueMapCell is the game's map, with the same lazy terrain thumbnail the
// replay and games lists draw. The mirror knows the archive name; a game only
// the catalog knows falls back to the guess, and a wrong guess just 404s into
// no thumbnail.
function queueMapCell(g) {
  const td = document.createElement('td');
  td.className = 'map';
  if (!g.map) {
    td.classList.add('dim');
    td.textContent = '—';
    return td;
  }
  const file = g.mapFile || mapFileGuess(g.map);
  if (file) {
    const img = document.createElement('img');
    img.className = 'mapthumb';
    img.loading = 'lazy';
    img.alt = '';
    img.onerror = () => { img.style.display = 'none'; };
    img.src = `${MAP_API}/maps/${encodeURIComponent(file)}/texture-thumb.jpg`;
    td.appendChild(img);
  }
  const name = document.createElement('span');
  name.textContent = g.map;
  td.appendChild(name);
  return td;
}

// queueSettingsCell draws the game's settings as the replay list's pills —
// the same flag reads the same everywhere. Empty, not a dash, when it has none.
function queueSettingsCell(g) {
  const td = document.createElement('td');
  td.className = 'settings';
  const wrap = document.createElement('span');
  for (const b of settingsBadges(g.settings)) {
    const pill = document.createElement('span');
    pill.className = 'badge badge-' + b.key.replace(/[^\w-]/g, '');
    pill.textContent = b.label;
    wrap.appendChild(pill);
  }
  td.appendChild(wrap);
  return td;
}

// queueGameTime is the game's start or end moment, whichever the header
// switch picked; null when the game's start is unknown (or, for the end, its
// length).
function queueGameTime(g) {
  if (g.startUnix == null) return null;
  if (queueTimeCol === 'end') return g.durationSec != null ? g.startUnix + g.durationSec : null;
  return g.startUnix;
}

// copyIdButton copies a game id to the clipboard and says so on the button
// for a moment. It is a button inside the row, so the row's expand toggle
// leaves it alone.
function copyIdButton(id) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'copyid';
  b.textContent = '⧉';
  b.title = 'Copy the game id';
  b.setAttribute('aria-label', 'Copy game id ' + id);
  b.onclick = async (ev) => {
    ev.stopPropagation();
    let ok = false;
    try {
      await navigator.clipboard.writeText(id);
      ok = true;
    } catch {
      // No async clipboard (an insecure origin, an old browser): the
      // selection-based fallback still works in most of them.
      try {
        const ta = document.createElement('textarea');
        ta.value = id;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        ta.remove();
      } catch { ok = false; }
    }
    b.textContent = ok ? '✓' : '✗';
    b.classList.toggle('done', ok);
    setTimeout(() => { b.textContent = '⧉'; b.classList.remove('done'); }, 1200);
  };
  return b;
}

// runEstimate is what a RUNNING job's Took cell shows: the estimated length of
// the whole run — how long it has been going plus what the daemon thinks is
// left. A daemon too old to report its elapsed time leaves only the countdown.
function runEstimate(p) {
  if (!p || !p.etaSec) return null;
  if (p.elapsedSec) {
    return { label: '~' + fmtDur(p.elapsedSec + p.etaSec),
             title: `estimated total: ${fmtDur(p.elapsedSec)} so far + ~${fmtDur(p.etaSec)} left` };
  }
  return { label: '~' + fmtDur(p.etaSec) + ' left', title: null };
}

// actionCell is the row's control: one "⋯" button opening a menu of what can
// be done to this job. Two entries, each offered only where it can change
// anything:
//   Disable/Enable — hold the job back, or let it go again (pending or
//     running jobs; a disabled one always, so it can be let go).
//   Retry — queue the same work again under a fresh id (finished or failed
//     jobs; a live one already covers the work). A failed job also shows it
//     as a button beside the menu ("Re-sim" for a re-simulation). The old row stays as the
//     record of the attempt. A FAILED re-sim has no other door from the
//     browser: the paste box refuses its game once it has a job row.
// A menu rather than a row of buttons because the entries grew past one and
// the cell is the narrowest thing on the page. A row with nothing to offer
// gets no button.
function actionCell(j) {
  const td = document.createElement('td');
  td.className = 'act';
  const live = j.state === 'pending' || j.state === 'processing';
  const items = [];
  // An app job is never offered to a daemon, so there is nothing to hold back.
  if ((live || j.disabled) && j.kind !== 'app') {
    items.push({
      label: j.disabled ? 'Enable' : 'Disable',
      title: j.disabled
        ? 'Let daemons pick this job up again'
        : 'Hold this job back. It will not be offered to any daemon, and the game stays out of the '
          + 'auto-queue while the row exists. A run already under way is NOT stopped — nothing here can '
          + 'reach that machine — but the row is reset so it is not simply re-offered later.',
      run: (btn) => setJobDisabled(j, !j.disabled, btn),
    });
  }
  if (!live) {
    items.push({
      label: 'Retry',
      title: j.kind === 'resim' || j.kind === 'app'
        ? 'Queue this game\'s re-simulation again, as a new job. This row stays as the record of this attempt.'
        : 'Queue this upload\'s publish again from its archived stream, as a new job.',
      run: (btn) => retryJob(j, btn),
    });
  }
  if (items.length === 0) return td;
  // A FAILED job also gets its retry as a button of its own, beside the menu:
  // it is the one action a red row is usually waiting for.
  if (j.state === 'error') {
    const rb = document.createElement('button');
    rb.type = 'button';
    rb.className = 'jobbtn jobretrybtn';
    rb.textContent = j.kind === 'resim' || j.kind === 'app' ? 'Re-sim' : 'Retry';
    rb.title = items.find(it => it.label === 'Retry').title;
    rb.onclick = (ev) => { ev.stopPropagation(); retryJob(j, rb); };
    td.appendChild(rb);
  }
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'jobbtn jobmenubtn' + (j.disabled ? ' on' : '');
  b.textContent = '⋯';
  b.title = 'Actions';
  b.setAttribute('aria-haspopup', 'menu');
  b.onclick = (ev) => {
    ev.stopPropagation(); // the row is an expand toggle; this is not that
    if (td.querySelector('.jobmenu')) { closeJobMenus(); return; }
    closeJobMenus();
    const menu = document.createElement('div');
    menu.className = 'jobmenu';
    menu.setAttribute('role', 'menu');
    for (const it of items) {
      const mi = document.createElement('button');
      mi.type = 'button';
      mi.setAttribute('role', 'menuitem');
      mi.textContent = it.label;
      mi.title = it.title;
      mi.onclick = (e) => {
        e.stopPropagation();
        closeJobMenus();
        b.disabled = true;
        b.textContent = '…';
        it.run(b);
      };
      menu.appendChild(mi);
    }
    menu.onclick = (e) => e.stopPropagation();
    td.appendChild(menu);
    b.setAttribute('aria-expanded', 'true');
    menu.querySelector('button').focus();
  };
  td.appendChild(b);
  return td;
}

// One open menu at a time; a click anywhere else, or Escape, closes it.
function closeJobMenus() {
  for (const m of document.querySelectorAll('#queuetable .jobmenu')) {
    const btn = m.parentElement.querySelector('.jobmenubtn');
    if (btn) btn.removeAttribute('aria-expanded');
    m.remove();
  }
}
document.addEventListener('click', closeJobMenus);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeJobMenus(); });

// setJobDisabled flips one job and re-reads the page, so what is shown is what
// the worker actually did rather than what the click assumed.
async function setJobDisabled(j, disabled, btn) {
  btn.disabled = true;
  btn.textContent = '…';
  try {
    const r = await fetch('/api/admin/jobs/' + encodeURIComponent(j.id) + '/disabled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disabled }),
    });
    if (r.status === 401) { adminSignedOut(); return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
  } catch (err) {
    btn.disabled = false;
    renderQueue('Could not ' + (disabled ? 'disable' : 'enable') + ' that job: ' + (err.message || err));
    return;
  }
  refreshQueue();
}

// retryJob asks for the job's work again and re-reads the page; the new row
// lands at the top as pending. A "duplicate" or "disabled" answer means a job
// already covers the game, which the message says rather than pretending a
// second one was queued.
async function retryJob(j, btn) {
  btn.disabled = true;
  btn.textContent = '…';
  let res;
  try {
    const r = await fetch('/api/admin/jobs/' + encodeURIComponent(j.id) + '/retry', { method: 'POST' });
    if (r.status === 401) { adminSignedOut(); return; }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    res = await r.json();
  } catch (err) {
    btn.disabled = false;
    renderQueue('Could not retry that job: ' + (err.message || err));
    return;
  }
  await refreshQueue();
  if (res.status === 'duplicate') renderQueue('Not queued again: a job for that game is already pending or running (' + res.job + ').');
  else if (res.status === 'disabled') renderQueue('Not queued again: a job for that game exists but is disabled (' + res.job + '). Enable it instead.');
}

function renderQueue(errMsg) {
  const rows = queuePage ? queuePage.jobs : [];
  const tbody = document.querySelector('#queuetable tbody');
  const msg = document.getElementById('queuemsg');
  tbody.textContent = '';
  for (const j of rows) {
    const tr = document.createElement('tr');
    const cell = (text, cls) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      if (text == null) td.classList.add('dim');
      td.textContent = text ?? '—';
      tr.appendChild(td);
      return td;
    };
    cell(j.createdUnix ? fmtDate(j.createdUnix) : null);
    // The game: a link once its replay is published (the bare id — the
    // shareable form; loadReplay resolves it to the served revision).
    {
      const td = document.createElement('td');
      td.className = 'game';
      // A link ONLY once the game has a replay here to open — the worker
      // says so per row (`published`: a catalog row that is not a
      // placeholder). It used to be read off replayList, which is one
      // FILTERED page of the catalog, so most published games fell through
      // to an outside link to bar-rts.com. Until then the id is plain text;
      // the gex column is the way out to the game elsewhere.
      // A backend from before the flag (the deployed worker behind
      // `npm run dev:prod`) sends none: there a finished job is the best
      // reading of "published", and a wrong guess lands on the replay
      // page's own "not simulated yet" card rather than nowhere.
      const published = j.published ?? j.state === 'done';
      const a = document.createElement(published ? 'a' : 'span');
      a.textContent = j.gameId;
      if (published) {
        a.href = replayHref(j.gameId);
        a.addEventListener('click', (ev) => {
          if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
          ev.preventDefault();
          openReplay(j.gameId);
        });
      } else {
        a.title = 'Not published yet — nothing to play';
      }
      td.appendChild(a);
      td.appendChild(copyIdButton(j.gameId));
      tr.appendChild(td);
    }
    // What the game IS, not what the job is doing with it. Joined on by the
    // worker from the catalog or the games mirror, because the jobs table
    // itself knows only an id — and a queue of bare ids cannot answer the
    // first question anyone has about a re-sim that will run for an hour:
    // is this an 8v8 worth the machine time, or a three-minute duel?
    {
      const g = j.game || {};
      tr.appendChild(queueMapCell(g));
      const at = queueGameTime(g);
      const when = cell(at != null ? fmtDateShort(at) : null, 'when');
      if (g.startUnix != null) {
        when.title = 'started ' + fmtDate(g.startUnix)
          + (g.durationSec != null ? '\nended ' + fmtDate(g.startUnix + g.durationSec) : '');
      }
      const size = cell(sizeLabel(g.gameSize), 'size');
      if (g.gameSize) size.title = g.gameSize + ' — the team spec BAR recorded';
      const dur = cell(g.durationSec ? fmtGameDuration(g.durationSec) : null, 'dur');
      if (g.durationSec) dur.title = fmtDur(g.durationSec) + ' of game time';
      tr.appendChild(queueSettingsCell(g));
    }
    // Out to gex, which is where a BAR game gets read properly. Always
    // present, unlike the Game cell's bar-rts link, which is only there while
    // the game is unpublished here.
    {
      const td = document.createElement('td');
      td.className = 'links';
      const a = document.createElement('a');
      a.className = 'ext';
      a.href = 'https://gex.honu.pw/match/' + encodeURIComponent(j.gameId);
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = 'gex';
      a.title = 'Open this game on gex.honu.pw';
      td.appendChild(a);
      tr.appendChild(td);
    }
    // What the job IS: an uploaded capture, or a re-simulation this site is
    // running itself. They wait on different daemons, so a queue that does not
    // say which is which cannot explain why one kind is moving and the other
    // is not.
    {
      const td = document.createElement('td');
      const k = document.createElement('span');
      const kind = j.kind || 'upload';
      k.className = 'kind kind-' + String(kind).replace(/[^\w-]/g, '');
      k.textContent = kind === 'resim' ? 're-sim' : kind === 'app' ? 'app' : kind;
      if (kind === 'app') k.title = 'Re-simulated in FogOfWar.exe on somebody\'s own PC';
      td.appendChild(k);
      tr.appendChild(td);
    }
    {
      const td = document.createElement('td');
      const s = document.createElement('span');
      // Held back reads as a state here even though it is stored beside one:
      // "pending" on a row nothing will ever pick up is the misleading half of
      // the truth, and the state column is what gets scanned down.
      const held = j.disabled;
      s.className = 'state state-' + (held ? 'disabled' : String(j.state).replace(/[^\w-]/g, ''));
      s.textContent = held ? 'disabled' : j.state;
      if (held) s.title = 'Held back — no daemon will pick this up. Underlying state: ' + j.state;
      td.appendChild(s);
      // WHY it failed, where the daemon could tell. It rides beside the state
      // rather than living in the message, because the one failure worth
      // spotting down a column of red rows is the one that is about the
      // MACHINE and not the game: the same replay on a bigger box would have
      // worked, so it is a fact about the host, not a verdict on the replay.
      const why = ERROR_KIND_LABELS[j.errorKind];
      if (why && !held) {
        const w = document.createElement('span');
        w.className = 'errkind';
        w.textContent = why.label;
        w.title = why.title;
        td.appendChild(w);
      }
      tr.appendChild(td);
    }
    // What the work cost. For a re-sim that is the engine's own wall time,
    // which is the whole story — the pack and the upload after it are rounding
    // error against forty minutes of simulation. Everything else the daemon
    // measured is one click away rather than seven more columns. A job still
    // RUNNING has no cost yet, so the cell answers the question a person
    // actually has about it instead: how much longer.
    {
      const s = j.stats || null;
      const p = j.progress || null;
      const headline = s ? (s.resimSec || s.tookSec || 0) : 0;
      const td = cell(headline ? fmtDur(headline) : null, 'took');
      if (s || p) {
        td.title = statsTooltip(j, s, p);
        td.classList.add('expand');
        const est = headline ? null : runEstimate(p);
        const label = headline ? fmtDur(headline) : (est ? est.label : '—');
        if (est && est.title) td.title = est.title + '\n\n' + td.title;
        td.textContent = (queueOpen.has(j.id) ? '▾ ' : '▸ ') + label;
        td.classList.remove('dim');
      }
    }
    // Age as of the READ, which the pager timestamps — nothing re-renders this
    // on its own, so the exact moment rides the tooltip. For a running job it
    // doubles as the liveness signal: the daemon healthchecks every 10 seconds,
    // so an age of minutes on a "processing" row means nobody is home.
    const upd = cell(j.updatedUnix ? fmtAgo(j.updatedUnix) : null);
    if (j.updatedUnix) upd.title = fmtDate(j.updatedUnix);
    // Detail says what went wrong, or — while the job is alive — what it is
    // doing. The two cannot collide: progress is cleared the moment a job
    // reaches a terminal state, which is the same moment an error appears.
    // A note (the worker's word on why a row looks the way it does, e.g. a
    // pasted re-sim of a game already simulated) fills it when neither does.
    const detail = cell(j.error || (j.progress ? null : j.note) || null, 'detail');
    if (j.error) detail.classList.add('error');
    else if (j.progress) fillProgressCell(detail, j.progress);
    // A finished app run whose .brp the site has not published (yet, or at
    // all) says so: the run is done, the replay is not playable until then.
    else if (j.publish && j.publish.state !== 'done') {
      detail.textContent = j.publish.state === 'error'
        ? 'Publishing failed: ' + (j.publish.error || 'unknown error')
        : 'Publishing on the site…';
      if (j.publish.state === 'error') detail.classList.add('error');
    }
    tr.appendChild(actionCell(j));
    tbody.appendChild(tr);

    // The details row, only while expanded. Clicking anywhere on the job's
    // row toggles it — except on a link, which is there to be followed.
    if (j.stats || j.progress) {
      tr.classList.add('hasstats');
      tr.addEventListener('click', (ev) => {
        // Links are there to be followed and the control is there to be
        // clicked; neither is a request to expand the row.
        if (ev.target.closest('a') || ev.target.closest('button')) return;
        if (queueOpen.has(j.id)) queueOpen.delete(j.id);
        else queueOpen.add(j.id);
        renderQueue(errMsg);
      });
      if (queueOpen.has(j.id)) tbody.appendChild(statsRow(j));
    }
  }
  // The game-time column's header is its own switch: start or end.
  const tbtn = document.getElementById('q_timecol');
  if (tbtn) {
    tbtn.textContent = queueTimeCol === 'end' ? 'Ended ⇄' : 'Started ⇄';
    tbtn.title = queueTimeCol === 'end'
      ? 'When each game ended — click to show when it started'
      : 'When each game started — click to show when it ended';
    tbtn.onclick = () => {
      queueTimeCol = queueTimeCol === 'end' ? 'start' : 'end';
      try { localStorage.setItem('barreplay.queuetime', queueTimeCol); } catch { /* per-visit only */ }
      renderQueue(errMsg);
    };
  }
  // Counts come from the server, over the whole table — one window of rows
  // cannot say how many jobs are in flight, and claiming otherwise from what
  // fits on screen is exactly the lie the pager exists to avoid.
  const total = queuePage ? queuePage.total : 0;
  const active = queuePage ? queuePage.active : 0;
  const badge = document.getElementById('navqueue');
  if (badge) badge.textContent = active ? String(active) : '';

  const pager = document.getElementById('queuepager');
  pager.style.display = queuePage ? 'flex' : 'none';
  if (queuePage) {
    // The read time is a CLOCK time, not "12s ago": nothing re-renders this
    // line on its own, so a relative age would freeze at the moment of the
    // read and quietly become false.
    const read = queueReadAt ? ' · read at ' + new Date(queueReadAt).toLocaleTimeString() : '';
    const range = document.getElementById('q_range');
    range.textContent = rows.length
      ? `${queueOffset + 1}–${queueOffset + rows.length} of ${total}${read}`
      : `no jobs${read}`;
    if (queueInstall) {
      range.textContent = `install ${queueInstall.slice(0, 8)}… · ` + range.textContent + ' · ';
      const all = document.createElement('button');
      all.className = 'linkish';
      all.textContent = 'show all jobs';
      all.addEventListener('click', () => { queueInstall = null; queueOffset = 0; refreshQueue(); });
      range.appendChild(all);
    }
    document.getElementById('q_prev').disabled = queueOffset <= 0;
    document.getElementById('q_next').disabled = queueOffset + rows.length >= total;
  }

  const text = errMsg || (rows.length ? '' :
    'Nothing in the queue. Paste a replay link to re-simulate one nobody uploaded, and it shows up here until a daemon has published it.');
  msg.style.display = text ? '' : 'none';
  msg.textContent = text;
}

// ---- point-of-view marking -------------------------------------------------
// A capture is either a spectator's (every team visible) or one player's (their
// side plus whatever it scouted). The .brp records this only for captures made
// by widget versions that write the recorder fields; for everything else it is
// unknowable after the fact, so the header offers an explicit marking. The
// control writes POST /api/admin/replays/<id>/view, which only the Worker backend
// implements — the Go dev server serves the same catalog read-only, so a
// missing route disables the control rather than looking broken.

function viewLabel(view, ally) {
  if (view === 'full') return 'sees all teams';
  if (view === 'ally') return 'ally ' + ally;
  if (view === 'unknown') return 'unknown';
  return 'not marked';
}

// initViewMark fills the select from the replay's own ally teams and shows the
// current marking. gameId is the BARE catalog id (rows are keyed by it, not by
// the revisioned id the pieces are served under). Admin-only (a sign-in),
// like the list's settings-refresh button: it rewrites a row every viewer
// shares, so it is maintenance, not a per-visitor viewing preference.
async function initViewMark(gameId) {
  const box = document.getElementById('viewmark');
  const sel = document.getElementById('viewsel');
  const status = document.getElementById('viewstatus');
  if (!adminMode()) { box.style.display = 'none'; return; }
  box.style.display = '';
  status.className = '';
  status.textContent = '';

  const allies = [...new Set((data.teams || []).map(t => t.ally))].sort((a, b) => a - b);
  sel.innerHTML = '';
  const opt = (value, text) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    sel.appendChild(o);
  };
  opt('', '— not marked —');
  opt('full', 'Spectator — sees all teams');
  allies.forEach(a => opt('ally:' + a, 'One side — ally ' + a));
  opt('unknown', 'Unknown');

  // One indexed row lookup (?id= is a PK-prefix seek), exactly like
  // resolveReplayFile — this used to fetch the WHOLE catalog to find one
  // row, a full table read per replay open for anyone signed in.
  let row = null;
  try {
    const r = await fetch('/api/replays?' + new URLSearchParams({ id: gameId, limit: '2' }));
    if (r.ok) {
      const rows = await r.json();
      // ?id= matches by PREFIX; only the row whose id IS this id answers.
      row = (Array.isArray(rows) ? rows.find(e => e.id === gameId) : null) || null;
    }
  } catch { /* offline or no catalog: leave the control at "not marked" */ }

  if (!row) {
    // No catalog row means nothing to write to (an uploaded-but-unregistered
    // replay), so offer nothing rather than a control that always 404s.
    box.style.display = 'none';
    return;
  }
  sel.value = row.view === 'ally' ? 'ally:' + row.uploaderAlly : (row.view || '');
  status.textContent = sel.value === '' ? '' : '✓';

  sel.onchange = async () => {
    const v = sel.value;
    if (v === '') return;                       // the placeholder is not a marking
    const body = v.startsWith('ally:')
      ? { view: 'ally', ally: Number(v.slice(5)) }
      : { view: v };
    status.className = '';
    status.textContent = 'saving…';
    sel.disabled = true;
    try {
      const r = await fetch(`/api/admin/replays/${encodeURIComponent(gameId)}/view`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (r.status === 401) { adminSignedOut(); status.className = 'error'; status.textContent = 'sign-in required'; }
      else if (r.ok) {
        status.className = 'ok';
        status.textContent = '✓ ' + viewLabel(body.view, body.ally);
      } else {
        const e = await r.json().catch(() => ({}));
        status.className = 'err';
        status.textContent = r.status === 404 ? 'not supported here' : (e.error || `HTTP ${r.status}`);
      }
    } catch (err) {
      status.className = 'err';
      status.textContent = String(err);
    } finally {
      sel.disabled = false;
    }
  };
}

// hideHome is the list giving way to a replay. The replay page's layout goes
// on at once rather than when loadReplay gets to applyReplayTab: the menu is
// already showing, and without its grid it would sit above the header for
// as long as the replay's revision takes to resolve.
function hideHome() {
  document.body.classList.remove('home');
  document.body.classList.add('replay-page');
  document.getElementById('home').style.display = 'none';
  document.getElementById('rail').style.display = '';
  markRail();
}

function renderHome(errMsg) {
  const tbody = document.querySelector('#hometable tbody');
  const msg = document.getElementById('homemsg');
  tbody.textContent = '';
  // The Players header doubles as a switch between the rosters and the lobby
  // name (joined server-side from the games mirror). Only offered when the
  // backend sends the field at all — a backend without the games mirror omits
  // it wholesale, and a header that toggles to a column of dashes is worse
  // than none. The
  // key is the tell, not the value: an unmatched game arrives as
  // lobbyName:null, which still means the backend plays. A ?col=lobby URL on
  // a backend without the field renders players and leaves the param alone,
  // the same way ?tab=queue degrades — the link keeps meaning what it says
  // where it can.
  const hasLobby = replayList.some((e) => e.lobbyName !== undefined);
  const colMode = hasLobby ? playersColumn() : 'players';
  {
    const th = document.getElementById('h_players');
    th.classList.toggle('swappable', hasLobby);
    if (hasLobby) {
      th.textContent = colMode === 'players' ? 'Players ⇄' : 'Lobby ⇄';
      th.title = colMode === 'players' ? 'show lobby names' : 'show players';
      th.onclick = () => {
        const u = new URL(location.href);
        if (colMode === 'players') u.searchParams.set('col', 'lobby');
        else u.searchParams.delete('col');
        history.replaceState(null, '', u);
        renderHome();
      };
    } else {
      th.textContent = 'Players';
      th.title = '';
      th.onclick = null;
    }
  }
  for (const e of replayList) {
    const tr = document.createElement('tr');
    // A PLACEHOLDER row is a game the pipeline is working on: it is in the
    // list so the work is visible, but there is nothing published to open
    // yet. Such a row gets no links at all — not a dead one, not one that
    // 404s — so nothing about it invites a click. `placeholder` is absent
    // from a catalog with no pipeline behind it, hence the truthiness test
    // rather than a comparison.
    const openable = !e.placeholder;
    if (!openable) tr.className = 'unopenable';
    // Every cell holds a real link to the replay's URL, so the row behaves
    // like an <a>: middle/ctrl/cmd-click opens a new tab, right-click offers
    // "open in new tab", and a plain click is intercepted below for SPA
    // navigation (pushState, so the back button returns to this list).
    // The link carries the BARE game id — the shareable form; loadReplay
    // resolves it to the current revision — and only an explicit alt-upload
    // link (below) names a revision outright.
    const href = openable ? replayHref(e.id) : null;
    // linkish is that <a> — or a plain <span> when the row has nowhere to go,
    // so every cell below keeps its markup shape without caring which it is.
    const linkish = () => {
      if (!openable) return document.createElement('span');
      const a = document.createElement('a');
      a.href = href;
      return a;
    };
    const cell = (text, cls) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      if (text == null) td.classList.add('dim');
      const a = linkish();
      a.textContent = text ?? '—';
      td.appendChild(a);
      tr.appendChild(td);
      return td;
    };
    cell(e.startUnix ? fmtDateShort(e.startUnix) : null);
    cell(e.durationSec != null ? fmtGameDuration(e.durationSec) : null);
    // Map: a small terrain thumbnail from BAR's maps API next to the name.
    // The API keys on the map's ARCHIVE file name; rows the games mirror
    // knows carry it (e.mapFile), the rest fall back to the same guess the
    // viewer's terrain loader tries first (right for ~85% of maps) — and a
    // wrong guess just 404s, which onerror turns into no thumbnail rather
    // than a broken-image glyph. lazy, so a page of 50 rows doesn't fetch
    // 50 images the moment it renders.
    {
      const td = document.createElement('td');
      td.className = 'map';
      if (e.map == null) td.classList.add('dim');
      const a = linkish();
      const file = e.mapFile ?? (e.map ? mapFileGuess(e.map) : null);
      if (file) {
        const img = document.createElement('img');
        img.className = 'mapthumb';
        img.loading = 'lazy';
        img.alt = '';
        img.onerror = () => { img.style.display = 'none'; };
        img.src = `${MAP_API}/maps/${encodeURIComponent(file)}/texture-thumb.jpg`;
        a.appendChild(img);
      }
      const s = document.createElement('span');
      s.textContent = e.map ?? '—';
      a.appendChild(s);
      td.appendChild(a);
      tr.appendChild(td);
    }
    {
      const td = cell(sizeLabel(e.gameSize), 'size');
      if (e.gameSize) td.title = e.gameSize + ' — the team spec BAR recorded';
    }
    // Players: each side's top names by OS — three per side for a two-team
    // game, one when there are more sides. The side whose client recorded
    // the current upload is marked; the full known roster (with OS) rides
    // each side's tooltip.
    {
      const td = document.createElement('td');
      td.className = 'players';
      const a = linkish();
      const groups = Array.isArray(e.players) ? e.players : [];
      if (colMode === 'lobby') {
        // The column's other face: the lobby name the game was played under.
        // A dash is honest here — most rows predate the poll, and a name can
        // only ever be observed live.
        if (e.lobbyName == null) {
          td.classList.add('dim');
          a.textContent = '—';
        } else {
          a.textContent = e.lobbyName;
          a.title = e.lobbyName;
        }
      } else if (!groups.length) {
        td.classList.add('dim');
        a.textContent = '—';
      } else {
        const per = groups.length === 2 ? 3 : 1;
        const { shown: sides, hidden } = sidesShown(groups);
        sides.forEach((g, i) => {
          if (i) {
            const sep = document.createElement('span');
            sep.className = 'vs';
            sep.textContent = 'v';
            a.appendChild(sep);
          }
          const s = document.createElement('span');
          s.className = 'side';
          // Same per-ally colour family the viewer assigns (assignColors):
          // side i gets ALLY_HUES[i], groups being ally-ascending like there.
          s.style.color = `hsl(${ALLY_HUES[i % ALLY_HUES.length]} 62% 62%)`;
          const shown = (g.players || []).slice(0, per);
          let text = shown.map(p => p.name).join(', ');
          if (g.count > shown.length) text += ` +${g.count - shown.length}`;
          s.textContent = text;
          let tip = (g.players || [])
            .map(p => (p.os != null ? `${p.name} (${p.os.toFixed(1)})` : p.name))
            .join('\n');
          if (g.count > (g.players || []).length) tip += `\n+${g.count - g.players.length} more`;
          if (e.uploaderAlly != null && e.uploaderAlly === g.ally) {
            s.classList.add('uploader');
            tip += '\n◉ this side recorded the replay';
          }
          s.title = tip;
          a.appendChild(s);
        });
        if (hidden) a.appendChild(moreSidesSpan(hidden));
      }
      td.appendChild(a);
      tr.appendChild(td);
    }
    // External links for this game (class "ext" exempts them from the row's
    // SPA click handling — the browser follows them natively, in a new tab).
    {
      const td = document.createElement('td');
      td.className = 'links';
      const ext = [
        ['gex', 'https://gex.honu.pw/match/' + encodeURIComponent(e.id)],
        ['BAR', 'https://bar-rts.com/replays/' + encodeURIComponent(e.id)],
      ];
      for (const [label, url] of ext) {
        const a = document.createElement('a');
        a.className = 'ext';
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = label;
        td.appendChild(a);
      }
      // Other uploads of this game: every published revision except the
      // current one keeps playing at its own ?replay= (nothing is ever
      // deleted), labelled by the side that recorded it. Internal links —
      // the row click handler routes them through the SPA.
      const cur = urlId(e);
      for (const u of (e.uploads || [])) {
        if (!u.rid || u.rid === cur) continue;
        const a = document.createElement('a');
        a.className = 'alt';
        a.href = replayHref(u.rid);
        a.textContent = u.ally != null ? `alt·T${u.ally + 1}` : 'alt';
        a.title = 'another upload of this game' + (u.ally != null ? ` (recorded by team ${u.ally + 1})` : '');
        td.appendChild(a);
      }
      tr.appendChild(td);
    }
    // Settings badges (empty cell — not a dash — when the entry has none).
    {
      const td = document.createElement('td');
      td.className = 'settings';
      const a = linkish();
      // FIRST, ahead of every game-settings badge: the pipeline is working on
      // this game right now. It is not a setting — it is why the row is here
      // at all, or why an existing replay is about to gain a revision — so it
      // leads, and it is styled to be impossible to skim past. Derived from
      // the jobs table on the server, so it disappears by itself the moment
      // the job stops running.
      if (e.processing) {
        const s = document.createElement('span');
        s.className = 'badge badge-processing';
        // The job's live percent when it reports one (a re-sim mid-simulation);
        // the bare word covers the phases with nothing to measure yet.
        s.textContent = e.processingPercent != null ? `processing: ${e.processingPercent}%` : 'processing';
        s.title = 'a job is re-simulating or packing this game right now';
        a.appendChild(s);
      }
      for (const b of settingsBadges(e.settings)) {
        const s = document.createElement('span');
        s.className = 'badge badge-' + b.key.replace(/[^\w-]/g, '');
        s.textContent = b.label;
        a.appendChild(s);
      }
      td.appendChild(a);
      tr.appendChild(td);
    }
    cell(e.sizeBytes != null ? fmtSize(e.sizeBytes) : null, 'num data');
    // Admin column (admin mode only): re-derive the row's settings badges
    // from the BAR API's stored modoptions, no repack/re-upload needed.
    {
      const td = document.createElement('td');
      td.className = 'admin';
      if (adminMode()) {
        const btn = document.createElement('button');
        btn.className = 'refresh';
        btn.textContent = '⟳';
        btn.title = 're-fetch game settings & players from the BAR API';
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          btn.disabled = true;
          btn.textContent = '…';
          try {
            const r = await fetch(`/api/admin/replays/${encodeURIComponent(e.id)}/refresh-settings`, { method: 'POST' });
            if (r.status === 401) { adminSignedOut(); return; }
            const body = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
            e.settings = body.settings;
            // players stays untouched when the API named nobody (the server
            // keeps the stored roster too).
            if (body.players) e.players = body.players;
            renderHome();
          } catch (err) {
            btn.disabled = false;
            btn.textContent = '⟳';
            renderHome(`settings refresh for ${e.id} failed: ${err.message || err}`);
          }
        });
        td.appendChild(btn);
      }
      tr.appendChild(td);
    }
    tr.addEventListener('click', (ev) => {
      // External links keep their native behaviour entirely; so does the
      // admin refresh button (its own handler stops propagation, this is
      // just belt and braces).
      if (ev.target.closest && ev.target.closest('a.ext, button.refresh')) return;
      // Only hijack a plain left-click; modified clicks keep the browser's
      // native link behaviour (new tab / new window).
      if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      // An alternate-upload link opens ITS revision instead of the row's.
      const alt = ev.target.closest && ev.target.closest('a.alt');
      if (alt) {
        const u = new URL(alt.href, location.href);
        const m = REPLAY_PATH_RE.exec(u.pathname);
        openReplay(m ? m[1] : u.searchParams.get('replay'));
        return;
      }
      // Nothing to open: the row is a game being worked on. (Its alt links,
      // if it somehow had any, are handled above — a published revision is
      // always openable.)
      if (!openable) return;
      openReplay(e.id);
    });
    tbody.appendChild(tr);
  }
  document.body.classList.toggle('admin-mode', adminMode());
  renderPager();
  const filtered = filterQuery() !== '';
  const count = document.getElementById('f_count');
  // A total only when the listing IS the total: once it is paged, the rows in
  // hand are one page and saying "50 replays" would be a plain untruth. The
  // pager's range says where you are instead.
  if (count) {
    count.textContent = homePage === 0 && !homeHasNext
      ? `${replayList.length} ${filtered ? 'matching' : 'replays'}`
      : '';
  }
  // The listing is fetched only when this view is first shown, so an empty
  // table before it arrives means "still loading", not "nothing to show".
  const text = errMsg || (replayList.length ? '' : (!homeDataLoaded
    ? 'Loading replays…'
    : homePage > 0
      ? 'Nothing on this page any more — go back a page.'
      : filtered
        ? 'No replays match these filters.'
        : 'No replays yet.'));
  msg.style.display = text ? '' : 'none';
  msg.textContent = text;
}

// ---- admin mode (Cloudflare Access) -----------------------------------------
// Admin mode is BEING SIGNED IN, nothing else: probeAdmin asks GET
// /api/admin/me once at boot, and adminMode() is true only when that answered
// 200, i.e. the browser carries a Cloudflare Access cookie for a person the
// worker's Access policy allows (src/worker/access.ts). It unlocks the
// maintenance controls — the Queue and SQL sections, the list's
// settings-refresh button, the viewer header's POV marking, the re-sim paste
// box — all of which edit or expose state every visitor shares, and every
// one of which calls a route under /api/admin/, which the worker gates by
// that prefix. A 401 leaves a quiet "sign in" link in the header, whose
// path goes through the one route Access protects (/admin/login) and back to
// this page. A 404 is a backend with no login and no admin routes (a plain
// static host), and the header says nothing.
let adminUser = null; // {email, via} once /api/admin/me answers 200

function adminMode() {
  return adminUser !== null;
}

async function probeAdmin() {
  adminUser = null;
  let r;
  try {
    r = await fetch('/api/admin/me', { cache: 'no-store' });
  } catch {
    renderAdminNote('signed-out');
    return;
  }
  if (r.ok) {
    adminUser = await r.json().catch(() => ({ email: null, via: 'access' }));
    renderAdminNote();
  } else if (r.status === 401) {
    const body = await r.json().catch(() => ({}));
    renderAdminNote(body.configured === false ? 'unconfigured' : 'signed-out');
  } else {
    renderAdminNote('none'); // 404: no login here
  }
  // Here and not only where the tables render: the menu's admin entries
  // show on every page, and a replay opened directly renders no table.
  document.body.classList.toggle('admin-mode', adminMode());
}

// adminLoginHref: the login path with the current page as the destination,
// so signing in lands back on the page that offered it (the server keeps it
// on-site).
function adminLoginHref() {
  return '/admin/login?next=' + encodeURIComponent(location.pathname + location.search);
}

// adminSignedOut is what every admin fetch calls on a 401: the cookie has
// expired (or was never there for a link opened in another browser), so the
// controls come off and the header offers the sign-in again.
function adminSignedOut() {
  if (adminUser === null) return;
  adminUser = null;
  document.body.classList.remove('admin-mode');
  renderAdminNote('signed-out');
  applyHomeTab();
}

const RAIL_ICON_SIGN_IN = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11 4 H15.5 V16 H11 M3.5 10 H11.5 M8.5 7 L11.5 10 L8.5 13"/></svg>';
const RAIL_ICON_WARN = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3.5 L17.5 16.5 H2.5 Z M10 8.5 V12 M10 14.2 h.01"/></svg>';

// renderAdminNote fills the admin corner at the foot of the left menu: the
// signed-in admin's initial over a sign-out entry, or a muted sign-in entry,
// or — on a deployment whose login is not configured — a warning whose
// tooltip says why. Nothing at all on a backend with no login. The menu is
// 72px wide, so who is signed in rides the tooltip rather than the label.
function renderAdminNote(state) {
  const el = document.getElementById('adminnote');
  if (!el) return;
  el.textContent = '';
  el.className = '';
  const entry = (tag, label, title) => {
    const item = document.createElement(tag);
    item.className = 'railitem';
    item.title = title;
    const text = document.createElement('span');
    text.textContent = label;
    el.append(item);
    return [item, text];
  };
  if (adminUser) {
    const who = adminUser.email || adminUser.via || 'admin';
    const [a, text] = entry('a', 'Sign out', 'Signed in as ' + who + '. Click to sign out.');
    a.href = '/admin/logout';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.textContent = String(who).charAt(0).toUpperCase();
    a.append(avatar, text);
  } else if (state === 'unconfigured') {
    el.className = 'error';
    const [item, text] = entry('span', 'No login',
      'Admin login is not configured on this deployment (ACCESS_TEAM_DOMAIN / ACCESS_AUD).');
    item.innerHTML = RAIL_ICON_WARN;
    item.append(text);
  } else if (state === 'none') {
    el.style.display = 'none';
    return;
  } else {
    const [a, text] = entry('a', 'Sign in', 'Sign in as an admin');
    // The destination is the page the reader is on when they click, which
    // the menu (shown on every page) cannot know when it is drawn.
    a.href = adminLoginHref();
    a.addEventListener('click', () => { a.href = adminLoginHref(); });
    a.innerHTML = RAIL_ICON_SIGN_IN;
    a.append(text);
  }
  el.style.display = '';
}
// replayHref is the shareable URL for one replay: /replays/<id>, keeping the
// current query (?gl=, ?col= and the filters carry over) minus the
// legacy replay/tab params the path now expresses.
function replayHref(id) {
  const u = new URL(location.href);
  u.pathname = '/replays/' + ridPath(id);
  u.searchParams.delete('replay');
  u.searchParams.delete('tab');
  return u.pathname + u.search;
}

// A replay page path: /replays/<gameId> (the canonical link), or one specific
// upload's /replays/<rid> — flat for those published before month folders,
// /replays/<YYYY-MM>/<name> (or undated/<name>) since.
const REPLAY_PATH_RE = /^\/replays\/((?:(?:\d{4}-(?:0[1-9]|1[0-2])|undated)\/)?[A-Za-z0-9_-]{1,128})$/;

// replayFromURL reads which replay the URL names: the canonical path form
// (/replays/<id>) first, then the legacy ?replay= query form, which every
// link shared before the path scheme still carries. Null when the URL names
// none (the landing page and its sections).
function replayFromURL() {
  const m = REPLAY_PATH_RE.exec(String(location.pathname || ''));
  if (m) return m[1];
  return new URLSearchParams(location.search).get('replay');
}

// The known settings flags (from the uploader's modoptions distillation) in
// display order, with their badge labels. A `true` third element renders the
// label alone even for a string-valued flag (the value is a lobby detail the
// list doesn't need); unknown keys fall back to "key: value" so a future flag
// is never silently dropped. The key also becomes a badge-<key> CSS class for
// per-flag colours (lava, mods).
const SETTINGS_BADGES = [
  ['ranked', 'ranked'],
  ['unranked', 'unranked'],
  ['lava', 'lava'],
  ['mods', 'mods'],
  ['zombies', 'zombies'],
  ['ruins', 'ruins'],
  ['quickStart', 'quick start', true],
  ['comBuilders', 'base builder', true],
  ['noNukes', 'no nukes'],
  ['noLrpc', 'no lrpc'],
  ['noEndgameLrpc', 'no endgame lrpc'],
];

// Flags the catalog records but the list deliberately doesn't badge (too
// common to be news). Kept in the data so this stays a display choice.
const HIDDEN_SETTINGS = new Set(['scavUnits', 'extraUnits', 'noAir']);

// settingsBadges turns a catalog entry's settings object into badges:
// [{key, label}]. Suppressions: the HIDDEN_SETTINGS flags never show,
// `mods` is implied noise next to lava/zombies (those game modes ship as
// tweak blobs, which is exactly what `mods` detects), and akumu zombies
// imply the lava — its badge already says it all.
function settingsBadges(settings) {
  if (!settings || typeof settings !== 'object') return [];
  const out = [];
  const seen = new Set(HIDDEN_SETTINGS);
  for (const [key, label, valueless] of SETTINGS_BADGES) {
    const v = settings[key];
    if (v === undefined || v === false) continue;
    const suppressed =
      (key === 'mods' && (settings.lava || settings.zombies)) ||
      (key === 'lava' && settings.zombies === 'akumu');
    if (suppressed) {
      seen.add(key); // suppressed, not unknown — keep it out of the fallback
      continue;
    }
    seen.add(key);
    out.push({ key, label: v === true || valueless ? label : `${label}: ${v}` });
  }
  for (const [key, v] of Object.entries(settings)) {
    if (seen.has(key) || v === false || v === undefined) continue;
    out.push({ key, label: v === true ? key : `${key}: ${v}` });
  }
  return out;
}

// ---- drag&drop publishing --------------------------------------------------
// A dropped .brepstream or .brp POSTs to /api/upload; the worker archives it and
// records an ingest job, the Go daemon publishes it, and we poll the job
// until the replay is ready to open. The same front-end also runs against
// backends without the upload API (a plain static host) — there the attempt
// fails with a clear message.
const MAX_UPLOAD_BYTES = 150 << 20; // mirrors the worker's /api/upload cap (MAX_UPLOAD)

function initUpload() {
  const zone = document.getElementById('dropzone');
  const input = document.getElementById('dropfile');
  if (!zone || !input) return;

  // Neutralize the browser's default file-drop navigation everywhere, and
  // light the dropzone up while a drag is anywhere over the window.
  let depth = 0;
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (++depth === 1 && document.body.classList.contains('home')) zone.classList.add('drag');
  });
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) { depth = 0; zone.classList.remove('drag'); }
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    zone.classList.remove('drag');
    if (!document.body.classList.contains('home')) return;
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) uploadStream(file);
  });
  input.addEventListener('change', () => {
    if (input.files[0]) uploadStream(input.files[0]);
    input.value = '';
  });
}

function uploadStatus(text, cls) {
  const el = document.getElementById('dropstatus');
  el.style.display = text ? '' : 'none';
  el.className = cls || '';
  el.textContent = text || '';
}

function uploadStream(file) {
  if (file.size > MAX_UPLOAD_BYTES) {
    uploadStatus(`${file.name} is too large (${fmtSize(file.size)}; the limit is ${fmtSize(MAX_UPLOAD_BYTES)})`, 'error');
    return;
  }
  // Wrong extensions still go through — the server sniffs the actual header.
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/upload');
  xhr.responseType = 'json';
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) uploadStatus(`uploading ${file.name}… ${Math.round(100 * e.loaded / e.total)}%`);
  };
  xhr.onerror = () => uploadStatus('upload failed: network error', 'error');
  xhr.onload = () => {
    if (xhr.status === 404 || xhr.status === 405) {
      uploadStatus('this server does not accept uploads — publish with: go run ./cmd/pack -upload r2 <capture>', 'error');
      return;
    }
    const resp = xhr.response || {};
    if (xhr.status !== 200) {
      uploadStatus('upload rejected: ' + (resp.error || `HTTP ${xhr.status}`), 'error');
      return;
    }
    uploadStatus('uploaded — queued for processing…');
    refreshQueue(); // the job this page just created; still an event, not a timer
    pollJob(resp.job, resp.gameId, uploadStatus, {
      waiting: 'queued — waiting for the ingest daemon (the upload is safe and will be processed when it runs)…',
    });
  };
  uploadStatus(`uploading ${file.name}…`);
  xhr.send(file);
}

// pollJob follows one ingest job until the daemon reports done/error, writing
// what it sees through `status` (the dropzone's line, or the re-sim box's).
//
// The pacing is the caller's because the two jobs live on completely different
// clocks. An upload is packed in seconds and you are sitting there waiting to
// watch it, so it polls fast and OPENS the replay when it lands. A re-sim runs
// the engine for the better part of an hour: at the same 2s that would be well
// over a thousand requests, and being thrown into playback long after you
// queued a batch is not what you asked for — so it backs off and just says it
// published.
async function pollJob(job, gameId, status, opts) {
  const o = opts || {};
  const fast = o.intervalMs || 2000;
  const slow = o.slowIntervalMs || fast;
  const started = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, Date.now() - started > 60_000 ? slow : fast));
    if (o.stop && o.stop()) return; // the page moved on
    let j;
    try {
      const r = await fetch('/api/jobs/' + encodeURIComponent(job));
      if (!r.ok) continue;
      j = await r.json();
    } catch (_) {
      continue;
    }
    if (j.state === 'error') {
      status('processing failed: ' + (j.error || 'unknown error'), 'error');
      refreshQueue(); // the failure is now on the row too
      return;
    }
    if (j.state === 'done' && o.onDone) {
      status(o.published || 'published', 'ok');
      o.onDone();
      return;
    }
    if (j.state === 'done') {
      status(o.published || 'published', 'ok');
      try {
        // reloadList assigns and renders — and returns to the first page,
        // which is where a just-published replay is.
        await reloadList();
      } catch (_) { /* the replay still published; the list just didn't refresh */ }
      const e = replayList.find((x) => x.id === gameId) ||
        replayList.find((x) => x.id.startsWith(gameId + '-'));
      if (e && o.autoOpen !== false) openReplay(e.id);
      return;
    }
    if (j.state === 'processing') {
      status(typeof o.processing === 'function' ? o.processing(j) : (o.processing || 'processing…'));
    } else if (Date.now() - started > 60_000) {
      status(o.waiting || 'queued — waiting for a daemon…');
    }
  }
}

// ---- re-sim requests -------------------------------------------------------
// The other way into the pipeline, for a game NOBODY recorded: paste its replay
// link and the engine host re-simulates it. `bringest -resim` otherwise finds
// its own work by scanning the catalog for one-sided uploads, which by
// construction cannot see a game that was never uploaded at all.
//
// The box lives in the admin-only Queue section, because a request costs
// somebody's machine the better part of an hour; the route behind it is open,
// like the row-refresh and point-of-view controls next to it.
function resimStatus(text, cls) {
  const el = document.getElementById('resimstatus');
  if (!el) return;
  el.style.display = text ? '' : 'none';
  el.className = cls || '';
  el.textContent = text || '';
}

function initResim() {
  const input = document.getElementById('resimlink');
  const go = document.getElementById('resimgo');
  if (!input || !go) return;
  go.addEventListener('click', () => submitResim());
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitResim(); }
  });
}

async function submitResim() {
  const input = document.getElementById('resimlink');
  const go = document.getElementById('resimgo');
  const link = (input.value || '').trim();
  if (!link) { resimStatus('Paste a replay link first.', 'error'); return; }
  go.disabled = true;
  resimStatus('requesting…');
  let r, resp;
  try {
    r = await fetch('/api/admin/resim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ link }),
    });
    resp = await r.json().catch(() => ({}));
  } catch (err) {
    go.disabled = false;
    resimStatus('request failed: ' + (err.message || err), 'error');
    return;
  }
  go.disabled = false;
  if (r.status === 401) {
    adminSignedOut();
    resimStatus('admin sign-in required — see the header.', 'error');
    return;
  }
  if (r.status === 404 || r.status === 405) {
    // Same reflex as the queue's own missing-route handling: a backend without
    // the endpoint will not grow one while the page is open.
    if (resp && resp.error && resp.gameId) {
      resimStatus(resp.error, 'error'); // the BAR API not knowing the game, not a missing route
    } else {
      const box = document.getElementById('resimbox');
      if (box) box.style.display = 'none';
    }
    return;
  }
  if (!r.ok) {
    resimStatus(resp.error || `request rejected: HTTP ${r.status}`, 'error');
    return;
  }
  input.value = '';
  if (resp.status === 'in-catalog') {
    // Recorded, not run: the row is on the queue page, disabled, carrying
    // the note. Enabling it there is how to have it re-simulated anyway.
    resimStatus(`${resp.gameId}: ${resp.note || 'already simulated'} — added to the queue disabled; enable it to re-simulate anyway.`, 'ok');
    refreshQueue();
    return;
  }
  resimStatus(resp.status === 'duplicate'
    ? `${resp.gameId} is already queued — following that request.`
    : `${resp.gameId} queued for re-simulation — this takes the engine host a while.`, 'ok');
  refreshQueue();
  // No auto-open: a re-sim lands tens of minutes later, by which time being
  // thrown into playback is an interruption rather than the thing asked for.
  pollJob(resp.job, resp.gameId, resimStatus, {
    slowIntervalMs: 30_000,
    autoOpen: false,
    processing: `${resp.gameId}: re-simulating…`,
    waiting: `${resp.gameId}: queued — waiting for an engine host to pick it up…`,
    published: `${resp.gameId} published — it is in the replay list now.`,
  });
}

// openReplay leaves the home view and starts playback of one replay,
// PUSHING a history entry (navigation, not a tweak: back must return to
// where the user was — the list, or the previously watched replay).
// ---- Replay / Summary tabs -------------------------------------------------
// A replay page has two tabs, the sub menu under Replays in the left menu
// (index.html #replaytabs): the playback, and the game SUMMARY — charts and
// map stories computed once per published revision by internal/insights and
// stored beside it as replays/<rid>.insights<N>.json. The summary itself is a
// separate library (worker/src/summary/, bundled by the Vite summary-bundle
// plugin into the module named by window.__SUMMARY_JS__) that knows nothing
// about this file: it is handed the insights and an onSeek callback, which is
// how a click on a chart jumps the replay to that moment. It is imported the
// first time a Summary tab opens, so a visit that never opens one never
// downloads it.
//
// The tab lives in the URL as ?tab=summary (absent = the replay), pushed as
// navigation so back returns from the summary to the playback. A path segment
// (/replays/<id>/summary) was avoided: a second segment under /replays/ is a
// chunk, and the worker sends it to R2.
// The insights file versions this page reads, newest first (src/summary
// INSIGHTS_VERSIONS): a revision whose newer file is not built yet falls back
// to the one it has.
const INSIGHTS_VERSIONS = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1];
let summaryModule = null;   // Promise of the imported library
let summaryFor = null;      // currentFile the #summary pane was filled for
let summaryHandle = null;   // the mounted summary, for destroy()

function replayTab() {
  return new URLSearchParams(location.search).get('tab') === 'summary' ? 'summary' : 'replay';
}

function setReplayTab(tab) {
  const u = new URL(location.href);
  if (tab === 'summary') u.searchParams.set('tab', 'summary');
  else u.searchParams.delete('tab');
  if (u.href !== location.href) history.pushState(null, '', u);
  applyReplayTab();
}

// replayTabHref is the link behind a tab: this page with the tab set, so a
// middle-click opens it in a new browser tab. A ?f= seek is dropped, since it
// was this visit's starting point, not the tab's.
function replayTabHref(tab) {
  const u = new URL(location.href);
  u.searchParams.delete('f');
  if (tab === 'summary') u.searchParams.set('tab', 'summary');
  else u.searchParams.delete('tab');
  return u.pathname + u.search;
}

function applyReplayTab() {
  const tab = replayTab();
  document.body.classList.toggle('summary-tab', tab === 'summary');
  // The page's own layout: the left menu, and the sidebar as a full-height
  // column beside the map (style.css body.replay-page).
  document.body.classList.add('replay-page');
  document.getElementById('rail').style.display = '';
  markRail();
  for (const a of document.querySelectorAll('#replaytabs a')) {
    const on = a.dataset.rtab === tab;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
    a.href = replayTabHref(a.dataset.rtab);
  }
  // The phone's own pills (index.html #mapnav, #summaryback) link the same way.
  for (const a of document.querySelectorAll('#mapsummary, #summaryback')) a.href = replayTabHref(a.dataset.rtab);
  if (tab === 'summary') {
    summarySeen();
    stopPlay();
    showSummary(); // the map window opens only when a moment is clicked
  } else if (clip) {
    closeClip(true); // carry on from the clip, where it was
  } else if (data) {
    resize(); // the canvases were display:none while the summary showed
    show();
  }
}

// leaveReplayTabs is the replay page's tabs going away under the list: a
// Summary left open (and any clip playing over it) would otherwise render
// below the list, since its pane is shown by a body class, not by the page.
function leaveReplayTabs() {
  if (clip) closeClip(false);
  document.body.classList.remove('summary-tab', 'replay-page', 'no-replay');
}

function resetSummary() {
  if (clip) closeClip(false);
  if (summaryHandle) summaryHandle.destroy();
  summaryHandle = null;
  summaryFor = null;
  document.getElementById('summary').textContent = '';
}

// summaryMessage fills the pane with one line of text instead of a summary.
function summaryMessage(text) {
  if (summaryHandle) summaryHandle.destroy();
  summaryHandle = null;
  const el = document.getElementById('summary');
  el.textContent = '';
  const p = document.createElement('p');
  p.className = 'summarymsg';
  p.textContent = text;
  el.append(p);
}

async function showSummary() {
  const file = currentFile;
  if (!file || summaryFor === file) return; // not resolved yet, or already shown
  summaryFor = file;
  summaryMessage('Loading the summary…');
  const url = window.__SUMMARY_JS__;
  if (typeof url !== 'string' || !url.startsWith('/')) {
    summaryMessage('This deployment has no summary page.');
    return;
  }
  try {
    summaryModule = summaryModule || import(url);
    const fetchInsights = async () => {
      let res;
      for (const v of INSIGHTS_VERSIONS) {
        res = await fetch(insightsURL(file, v));
        if (res.status !== 404) break;
      }
      return res;
    };
    const [lib, res] = await Promise.all([summaryModule, fetchInsights()]);
    if (summaryFor !== file) return; // another replay was opened meanwhile
    if (res.status === 404) {
      // Nothing built at any version: ask for it, and say so while it runs.
      summaryLoading(lib);
      const fresh = await freshSummary(file, NO_SUMMARY_WAIT_MS);
      if (summaryFor !== file) return;
      if (!fresh) {
        summaryMessage('The summary for this replay could not be built yet. Try again in a few minutes.');
        return;
      }
      mountSummaryIns(lib, fresh);
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const ins = await res.json();
    if (summaryFor !== file) return;
    if (ins.version !== INSIGHTS_VERSIONS[0]) {
      // An older summary: the page WAITS for the current one rather than
      // drawing one it is about to replace. The older one is shown only when
      // the request cannot answer (no daemon, too busy, failed).
      summaryLoading(lib);
      const fresh = await freshSummary(file);
      if (summaryFor !== file) return;
      mountSummaryIns(lib, fresh || ins);
      return;
    }
    mountSummaryIns(lib, ins);
  } catch (err) {
    if (summaryFor !== file) return;
    summaryFor = null; // let a later visit retry
    summaryMessage('Could not load the summary: ' + err.message);
  }
}

function insightsURL(file, v) {
  return dataURL('/replays/' + ridPath(file) + '.insights' + v + '.json');
}

// summaryLoading fills the pane with the library's "monkeys building your
// summary" scene while one is computed on demand; the next mount or message
// replaces it (it is the summaryHandle meanwhile, so its timer stops too).
function summaryLoading(lib) {
  if (summaryHandle) summaryHandle.destroy();
  const el = document.getElementById('summary');
  el.textContent = '';
  summaryHandle = lib.mountLoading ? lib.mountLoading(el) : null;
  if (!summaryHandle) summaryMessage('Building the summary for this replay…');
}

function mountSummaryIns(lib, ins) {
  if (summaryHandle) summaryHandle.destroy();
  const el = document.getElementById('summary');
  el.textContent = '';
  // brpUrl: the achievements name build orders from the replay's def table.
  // They are shown only when the page URL carries ?achievements (any value).
  summaryHandle = lib.mountSummary(el, ins, {
    onSeek: seekToFrame, onClip: openClip, mapApi: MAP_API, brpUrl: dataURL('/replays/' + ridPath(summaryFor) + '.brp'),
    achievements: new URLSearchParams(location.search).has('achievements'),
  });
}

// ---- on-demand summaries ----------------------------------------------------
// A summary is computed once per revision and version, so a deploy that bumps
// INSIGHTS_VERSIONS leaves every published replay on its older file until
// something recomputes it. This is that something, for the replays people
// actually open: freshSummary asks the worker for the current version (POST
// /api/insights) and WAITS while an ingest daemon computes it — the same code
// `insights -all` runs (cmd/bringest/summaries.go, reached through the
// worker's SummaryHub). The answer IS the new summary, read by the worker
// from the bucket, so the CDN's cached 404 for this file never comes into
// it. Anything else — no daemon connected, too many readers waiting, a
// failure, a backend without the route — is null, and the page keeps what it
// shows. A request that ran out of time (504) is asked again while waitMs
// lasts: the worker's hub joins the computation still running rather than
// starting another, so a page with NO summary to fall back to waits for a big
// game's first one (NO_SUMMARY_WAIT_MS) instead of saying it was never built.
const NO_SUMMARY_WAIT_MS = 120000;
async function freshSummary(file, waitMs = 0) {
  const until = Date.now() + waitMs;
  try {
    for (;;) {
      const res = await fetch('/api/insights', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rid: file, version: INSIGHTS_VERSIONS[0] }),
      });
      if (res.ok) {
        const ins = await res.json();
        return ins && ins.version === INSIGHTS_VERSIONS[0] ? ins : null;
      }
      if (res.status !== 504 || Date.now() >= until) return null;
    }
  } catch (_) {
    return null;
  }
}

// idxForFrame maps a sim frame to the nearest sample index.
function idxForFrame(f) {
  if (!data || !data.chunks.length) return 0;
  const se = data.sampleEvery || 30;
  let start = 0;
  for (const c of data.chunks) {
    if (f < c.frame + c.count * se) {
      return start + Math.max(0, Math.min(c.count - 1, Math.round((f - c.frame) / se)));
    }
    start += c.count;
  }
  return Math.max(0, start - 1);
}

// posForFrame is idxForFrame without the rounding: the fractional sample
// position of a sim frame, so a scrub between samples interpolates the units
// (and moves the playhead) smoothly rather than snapping to whole seconds.
function posForFrame(f) {
  if (!data || !data.chunks.length) return 0;
  const se = data.sampleEvery || 30;
  let start = 0;
  for (const c of data.chunks) {
    if (f < c.frame + c.count * se) {
      return start + Math.max(0, Math.min(c.count - 1, (f - c.frame) / se));
    }
    start += c.count;
  }
  return Math.max(0, start - 1);
}

// seekToFrame is the summary's onSeek: back to the playback, at that moment.
// seekFromURL honours a ?f=<sim frame> on the replay link — how a page that
// is not this one (the summary embedded on another site, src/summary/embed.ts)
// opens a replay AT a moment. Read once per load and then dropped from the
// address bar (replaceState), since the playhead moves on and a copied link
// should not keep pointing back at where the visit started.
function seekFromURL() {
  const u = new URL(location.href);
  const f = parseInt(u.searchParams.get('f') || '', 10);
  if (!u.searchParams.has('f')) return;
  u.searchParams.delete('f');
  history.replaceState(null, '', u);
  if (Number.isFinite(f) && f > 0) go(idxForFrame(f));
}

function seekToFrame(f) {
  setReplayTab('replay');
  stopPlay();
  go(idxForFrame(f));
}

// ---- clip player ------------------------------------------------------------
// The summary's onClip: a moment (a battle, a swing, a death) played in a
// small window over the summary instead of switching to the Replay tab, so
// the reader stays where they were reading. It IS the playback — #wrap, the
// map with its canvases, is moved into the window while it is open and put
// back after — so it streams, interpolates and draws exactly as the Replay
// tab does, without a second renderer to keep in step. It zooms to where the
// moment happened when the summary says, plays from the clip's lead-in at a
// speed that fits it into ~20 s, and stops at its end. "Open in Replay"
// carries on in the full view from where the clip is; closing returns the
// map to the view it had.
let clip = null; // {f0, f1, focus, home: {center, scale}} while open

const CLIP_WALL_SEC = 20;

// ---- the map window's place on screen ----
// Dragged by its title bar, resized from any edge, and remembered in
// localStorage (a per-viewer convenience: without storage it simply opens at
// its default place, the middle of the screen).
const CLIP_RECT_KEY = 'barreplay.mapwindow';
const CLIP_MIN_W = 260, CLIP_MIN_H = 200;
let clipRect = null; // {x, y, w, h} in CSS px while the window is placed

function clipDefaultRect() {
  const W = window.innerWidth, H = window.innerHeight;
  const head = document.querySelector('header');
  const top = (head ? head.getBoundingClientRect().bottom : 0) + 12;
  const w = Math.min(900, W - 40), h = Math.min(680, H - top - 20);
  return { x: (W - w) / 2, y: top + (H - top - h) / 2, w, h };
}

function clampClipRect(r) {
  const W = window.innerWidth, H = window.innerHeight;
  const w = Math.max(Math.min(CLIP_MIN_W, W), Math.min(r.w, W));
  const h = Math.max(Math.min(CLIP_MIN_H, H), Math.min(r.h, H));
  return { x: Math.max(0, Math.min(r.x, W - w)), y: Math.max(0, Math.min(r.y, H - h)), w, h };
}

function placeClip(r) {
  clipRect = clampClipRect(r);
  const box = document.getElementById('clip');
  box.style.left = clipRect.x + 'px';
  box.style.top = clipRect.y + 'px';
  box.style.width = clipRect.w + 'px';
  box.style.height = clipRect.h + 'px';
  box.style.right = 'auto';
  box.style.bottom = 'auto';
}

function savedClipRect() {
  try {
    const r = JSON.parse(localStorage.getItem(CLIP_RECT_KEY) || 'null');
    if (r && ['x', 'y', 'w', 'h'].every(k => Number.isFinite(r[k]))) return r;
  } catch { /* no storage, or junk in it: the default */ }
  return null;
}

function saveClipRect() {
  try { localStorage.setItem(CLIP_RECT_KEY, JSON.stringify(clipRect)); } catch { /* best-effort */ }
}

function initClipWindow() {
  const box = document.getElementById('clip');
  const EDGE = 6;
  let op = null; // the drag or resize in progress
  const edgesAt = (e) => {
    const r = box.getBoundingClientRect();
    return {
      l: e.clientX - r.left < EDGE, r: r.right - e.clientX < EDGE,
      t: e.clientY - r.top < EDGE, b: r.bottom - e.clientY < EDGE,
    };
  };
  const cursorFor = (g) => ((g.t && g.l) || (g.b && g.r) ? 'nwse-resize'
    : (g.t && g.r) || (g.b && g.l) ? 'nesw-resize'
    : g.l || g.r ? 'ew-resize' : g.t || g.b ? 'ns-resize' : '');
  box.addEventListener('pointermove', (e) => {
    if (embedClip) return;
    if (!op) {
      const c = cursorFor(edgesAt(e));
      box.style.cursor = c;
      box.classList.toggle('edge', !!c);
      return;
    }
    const dx = e.clientX - op.sx, dy = e.clientY - op.sy, r = { ...op.r };
    if (!op.g) { r.x += dx; r.y += dy; }
    else {
      // An edge moves on its own; the opposite one stays where it is.
      if (op.g.r) r.w = Math.max(CLIP_MIN_W, op.r.w + dx);
      if (op.g.b) r.h = Math.max(CLIP_MIN_H, op.r.h + dy);
      if (op.g.l) { r.w = Math.max(CLIP_MIN_W, op.r.w - dx); r.x = op.r.x + op.r.w - r.w; }
      if (op.g.t) { r.h = Math.max(CLIP_MIN_H, op.r.h - dy); r.y = op.r.y + op.r.h - r.h; }
    }
    placeClip(r);
    if (op.g) resize();
  });
  // Capture phase: a press on the edge over the map must not also start a pan.
  box.addEventListener('pointerdown', (e) => {
    if (embedClip || e.button !== 0) return;
    const g = edgesAt(e);
    const onEdge = g.l || g.r || g.t || g.b;
    const onHead = e.target.closest('#cliphead') && !e.target.closest('button, select, input, a');
    if (!onEdge && !onHead) return;
    e.preventDefault();
    e.stopPropagation();
    const r = box.getBoundingClientRect();
    op = { g: onEdge ? g : null, sx: e.clientX, sy: e.clientY, r: { x: r.left, y: r.top, w: r.width, h: r.height } };
    box.setPointerCapture(e.pointerId);
    document.body.classList.add('clip-dragging');
  }, true);
  const end = () => {
    if (!op) return;
    op = null;
    document.body.classList.remove('clip-dragging');
    saveClipRect();
    resize();
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  window.addEventListener('resize', () => {
    if (clip && !embedClip && clipRect) { placeClip(clipRect); resize(); }
  });
}

function openClip(c) {
  const box = document.getElementById('clip');
  if (!clip) {
    clip = { home: { center: { ...center }, scale } };
    document.getElementById('clipbody').append(document.getElementById('wrap'));
    if (!embedClip) placeClip(savedClipRect() || clipDefaultRect());
    box.style.display = 'flex';
    document.body.classList.add('clip-open');
  }

  clip.f0 = c.f0;
  // Playback starts a few seconds before the moment; the clip reaches back
  // further so the reader can scroll to what led up to it.
  clip.start = typeof c.start === 'number' ? Math.max(c.f0, c.start) : c.f0;
  clip.f1 = Math.max(c.f0 + 30, c.f1);
  clip.focus = c;
  // The title's player and side names come in their colours when the
  // summary sends them split into runs.
  const title = document.getElementById('cliptitle');
  title.textContent = '';
  if (Array.isArray(c.titleRuns) && c.titleRuns.length) {
    for (const r of c.titleRuns) {
      const span = document.createElement('span');
      span.textContent = r.text;
      if (r.color) span.style.color = r.color;
      title.append(span);
    }
  } else {
    title.textContent = c.title || 'Clip';
  }
  title.title = c.title || '';
  // The moment itself, marked on the clip's timeline: the lead-in before it
  // is then plainly a few seconds' wait rather than a clip of nothing.
  const mark = document.getElementById('clipmark');
  if (typeof c.at === 'number' && c.at >= clip.f0 && c.at <= clip.f1) {
    const span = clip.f1 - clip.f0;
    // A moment with a span (a raid, a fight) is a band from start to end.
    const end = typeof c.atEnd === 'number' ? Math.min(clip.f1, Math.max(c.at, c.atEnd)) : c.at;
    mark.style.setProperty('--at', String((c.at - clip.f0) / span));
    mark.style.setProperty('--len', String((end - c.at) / span));
    mark.title = 'The moment: ' + fmtClipTime(c.at) + (end > c.at ? '–' + fmtClipTime(end) : '');
    mark.style.display = '';
  } else {
    mark.style.display = 'none';
  }
  const dur = (clip.f1 - clip.start) / 30;
  const opts = [...document.getElementById('clipspeed').options].map(o => +o.value);
  document.getElementById('clipspeed').value = String(opts.find(v => dur / v <= CLIP_WALL_SEC) || opts[opts.length - 1]);
  resize();
  if (data) startClip(); // else loadReplay starts it once the replay is in
}

function startClip() {
  const c = clip.focus;
  // A followed unit starts the clip where its route says it was; the
  // camera then rides along with it (followClipUnit).
  if (c.follow && Array.isArray(c.path) && c.path.length && typeof c.x !== 'number') {
    const pt = c.path.reduce((b, p) => (Math.abs(p[0] - clip.start) < Math.abs(b[0] - clip.start) ? p : b));
    c.x = pt[1];
    c.z = pt[2];
  }
  if (typeof c.x === 'number' && typeof c.z === 'number') {
    const r = Math.max(700, c.r || 1200) * 1.5;
    center = { x: c.x, z: c.z };
    scale = Math.max(0.01, Math.min(viewW, viewH) / (2 * r));
  } else {
    fitView();
  }
  stopPlay();
  go(idxForFrame(clip.start));
  startPlay();
}

function closeClip(keepView) {
  if (!clip) return;
  if (embedClip) return; // the window is the whole page; see dismissClip
  stopPlay();
  document.getElementById('summary').before(document.getElementById('wrap'));
  document.getElementById('clip').style.display = 'none';
  document.body.classList.remove('clip-open');
  if (!keepView) { center = clip.home.center; scale = clip.home.scale; }
  clip = null;
  resize();
}

// dismissClip is the reader closing the clip (✕ or Escape). Embedded, the
// window is the host's to hide: the player stays as it is, ready for the
// next clip.
function dismissClip() {
  if (!embedClip) {
    closeClip(false);
    return;
  }
  stopPlay();
  parent.postMessage({ type: 'barreplay:close' }, '*');
}

function updateClipBar() {
  const f = frameNumAt(idx) + renderFrac * (data.sampleEvery || 30);
  const span = Math.max(1, clip.f1 - clip.f0);
  document.getElementById('clipslider').value = String(Math.max(0, Math.min(1, (f - clip.f0) / span)) * 1000);
  document.getElementById('cliptime').textContent = fmtClipTime(f) + ' / ' + fmtClipTime(clip.f1);
}

function fmtClipTime(f) {
  const s = Math.max(0, Math.round(f / 30));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function initClip() {
  document.getElementById('clipclose').onclick = dismissClip;
  document.getElementById('clipreplay').onclick = () => {
    if (!embedClip) { setReplayTab('replay'); return; }
    // Embedded, the full replay is a page of its own, at where the clip is.
    stopPlay();
    const f = data ? frameNumAt(idx) : 0;
    window.open(location.pathname + (f > 0 ? '?f=' + f : ''), '_blank', 'noopener');
  };
  document.getElementById('clipplay').onclick = togglePlay;
  document.getElementById('clipslider').oninput = e => {
    if (!clip || !data) return;
    stopPlay();
    scrub(posForFrame(clip.f0 + (+e.target.value / 1000) * (clip.f1 - clip.f0)));
  };
}

// ---- the clip player on another site ----------------------------------------
// /replays/<id>?embed=clip is the clip player ALONE, for the summary embedded
// on another site (src/summary/embed.ts), which frames this page in a window
// of its own and hands it clips by postMessage — a clip carries a unit's
// whole route, too long for a URL, and the frame then stays loaded between
// clips, so the second one starts at once. Only the clip window is shown;
// closing it asks the host to hide the frame. Clips are accepted from any
// origin: all one can do is play a moment of a public replay.
const embedClip = new URLSearchParams(location.search).get('embed') === 'clip';

function initEmbedClip() {
  if (!embedClip) return;
  document.body.classList.add('clip-embed');
  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m && m.type === 'barreplay:clip' && m.clip && typeof m.clip.f0 === 'number') openClip(m.clip);
  });
  // 'barreplay:ready' is posted by loadReplay once the replay is in: a clip
  // opened before then would draw a map that has no data yet.
}

function initReplayTabs() {
  for (const a of document.querySelectorAll('#replaytabs a, #mapsummary, #summaryback')) {
    a.onclick = (e) => {
      // Modified clicks (ctrl/cmd/shift) keep the browser's new-tab/window
      // meaning; a middle-click never reaches here (it is an auxclick).
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      setReplayTab(a.dataset.rtab);
    };
  }
  initNewTag();
  initClip();
  initClipWindow();
}

// The "new!" tag beside Summary in the menu (style.css .newtag) wiggles
// until this browser has opened the summary once, then stays put. Opening
// counts by any route — a click, a middle-click into a new tab, a shared
// ?tab=summary link — since the wiggle's only job is to get the summary
// found. A per-viewer convenience: without storage it wiggles every visit.
const NEWTAG_KEY = 'barreplay.summaryseen';

function initNewTag() {
  const tag = document.querySelector('#replaytabs .newtag');
  if (!tag) return;
  let seen = false;
  try { seen = localStorage.getItem(NEWTAG_KEY) === '1'; } catch { /* no storage */ }
  tag.classList.toggle('wiggle', !seen);
  // auxclick: a middle-click opens the summary in another tab, which is
  // still this reader finding it.
  tag.parentElement.addEventListener('click', summarySeen);
  tag.parentElement.addEventListener('auxclick', summarySeen);
}

function summarySeen() {
  const tag = document.querySelector('#replaytabs .newtag');
  if (tag) tag.classList.remove('wiggle');
  try { localStorage.setItem(NEWTAG_KEY, '1'); } catch { /* best-effort */ }
}

function openReplay(id) {
  hideHome();
  if (replayFromURL() !== id) {
    history.pushState(null, '', replayHref(id));
  }
  loadReplay(id);
}

async function init() {
  initGL(); // one-time; a null result just means the 2D icon path is used
  initHomeNav(); // the left menu; the section itself is applied by showHome
  initQueue();   // the queue's pager buttons (it reads on demand only)
  initResim();   // the queue's "re-simulate this replay" box
  initLavabalanceDialog();   // the Games rows' LOS upload preview
  initCredits();             // the menu's Credits entry
  initPlayerTable();         // the team card's side folding and player watching
  initSidePanel();           // the button that hides the right panel
  initChatFilter();          // the chat card's Players / Spec / Markers switches
  initUpload(); // the dropzone works without the catalog being loaded
  initReplayTabs(); // Replay / Summary on a replay page, and the clip player
  initEmbedClip();  // ?embed=clip: the clip player alone, framed by another site
  const params = new URLSearchParams(location.search);
  // Whether the maintenance controls may show: one round trip (no cookie,
  // no Durable Object — a 401 in a millisecond for an ordinary visit),
  // before anything that consults adminMode() renders.
  await probeAdmin();

  // Optional render-smoothness overlay, on ?debug=<anything>.
  if (params.has('debug')) startFpsMonitor();

  // The header title, and on a replay page the left menu's logo and the
  // header's Replays back link, return to the replay list without a page
  // reload. Modified clicks keep the browser's new-tab meaning, as on the
  // menu's tabs.
  for (const id of ['homelink', 'raillogo', 'backlink', 'mapback']) {
    document.getElementById(id).onclick = (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      const u = new URL(location.href);
      u.pathname = '/';
      u.searchParams.delete('replay');
      u.searchParams.delete('tab');
      history.pushState(null, '', u);
      showHome();
    };
  }

  // Legacy query URLs (?replay=, ?tab=) normalize to the path form once, so
  // the address bar shows the canonical link and a copy/refresh carries it.
  // replaceState, not pushState: the visitor arrived at ONE page, whatever
  // spelling the link used.
  // A ?tab= on a /replays/<id> path is not legacy: it is the replay page's
  // own Replay/Summary tab (replayTab).
  if (params.get('replay') || (params.get('tab') && !replayFromURL())) {
    const u = new URL(location.href);
    const rep = u.searchParams.get('replay');
    const tab = u.searchParams.get('tab');
    u.searchParams.delete('replay');
    u.searchParams.delete('tab');
    u.pathname = rep ? '/replays/' + ridPath(rep)
      : HOME_TABS.includes(tab) && tab !== 'replays' ? '/' + tab : '/';
    history.replaceState(null, '', u);
  }

  // /replays/<id> opens that replay directly (refresh / shared link); without
  // it the page is the replay list (the table IS the picker), and showHome
  // fetches the catalog it needs. A direct link asks for NOTHING the table
  // would have used — knownReplayURL accepts a well-formed id on its own, and
  // loadReplay reports a real failure if the pieces are not there.
  const wanted = replayFromURL();
  if (wanted && knownReplayURL(wanted)) {
    hideHome();
    await loadReplay(wanted);
  } else {
    showHome();
  }
}

// Support browser back/forward and manual URL edits: a URL naming no replay
// means the replay list, anything else re-opens that replay.
window.addEventListener('popstate', () => {
  const wanted = replayFromURL();
  if (!wanted) {
    showHome();
    return;
  }
  if (knownReplayURL(wanted)) {
    hideHome();
    // currentRequest, not currentFile: the URL carries what was asked for
    // (usually the bare id), currentFile the revision it resolved to.
    if (wanted !== currentRequest || !data) {
      loadReplay(wanted);
    } else {
      applyReplayTab(); // same replay: back/forward between its two tabs
    }
  }
});

function fmtSize(n) {
  // GB matters since a running job reports the engine's resident memory, which
  // is single-digit gigabytes: "3221.2 MB" is a number you have to divide.
  if (n >= 1e9) return (n / 1e9).toFixed(1) + ' GB';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + ' KB';
  return n + ' B';
}

// fmtDate renders a game's start moment in the viewer's locale/timezone.
function fmtDate(unix) {
  return new Date(unix * 1000).toLocaleString(undefined,
    { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// fmtDateShort is the replay list's Started column: no year — the catalog is
// read for recent games, and the year column-wide is noise. fmtDate keeps it
// for the places that state an exact moment (tooltips, the queue).
function fmtDateShort(unix) {
  return new Date(unix * 1000).toLocaleString(undefined,
    { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// fmtAgo renders how long ago a unix moment was, for the queue's "last
// touched" column — a job's age is what says whether it is moving.
function fmtAgo(unix) {
  const sec = Math.max(0, Math.round(Date.now() / 1000 - unix));
  if (sec < 60) return sec + 's ago';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
  if (sec < 86400) return Math.floor(sec / 3600) + 'h ago';
  return Math.floor(sec / 86400) + 'd ago';
}

// fmtDuration renders a game length as m:ss / h:mm:ss.
function fmtDuration(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
}

// A game's Size column stops being readable once it stops being two sides: a
// 16-player free-for-all is recorded as "1v1v1v1v1v1v1v1v1v1v1v1v1v1v1v1",
// 31 characters in a column sized for "8v8", with sixteen names beside it in
// the next one — between them they pushed every other column of the list out
// of shape. Both columns therefore abbreviate past the same threshold, so a
// row can never read "8v8" beside an ellipsis. FOUR sides rather than three,
// because an 8v8 played with scavengers is recorded as "8v8v1" — two sides
// plus a team nobody plays — and that is not an FFA.
const FFA_MIN_SIDES = 4;
const PLAYERS_MAX_SIDES = 2;

// sideCount reads the number of sides out of a "8v8" / "4v4v4v4" team spec
// (viz.GameSizeSpec / games.ts gameSizeSpec build them, always digits joined
// with "v").
function sideCount(spec) {
  return String(spec).split('v').length;
}

// specPlayers adds a spec's sides up — how many people were in the game. Null
// unless EVERY part is a PLAUSIBLE side, since a spec this cannot read whole is
// one it cannot count, and a bare "FFA" beats a number nobody can believe.
// Plausible is one to three digits and not zero: a side of a BAR game is at
// most a few dozen people and is never empty, and both producers drop a
// non-positive count before building the spec (viz.GameSizeSpec counts the
// teams an ally has, games.ts filters). The only shape check the spec passes on
// the way in is a 40-character length cap (replayentry.ts sanitizeEntry), so a
// hand-written PUT is what reaches here with "1v1v1v0", summing to a confident
// "FFA (3)", or with 38 digits, which Number reads as 1e+38 and the cell would
// print verbatim. The total is read off the spec rather than the row's own
// playerCount so the Size cell and the spec on its tooltip cannot disagree.
function specPlayers(spec) {
  let total = 0;
  for (const part of String(spec).split('v')) {
    if (!/^\d{1,3}$/.test(part) || Number(part) === 0) return null;
    total += Number(part);
  }
  return total;
}

// sizeLabel is what the Size column prints: the spec itself, or the word for
// what it is once the spec is longer than the thing it describes — with the
// head count it dropped, because "FFA" alone loses the one number the spec was
// really carrying, and a 16-player free-for-all is a different proposition
// from a 4-player one. Callers put the spec on the cell's tooltip, so the exact
// shape is still one hover away.
function sizeLabel(spec) {
  if (!spec) return null;
  if (sideCount(spec) < FFA_MIN_SIDES) return spec;
  const players = specPlayers(spec);
  return players ? `FFA (${players})` : 'FFA';
}

// sidesShown splits a roster into the sides the Players column draws and the
// count it abbreviates away. Sixteen sides of one name each is not something
// anyone reads across a table row; the first two and a count of the rest say
// the same and fit. The full roster stays in each side's tooltip, as always.
function sidesShown(groups) {
  if (groups.length < FFA_MIN_SIDES) return { shown: groups, hidden: 0 };
  return { shown: groups.slice(0, PLAYERS_MAX_SIDES), hidden: groups.length - PLAYERS_MAX_SIDES };
}

// moreSidesSpan is the "v …" that ends an abbreviated Players cell.
function moreSidesSpan(hidden) {
  const span = document.createElement('span');
  span.className = 'vs';
  span.textContent = 'v …';
  span.title = `+${hidden} more ${hidden === 1 ? 'side' : 'sides'}`;
  return span;
}

// fmtGameDuration renders a game's length: "1h 20m", or "20m" under an hour —
// minutes precision, because nobody picks a replay by its seconds digit.
// fmtDuration (mm:ss) stays for the places where seconds carry meaning: the
// queue's engine timings and the charts' elapsed axes.
function fmtGameDuration(sec) {
  const m = Math.round(sec / 60);
  if (m < 1) return '<1m';
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

init();
