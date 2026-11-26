// The cell simulation of a Massive Multiplayer Life world. Runs in a worker thread (mmo-sim-worker.js)
// or in-process (tests). Chunk cells live in SharedArrayBuffers so the main thread can read them without copies:
// every chunk has 3 cell buffers (current, previous, next) + 3 kill-marker buffers; the simulation only ever
// writes into "next" and then rotates, so the buffer the main thread was told is current stays intact.
import { CHUNK, WORLD_CHUNKS, SUM, chunkKey, wrap, wrapChunk } from './shared/mmo.js';

export const N = CHUNK * CHUNK;
const P = CHUNK + 2;  // padded row length
const S = SUM * SUM; // overview pixels per chunk
export const CHUNK_BYTES = 3 * N * 2 + 3 * S * 2 + 3 * N; // cells ×3, overview summaries ×3, kill markers ×3
export const UPD = 6;
const ZERO = new Uint16Array(N);
// overview pixels: per 8×8 block the majority colour (Boyer–Moore over the live cells, any colour if no majority)
const bmCand = new Uint16Array(S), bmCnt = new Int32Array(S), bmAny = new Uint16Array(S);
function summarize(c, L, out) {
  bmCand.fill(0); bmCnt.fill(0); bmAny.fill(0);
  for (let k = 0; k < L.length; k++) {
    const o = L[k], v = c[o], b = (o >> 9) * SUM + ((o & 63) >> 3); // block row = (o >> 6) >> 3
    bmAny[b] = v;
    if (bmCnt[b] === 0) { bmCand[b] = v; bmCnt[b] = 1; } else if (bmCand[b] === v) bmCnt[b]++; else bmCnt[b]--;
  }
  for (let b = 0; b < S; b++) out[b] = bmCnt[b] > 0 ? bmCand[b] : bmAny[b];
}
function liveList(c) { let n = 0; for (let i = 0; i < N; i++) if (c[i]) n++; const L = new Uint16Array(n); n = 0; for (let i = 0; i < N; i++) if (c[i]) L[n++] = i; return L; }
const BORDER = Int32Array.from({ length: P * P }, (_, i) => i).filter(i => { const y = (i / P) | 0, x = i % P; return y === 0 || y === P - 1 || x === 0 || x === P - 1; }); // floats per chunk in an update: key, slot, ver, pop, lastKills, heat

export function chunkViews(buf) {
  return {
    V: [0, 1, 2].map(i => new Uint16Array(buf, i * N * 2, N)),
    S: [0, 1, 2].map(i => new Uint16Array(buf, 3 * N * 2 + i * S * 2, S)),
    K: [0, 1, 2].map(i => new Uint8Array(buf, 3 * N * 2 + 3 * S * 2 + i * N, N)),
  };
}

class Chunk {
  constructor(cx, cy, buf = new SharedArrayBuffer(CHUNK_BYTES)) {
    this.cx = cx; this.cy = cy; this.key = chunkKey(cx, cy); this.buf = buf;
    const { V, K, S } = chunkViews(buf); this.V = V; this.K = K; this.S = S;
    this.kc = [0, 0, 0];               // kill markers set in each K buffer
    this.sv = [0, 0, 0];               // version of the content of each buffer (a blinker reuses its 2 versions)
    this.lists = [null, null, null];   // positions of the live cells in each buffer (null = unknown, scan it)
    this.setSlots(0, 1);
    this.hist = EMPTY; this.histPrev = EMPTY; this.prevPop = 0; // [colour, count]… of cells / prev
    this.still = false;  // cells == state 2 generations ago, without kills
    this.p1 = false;     // cells == prev (static, not blinking)
    this.editGen = -1e9; // last generation a player edited this chunk
    this.pop = 0; this.lastKills = 0; this.heat = 0; this.ver = 0;
    this.since = new Int32Array(N); // per cell: generation since which it has looked the same (see DECAY)
    this.minSince = 0;              // ≤ since of every live cell: when the oldest cell could start decaying
  }
  setSlots(ci, pi) {
    this.ci = ci; this.pi = pi; this.ni = 3 - ci - pi;
    this.cells = this.V[ci]; this.prev = this.V[pi]; this.next = this.V[this.ni];
  }
}

// neighbour scratch for the (rare) births and kills
const NB = new Uint16Array(8);
const EMPTY = new Uint32Array(0);
function birthColor() { // majority of the 3 parents; all different → random one of them
  let x = 0, y = 0, z = 0;
  for (let i = 0; i < 8; i++) { const v = NB[i]; if (!v) continue; if (!x) x = v; else if (!y) y = v; else z = v; }
  if (x === y || x === z) return x;
  if (y === z) return y;
  const r = Math.random();
  return r < 1 / 3 ? x : r < 2 / 3 ? y : z;
}
function killerColor(cur) { // the most common enemy colour around the victim gets the kill
  let best = 0, bestN = 0;
  for (let i = 0; i < 8; i++) {
    const v = NB[i]; if (!v || v === cur) continue;
    let c = 0; for (let j = 0; j < 8; j++) if (NB[j] === v) c++;
    if (c > bestN) { bestN = c; best = v; }
  }
  return best;
}

// NOISE: chance per live cell per generation that a random cell in its 3×3 neighbourhood flips
// (alive → dead, or dead → alive in that cell's colour). Very small: it only slowly wears away the
// still lifes and blinkers ("ash") that big battles leave behind. At 10 gen/s a block gets hit
// about every 20 minutes. Not counted as kills.
// 0 = off. Off since 2026-11-26: it made flying rakes and guns dissolve for no visible reason. Was 2e-5.
export const NOISE = 0;
// DECAY: a cell that has looked the same for this many generations (same colour now as 2 generations ago,
// so still lifes and blinkers) dies. Moving patterns and fights keep renewing their cells. 3000 = 5 min.
// 0 = off. Note: it also kills the static parts of guns (e.g. a Gosper gun's end blocks), so guns live ~5 min.
export const DECAY = 3000;

export class Sim {
  constructor({ noise = 0, decay = 0 } = {}) {
    this.chunks = new Map();
    this.announced = new Map();   // key → chunk object the main thread knows about
    this.structDirty = new Set(); // keys whose chunk appeared/disappeared since the last flush
    this.touched = new Set();     // chunks edited since the last flush
    this.counts = new Uint32Array(65536);
    this.kills = new Uint32Array(65536);
    this.pad = new Uint16Array(P * P);
    this.cnt = new Uint8Array(P * P + 2 * (P + 1)); // neighbour counts (offset by P+1), always zero between calls
    this.cand = new Int32Array(P * P + 2 * (P + 1));
    this.scratch = new Uint16Array(N);
    this.live = new Uint16Array(N);       // positions written by evolve()
    this.loc = new Uint32Array(65536); this.locCols = []; // per-chunk colour histogram while evolving
    this.structGen = new Int32Array(WORLD_CHUNKS * WORLD_CHUNKS).fill(-1e9); // generation a chunk last appeared/disappeared
    this.gen = 0; this.pop = 0; this.verSeq = 1; this.skipped = 0; this.noSkip = false;
    this.noise = noise; this.flips = 0; this.decay = decay; this.decayed = 0;
  }

  // take over chunks loaded by the main thread (cells in slot 0)
  adopt({ gen, kills, chunks }) {
    this.gen = gen;
    for (const [i, n] of kills) this.kills[i] = n;
    for (const { cx, cy, buf } of chunks) {
      const ch = new Chunk(cx, cy, buf), c = ch.cells, L = ch.lists[0] = liveList(c);
      ch.since.fill(gen); ch.minSince = gen;
      for (let k = 0; k < L.length; k++) { ch.pop++; this.counts[c[L[k]]]++; }
      summarize(c, L, ch.S[0]);
      ch.ver = ch.sv[0] = ++this.verSeq; this.pop += ch.pop;
      this.chunks.set(ch.key, ch); this.announced.set(ch.key, ch);
    }
  }

  step() {
    const chunks = this.chunks, todo = new Map();
    const add = (cx, cy) => { cx = wrapChunk(cx); cy = wrapChunk(cy); const k = chunkKey(cx, cy); if (!todo.has(k)) todo.set(k, [cx, cy]); };
    for (const ch of chunks.values()) { // evaluate every live chunk + neighbours its border cells can grow into
      const c = ch.cells, { cx, cy } = ch;
      add(cx, cy);
      let top = 0, bot = 0, left = 0, right = 0;
      for (let i = 0; i < CHUNK; i++) { top |= c[i]; bot |= c[N - CHUNK + i]; left |= c[i * CHUNK]; right |= c[i * CHUNK + CHUNK - 1]; }
      if (top) add(cx, cy - 1); if (bot) add(cx, cy + 1); if (left) add(cx - 1, cy); if (right) add(cx + 1, cy);
      if (c[0]) add(cx - 1, cy - 1); if (c[CHUNK - 1]) add(cx + 1, cy - 1); if (c[N - CHUNK]) add(cx - 1, cy + 1); if (c[N - 1]) add(cx + 1, cy + 1);
    }
    this.counts.fill(0);
    const done = [], born = [], skip = [], g = this.gen, sg = this.structGen, counts = this.counts;
    // a region that is identical to 2 generations ago (still lifes, blinkers: the "ash" of old battles)
    // evolves into what it was 1 generation ago, so we don't have to simulate it
    const settled = (cx, cy) => {
      for (let y = cy - 1; y <= cy + 1; y++) for (let x = cx - 1; x <= cx + 1; x++) {
        const j = chunkKey(wrapChunk(x), wrapChunk(y));
        if (sg[j] > g - 2) return false;
        const n = chunks.get(j);
        if (n && (!n.still || n.lastKills || g - n.editGen < 2)) return false;
      }
      return true;
    };
    const t = g + 1, decay = this.decay;
    this.decayed = 0;
    for (const [k, [cx, cy]] of todo) {
      const ch = chunks.get(k);
      // a settled chunk whose oldest cells are due to decay has to be simulated after all
      if (!this.noSkip && !(ch && decay && t - ch.minSince >= decay) && settled(cx, cy)) { if (ch) skip.push(ch); continue; }
      this.fillPad(cx, cy, ch);
      if (ch) { const r = this.evolve(ch.next, ch.K[ch.ni], ch.prev, ch.prevPop, ch.since, t); ch.kc[ch.ni] = r.kills; ch.minSince = r.minSince; r.hist = this.takeHist(); done.push([ch, r]); }
      else {
        const r = this.evolve(this.scratch, null, ZERO, 0, null, t), hist = this.takeHist();
        if (r.pop) { const nc = new Chunk(cx, cy); nc.cells.set(this.scratch); nc.lists[0] = r.list; summarize(nc.cells, r.list, nc.S[0]); nc.hist = hist; nc.pop = r.pop; nc.since.fill(t); nc.minSince = t; born.push(nc); }
      }
    }
    this.skipped = skip.length;
    // commit
    let pop = 0;
    const drop = ch => { chunks.delete(ch.key); sg[ch.key] = g + 1; this.structDirty.add(ch.key); };
    for (const [ch, r] of done) {
      if (!r.pop && !r.kills && !ch.lastKills) { drop(ch); continue; }
      ch.still = r.same; ch.p1 = !r.changed; ch.lists[ch.ni] = r.list;
      if (r.changed) summarize(ch.next, r.list, ch.S[ch.ni]); else ch.S[ch.ni].set(ch.S[ch.ci]);
      ch.setSlots(ch.ni, ch.ci);
      ch.histPrev = ch.hist; ch.hist = r.hist; ch.prevPop = ch.pop;
      if (r.changed || r.kills || ch.lastKills) ch.ver = ++this.verSeq;
      ch.sv[ch.ci] = ch.ver;
      ch.pop = r.pop; ch.lastKills = r.kills; ch.heat = ch.heat * 0.97 + r.kills;
      pop += r.pop;
    }
    for (const ch of skip) { // replay the previous generation
      ch.setSlots(ch.pi, ch.ci);
      if (ch.kc[ch.ci]) { ch.K[ch.ci].fill(0); ch.kc[ch.ci] = 0; ch.sv[ch.ci] = ++this.verSeq; } // stale kill markers from long ago
      ch.ver = ch.sv[ch.ci]; // same content as when this buffer was current
      [ch.hist, ch.histPrev] = [ch.histPrev, ch.hist]; [ch.pop, ch.prevPop] = [ch.prevPop, ch.pop];
      if (!ch.pop) { drop(ch); continue; }
      const h = ch.hist; for (let i = 0; i < h.length; i += 2) counts[h[i]] += h[i + 1];
      ch.heat *= 0.97;
      pop += ch.pop;
    }
    for (const ch of born) {
      ch.ver = ch.sv[0] = ++this.verSeq; pop += ch.pop; sg[ch.key] = g + 1;
      chunks.set(ch.key, ch); this.structDirty.add(ch.key);
    }
    this.pop = pop;
    this.gen++;
    if (this.noise) this.addNoise();
  }

  cellAt(x, y) {
    x = wrap(x); y = wrap(y);
    const ch = this.chunks.get(chunkKey(x >> 6, y >> 6));
    return ch ? ch.cells[(y & 63) * CHUNK + (x & 63)] : 0;
  }

  // flip a few random cells next to live ones (see NOISE); goes through edit() so every
  // skip / list / summary invariant is handled the same way as a player's edit
  addNoise() {
    const ops = [];
    for (const ch of this.chunks.values()) {
      if (!ch.pop || Math.random() >= ch.pop * this.noise) continue; // pop × noise ≤ 0.1: one Bernoulli per chunk is close enough
      const L = ch.lists[ch.ci] ??= liveList(ch.cells);
      if (!L.length) continue;
      const o = L[(Math.random() * L.length) | 0], v = ch.cells[o];
      const r = (Math.random() * 9) | 0, x = ch.cx * CHUNK + (o & 63) + (r % 3) - 1, y = ch.cy * CHUNK + (o >> 6) + ((r / 3) | 0) - 1;
      const cur = this.cellAt(x, y);
      if (cur < 0) continue;
      ops.push(x, y, cur, cur ? 0 : v);
    }
    this.flips = ops.length / 4;
    if (ops.length) this.edit(ops);
  }

  // the colour histogram of the chunk evolve() just produced; adds it to the world counts
  takeHist() {
    const loc = this.loc, cols = this.locCols, counts = this.counts;
    if (!cols.length) return EMPTY;
    const h = new Uint32Array(cols.length * 2);
    for (let i = 0; i < cols.length; i++) { const c = cols[i]; h[2 * i] = c; h[2 * i + 1] = loc[c]; counts[c] += loc[c]; loc[c] = 0; }
    cols.length = 0;
    return h;
  }

  // copy a chunk + 1-cell border from its 8 neighbours into the padded buffer, and at the same time let every
  // live cell add 1 to its 8 neighbours' counts (cnt is offset by P+1 so the border's neighbours stay in bounds)
  fillPad(cx, cy, ch) {
    const pad = this.pad, cnt = this.cnt, cand = this.cand, M = P + 1;
    const get = (dx, dy) => this.chunks.get(chunkKey(wrapChunk(cx + dx), wrapChunk(cy + dy)));
    let nc = 0, liveIn = 0;
    pad.fill(0);
    if (ch) {
      const c = ch.cells, L = ch.lists[ch.ci] ??= liveList(c);
      liveIn = L.length;
      for (let k = 0; k < L.length; k++) {
        const o = L[k], d = ((o >> 6) + 1) * P + (o & 63) + 1, j = d + M;
        pad[d] = c[o];
        if (cnt[j - P - 1]++ === 0) cand[nc++] = j - P - 1; if (cnt[j - P]++ === 0) cand[nc++] = j - P; if (cnt[j - P + 1]++ === 0) cand[nc++] = j - P + 1;
        if (cnt[j - 1]++ === 0) cand[nc++] = j - 1; if (cnt[j + 1]++ === 0) cand[nc++] = j + 1;
        if (cnt[j + P - 1]++ === 0) cand[nc++] = j + P - 1; if (cnt[j + P]++ === 0) cand[nc++] = j + P; if (cnt[j + P + 1]++ === 0) cand[nc++] = j + P + 1;
      }
    }
    let n;
    if ((n = get(0, -1))) for (let x = 0; x < CHUNK; x++) pad[1 + x] = n.cells[N - CHUNK + x]; else pad.fill(0, 1, 1 + CHUNK);
    if ((n = get(0, 1))) for (let x = 0; x < CHUNK; x++) pad[(P - 1) * P + 1 + x] = n.cells[x]; else pad.fill(0, (P - 1) * P + 1, (P - 1) * P + 1 + CHUNK);
    n = get(-1, 0); for (let y = 0; y < CHUNK; y++) pad[(y + 1) * P] = n ? n.cells[y * CHUNK + CHUNK - 1] : 0;
    n = get(1, 0); for (let y = 0; y < CHUNK; y++) pad[(y + 1) * P + P - 1] = n ? n.cells[y * CHUNK] : 0;
    pad[0] = (n = get(-1, -1)) ? n.cells[N - 1] : 0;
    pad[P - 1] = (n = get(1, -1)) ? n.cells[N - CHUNK] : 0;
    pad[(P - 1) * P] = (n = get(-1, 1)) ? n.cells[CHUNK - 1] : 0;
    pad[P * P - 1] = (n = get(1, 1)) ? n.cells[0] : 0;
    for (let b = 0; b < BORDER.length; b++) {
      const d = BORDER[b];
      if (pad[d] === 0) continue;
      const j = d + M;
      if (cnt[j - P - 1]++ === 0) cand[nc++] = j - P - 1; if (cnt[j - P]++ === 0) cand[nc++] = j - P; if (cnt[j - P + 1]++ === 0) cand[nc++] = j - P + 1;
      if (cnt[j - 1]++ === 0) cand[nc++] = j - 1; if (cnt[j + 1]++ === 0) cand[nc++] = j + 1;
      if (cnt[j + P - 1]++ === 0) cand[nc++] = j + P - 1; if (cnt[j + P]++ === 0) cand[nc++] = j + P; if (cnt[j + P + 1]++ === 0) cand[nc++] = j + P + 1;
    }
    this.nc = nc; this.liveIn = liveIn;
  }

  // Conway B3/S23 with colours + the battle kill rule (all other colours count as enemies).
  // Sparse: only cells that got a neighbour count in fillPad() are looked at, so a chunk with one glider costs
  // a few dozen operations instead of 4096. Also tells whether the result equals `prev` (2 generations ago).
  // since/t: per-cell DECAY bookkeeping (null for a chunk that doesn't exist yet: all its cells are new)
  evolve(out, killed, prev, prevPop, since, t) {
    const pad = this.pad, cnt = this.cnt, cand = this.cand, nc = this.nc, M = P + 1, loc = this.loc, cols = this.locCols, kills = this.kills;
    out.fill(0);
    if (killed) killed.fill(0);
    const live = this.live;
    const decay = since ? this.decay : 0;
    let births = 0, kept = 0, nk = 0, diff = false, minSince = t;
    for (let c = 0; c < nc; c++) {
      const j = cand[c], n = cnt[j]; cnt[j] = 0;
      const p = j - M, y = (p / P) | 0, x = p - y * P;
      if (y < 1 || y > CHUNK || x < 1 || x > CHUNK) continue; // border cell: belongs to a neighbour chunk
      const cur = pad[p], o = (y - 1) * CHUNK + x - 1;
      if (cur === 0) {
        if (n !== 3) continue;
        NB[0] = pad[p - P - 1]; NB[1] = pad[p - P]; NB[2] = pad[p - P + 1]; NB[3] = pad[p - 1];
        NB[4] = pad[p + 1]; NB[5] = pad[p + P - 1]; NB[6] = pad[p + P]; NB[7] = pad[p + P + 1];
        const v = birthColor();
        if (since) { // same colour as 2 generations ago (blinker cell): keeps its age, else it starts fresh
          const s = prev[o] === v ? since[o] : (since[o] = t);
          if (decay && t - s >= decay) { this.decayed++; continue; }
          if (s < minSince) minSince = s;
        }
        out[o] = v; live[births + kept] = o; births++; if (loc[v]++ === 0) cols.push(v);
        if (prev[o] !== v) diff = true;
        continue;
      }
      if (n < 2) continue; // lonely: dies (no enemies around to get the kill)
      let f = 0;
      if (pad[p - P - 1] === cur) f++; if (pad[p - P] === cur) f++; if (pad[p - P + 1] === cur) f++; if (pad[p - 1] === cur) f++;
      if (pad[p + 1] === cur) f++; if (pad[p + P - 1] === cur) f++; if (pad[p + P] === cur) f++; if (pad[p + P + 1] === cur) f++;
      const e = n - f;
      if (e >= 2 && e > f) { // KILL RULE
        NB[0] = pad[p - P - 1]; NB[1] = pad[p - P]; NB[2] = pad[p - P + 1]; NB[3] = pad[p - 1];
        NB[4] = pad[p + 1]; NB[5] = pad[p + P - 1]; NB[6] = pad[p + P]; NB[7] = pad[p + P + 1];
        kills[killerColor(cur)]++; killed[o] = 1; nk++;
      } else if (n === 2 || n === 3) {
        if (since) {
          const s = prev[o] === cur ? since[o] : (since[o] = t);
          if (decay && t - s >= decay) { this.decayed++; continue; }
          if (s < minSince) minSince = s;
        }
        out[o] = cur; live[births + kept] = o; kept++; if (loc[cur]++ === 0) cols.push(cur);
        if (prev[o] !== cur) diff = true;
      }
    }
    const pop = births + kept;
    // live cells without any neighbour never became candidates: they just die.
    // same as prev ⇔ every new live cell is in prev with the same colour, and prev has no others
    return { pop, kills: nk, changed: births > 0 || kept !== this.liveIn, same: !diff && pop === prevPop && nk === 0, list: live.slice(0, pop), minSince };
  }

  // ---------------- editing ----------------
  // ops: flat [x, y, expect, v, …]: set (x,y) to colour v if it currently holds `expect`
  edit(ops) {
    for (let o = 0; o + 3 < ops.length; o += 4) {
      if (!Number.isInteger(ops[o]) || !Number.isInteger(ops[o + 1])) continue;
      const x = wrap(ops[o]), y = wrap(ops[o + 1]), expect = ops[o + 2], v = ops[o + 3];
      const cx = x >> 6, cy = y >> 6, k = chunkKey(cx, cy);
      let ch = this.chunks.get(k);
      if (!ch) {
        if (!v) continue;
        ch = new Chunk(cx, cy); ch.minSince = this.gen; this.chunks.set(k, ch); this.structGen[k] = this.gen; this.structDirty.add(k);
      }
      const i = (y & 63) * CHUNK + (x & 63);
      if (ch.cells[i] !== expect) continue;
      ch.cells[i] = v; ch.since[i] = this.gen; ch.still = false; ch.editGen = this.gen; ch.lists[ch.ci] = null;
      if (v) { ch.pop++; this.counts[v]++; this.pop++; } else { ch.pop--; this.counts[expect]--; this.pop--; }
      this.touched.add(ch);
    }
    for (const ch of this.touched) {
      ch.ver = ch.sv[ch.ci] = ++this.verSeq;
      summarize(ch.cells, ch.lists[ch.ci] = liveList(ch.cells), ch.S[ch.ci]);
    }
  }
  resetKills(id) { this.kills[id] = 0; }

  // what changed since the last flush, for the main thread (all = every chunk, after a step)
  flush(all, counts, kills) {
    const born = [], removed = [];
    for (const k of this.structDirty) {
      const cur = this.chunks.get(k), known = this.announced.get(k);
      if (cur && cur !== known) { born.push({ key: k, cx: cur.cx, cy: cur.cy, buf: cur.buf }); this.announced.set(k, cur); }
      else if (!cur && known) { removed.push(k); this.announced.delete(k); }
    }
    this.structDirty.clear();
    const list = all ? this.chunks.values() : this.touched, upd = new Float64Array((all ? this.chunks.size : this.touched.size) * UPD);
    let o = 0;
    for (const ch of list) {
      if (!this.chunks.has(ch.key)) continue;
      upd[o++] = ch.key; upd[o++] = ch.ci; upd[o++] = ch.ver; upd[o++] = ch.pop; upd[o++] = ch.lastKills; upd[o++] = ch.heat;
    }
    this.touched.clear();
    counts.set(this.counts); kills.set(this.kills);
    return { gen: this.gen, pop: this.pop, skipped: this.skipped, born, removed, upd: upd.subarray(0, o) };
  }
}
