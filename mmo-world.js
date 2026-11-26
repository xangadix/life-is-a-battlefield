// A persistent Massive Multiplayer Life world: sparse chunked board, many colours, players, persistence.
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { Sim, N, UPD, CHUNK_BYTES, chunkViews } from './mmo-sim.js';
import { CHUNK, WORLD, BLOCK, SUM, KILLED, INK_MAX, INK_REGEN, TEAMS, chunkKey, colorProblem, wrap } from './shared/mmo.js';
import { BRUSH_MAX, MAX_PAINT_POINTS, LIBRARY, patternCells } from './shared/life.js';

const MAX_POP = 1_500_000;                // above this, nobody can add cells until the world calms down
const FORGET_SOLO_MS = 24 * 3600e3;       // free-for-all: an offline player with no cells loses their colour after a day
const FORGET_TEAM_MS = 30 * 24 * 3600e3;
const MAX_PLAYERS = 60000;                // colour ids are uint16

// what the main thread knows about a chunk: views on the simulation's shared buffers + client caches
class Mirror {
  constructor(key, cx, cy, buf) {
    this.key = key; this.cx = cx; this.cy = cy; this.buf = buf;
    const { V, K, S } = chunkViews(buf); this.V = V; this.K = K; this.S = S;
    this.slot = 0; this.cells = V[0]; this.killed = K[0];
    this.pop = 0; this.lastKills = 0; this.heat = 0; this.ver = 0;
    // compressed cells per buffer: a blinking chunk alternates between 2 buffers with unchanged content
    this.encVer = [-1, -1, -1]; this.enc = [null, null, null];
  }
}

export class World {
  // worker: run the simulation in its own thread (the server); otherwise in-process and stepped by hand (tests)
  constructor(mode, file, { worker = false } = {}) {
    this.mode = mode; this.file = file;
    this.chunks = new Map();      // key → Mirror
    this.players = new Map();     // id → player
    this.byToken = new Map();
    this.online = new Set();      // players with ≥ 1 socket
    // live cells / kills per colour id (teams: team 1..8, solo: player id), written by the simulation
    this.counts = new Uint32Array(new SharedArrayBuffer(65536 * 4));
    this.kills = new Uint32Array(new SharedArrayBuffer(65536 * 4));
    this.encBuf = new Uint16Array(N);
    this.gen = 0; this.pop = 0; this.nextId = 1; this.skipped = 0;
    this.stepMs = 0; this.gps = 0; this.changed = false; this.lastTick = performance.now();
    const init = this.load();
    if (worker) {
      this.worker = new Worker(new URL('./mmo-sim-worker.js', import.meta.url), { workerData: { counts: this.counts.buffer, kills: this.kills.buffer } });
      this.worker.on('message', m => this.apply(m));
      this.worker.on('error', e => console.error(`${mode} simulation crashed:`, e));
      this.worker.postMessage({ type: 'init', ...init });
    } else {
      this.sim = new Sim();
      this.sim.adopt(init);
      this.pop = this.sim.pop;
      this.counts.set(this.sim.counts);
    }
  }

  colorOf(p) { return this.mode === 'teams' ? p.team : p.id; }
  full() { return this.pop >= MAX_POP; }
  get noSkip() { return this.sim.noSkip; }
  set noSkip(v) { this.sim.noSkip = v; }

  // ---------------- simulation ----------------
  // returns true when cells changed since the last call (a step or edits arrived)
  tick(now) {
    const dt = Math.min(1, (now - this.lastTick) / 1000); this.lastTick = now;
    for (const p of this.online) p.ink = Math.min(INK_MAX, p.ink + INK_REGEN * dt);
    if (this.sim && now >= (this.nextStep ?? 0)) { // in-process: same pacing as the worker
      const t0 = performance.now(); this.step();
      this.stepMs = performance.now() - t0; this.gps = 1000 / Math.max(100, this.stepMs * 2.5);
      this.nextStep = now + 1000 / this.gps;
    }
    const c = this.changed; this.changed = false;
    return c;
  }
  step() { this.sim.step(); this.apply({ type: 'step', ...this.sim.flush(true, this.counts, this.kills) }); }
  close() { return this.worker?.terminate(); }

  // a step or edit report from the simulation
  apply(m) {
    const chunks = this.chunks;
    for (const k of m.removed) chunks.delete(k);
    for (const b of m.born) chunks.set(b.key, new Mirror(b.key, b.cx, b.cy, b.buf));
    const u = m.upd;
    for (let o = 0; o < u.length; o += UPD) {
      const ch = chunks.get(u[o]); if (!ch) continue;
      const slot = u[o + 1];
      ch.slot = slot; ch.cells = ch.V[slot]; ch.killed = ch.K[slot];
      ch.ver = u[o + 2]; ch.pop = u[o + 3]; ch.lastKills = u[o + 4]; ch.heat = u[o + 5];
    }
    this.gen = m.gen; this.pop = m.pop; this.skipped = m.skipped;
    if (m.type === 'step' && m.stepMs !== undefined) { this.stepMs = m.stepMs; this.gps = m.gps; }
    this.changed = true;
  }

  // ---------------- editing ----------------
  edit(ops) {
    if (!ops.length) return;
    if (this.worker) this.worker.postMessage({ type: 'edit', ops: Int32Array.from(ops) });
    else { this.sim.edit(ops); this.apply({ type: 'edit', ...this.sim.flush(false, this.counts, this.kills) }); }
  }
  resetKills(id) {
    this.kills[id] = 0;
    if (this.worker) this.worker.postMessage({ type: 'resetKills', id }); else this.sim.resetKills(id);
  }
  cellAt(x, y) {
    x = wrap(x); y = wrap(y);
    const ch = this.chunks.get(chunkKey(x >> 6, y >> 6));
    return ch ? ch.cells[(y & 63) * CHUNK + (x & 63)] : 0;
  }

  paint(p, { pts, brush, erase } = {}) {
    if (!Array.isArray(pts) || pts.length > MAX_PAINT_POINTS) return;
    if (!erase && this.full()) return;
    const col = this.colorOf(p), ops = [], seen = new Set();
    const b = Math.max(1, Math.min(BRUSH_MAX, Math.floor(brush) || 1)), r0 = -Math.floor((b - 1) / 2);
    for (const pt of pts) {
      if (!Array.isArray(pt)) continue;
      const cx = Math.floor(pt[0]), cy = Math.floor(pt[1]);
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
      for (let dy = r0; dy < r0 + b; dy++) for (let dx = r0; dx < r0 + b; dx++) {
        const x = wrap(cx + dx), y = wrap(cy + dy), k = y * WORLD + x;
        if (seen.has(k)) continue;
        seen.add(k);
        if (erase) { if (this.cellAt(x, y) === col) ops.push(x, y, col, 0); }
        else if (p.ink >= 1 && this.cellAt(x, y) === 0) { ops.push(x, y, 0, col); p.ink -= 1; }
      }
    }
    this.edit(ops);
  }
  stamp(p, { pattern, rot, flip, x, y } = {}) {
    if (!Object.hasOwn(LIBRARY, pattern)) return { error: 'Unknown pattern.' };
    if (this.full()) return { error: 'The world is full right now. Wait for some cells to die.' };
    const cx = Math.floor(x), cy = Math.floor(y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return { error: 'Bad position.' };
    const col = this.colorOf(p);
    const cells = patternCells(pattern, Number(rot) & 3, !!flip, cx, cy).map(([a, b]) => [wrap(a), wrap(b)]).filter(([a, b]) => this.cellAt(a, b) === 0);
    const uniq = [...new Map(cells.map(c => [c[0] + ',' + c[1], c])).values()];
    if (p.ink < uniq.length) return { error: `Not enough ink (${uniq.length} needed).` };
    const ops = [];
    for (const [a, b] of uniq) { ops.push(a, b, 0, col); p.ink -= 1; }
    this.edit(ops);
    return { ok: true };
  }

  // ---------------- players ----------------
  takenColors() {
    const out = [];
    if (this.mode === 'solo') for (const p of this.players.values()) out.push(p.color);
    return out;
  }
  join({ token, name, team, color } = {}) {
    const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 16);
    let p = token ? this.byToken.get(String(token)) : null;
    if (p) {
      if (clean(name)) p.name = clean(name);
    } else {
      if (token && !name && !team && !color) return { error: 'unknown token' }; // stale auto-rejoin → show the join screen
      if (this.players.size >= MAX_PLAYERS) return { error: 'This world is full of players.' };
      p = { id: 0, token: randomUUID(), name: clean(name), team: 0, color: '', ink: INK_MAX, lastSeen: Date.now(), sockets: 0 };
      if (this.mode === 'teams') {
        p.team = Number(team);
        if (!TEAMS[p.team]) return { error: 'Pick a team.' };
        p.color = TEAMS[p.team].color;
      } else {
        const problem = colorProblem(String(color), this.takenColors());
        if (problem) return { error: problem };
        p.color = String(color).toLowerCase();
      }
      while (this.players.has(this.nextId) || this.nextId >= KILLED) this.nextId = this.nextId >= 65000 ? 1 : this.nextId + 1;
      p.id = this.nextId++;
      if (!p.name) p.name = `player ${p.id}`;
      this.players.set(p.id, p); this.byToken.set(p.token, p);
      if (this.mode === 'solo') this.resetKills(p.id);
    }
    p.sockets++; p.lastSeen = Date.now(); this.online.add(p);
    return { player: p };
  }
  leave(p) {
    p.sockets = Math.max(0, p.sockets - 1); p.lastSeen = Date.now();
    if (!p.sockets) this.online.delete(p);
  }
  forgetIdle() {
    const now = Date.now();
    for (const p of this.players.values()) {
      if (p.sockets) continue;
      const solo = this.mode === 'solo';
      if (now - p.lastSeen > (solo ? FORGET_SOLO_MS : FORGET_TEAM_MS) && (!solo || this.counts[p.id] === 0)) {
        this.players.delete(p.id); this.byToken.delete(p.token);
        if (solo) this.resetKills(p.id);
      }
    }
  }

  // ---------------- what clients see ----------------
  encoded(ch) { // chunk cells as uint16 (KILLED = white flash), deflated; cached per version
    const s = ch.slot;
    if (ch.encVer[s] !== ch.ver) {
      const t = this.encBuf; t.set(ch.cells);
      for (let i = 0; i < N; i++) if (ch.killed[i]) t[i] = KILLED;
      ch.enc[s] = deflateSync(Buffer.from(t.buffer, 0, N * 2), { level: 1 });
      ch.encVer[s] = ch.ver;
    }
    return ch.enc[s];
  }
  summary(ch) { return ch.S[ch.slot]; } // 8×8 overview pixels, computed by the simulation
  overview() { // [cx, cy, 64 summary pixels] per live chunk, deflated
    const out = new Uint16Array(this.chunks.size * (2 + SUM * SUM));
    let o = 0;
    for (const ch of this.chunks.values()) { out[o++] = ch.cx; out[o++] = ch.cy; out.set(this.summary(ch), o); o += SUM * SUM; }
    return deflateSync(Buffer.from(out.buffer, 0, o * 2), { level: 1 });
  }
  locate(col) { // centre of the chunk with most of this colour (approximate, from the overview)
    let best = null, bestN = 0;
    for (const ch of this.chunks.values()) {
      const s = this.summary(ch); let n = 0;
      for (let i = 0; i < s.length; i++) if (s[i] === col) n++;
      if (n > bestN) { bestN = n; best = ch; }
    }
    return best ? { x: best.cx * CHUNK + CHUNK / 2, y: best.cy * CHUNK + CHUNK / 2 } : null;
  }
  startPoint(p) {
    const found = this.locate(this.colorOf(p));
    if (found) return found;
    const r = () => WORLD / 2 + (Math.random() - 0.5) * WORLD * 0.5;
    return { x: Math.round(r()), y: Math.round(r()) };
  }
  hotspot() {
    let best = null;
    for (const ch of this.chunks.values()) if (!best || ch.heat + ch.pop / 4096 > best.heat + best.pop / 4096) best = ch;
    return best ? { x: best.cx * CHUNK + CHUNK / 2, y: best.cy * CHUNK + CHUNK / 2 } : null;
  }
  leaderboard() {
    if (this.mode === 'teams') {
      const online = new Array(TEAMS.length).fill(0);
      for (const p of this.online) online[p.team]++;
      return TEAMS.slice(1).map((t, i) => ({ id: i + 1, name: t.name, color: t.color, cells: this.counts[i + 1], kills: this.kills[i + 1], online: online[i + 1] }))
        .sort((a, b) => b.cells - a.cells || b.kills - a.kills);
    }
    return [...this.players.values()]
      .filter(p => this.counts[p.id] || p.sockets)
      .map(p => ({ id: p.id, name: p.name, color: p.color, cells: this.counts[p.id], kills: this.kills[p.id], online: p.sockets > 0 }))
      .sort((a, b) => b.cells - a.cells || b.kills - a.kills);
  }
  meta() {
    const board = this.leaderboard();
    this.ranks = new Map(board.map((r, i) => [r.id, i + 1]));
    this.rankOf = board.length;
    return {
      mode: this.mode, gen: this.gen, gps: Math.round(this.gps * 10) / 10, pop: this.pop, chunks: this.chunks.size,
      online: this.online.size, full: this.full(), hot: this.hotspot(),
      board: board.slice(0, 12),
      palette: this.mode === 'solo' ? board.map(r => [r.id, r.color]).sort((a, b) => a[0] - b[0]) : null, // stable order: only changes when players do
    };
  }
  me(p) {
    const col = this.colorOf(p);
    return { ink: Math.floor(p.ink), cells: this.counts[col], kills: this.kills[col], rank: this.ranks?.get(col) ?? null, of: this.rankOf ?? 0 };
  }
  lobby() {
    const board = this.leaderboard();
    return { mode: this.mode, online: this.online.size, pop: this.pop, teams: this.mode === 'teams' ? board : null, taken: this.takenColors() };
  }

  // ---------------- persistence ----------------
  save() {
    if (!this.file) return;
    const data = {
      mode: this.mode, gen: this.gen, nextId: this.nextId,
      players: [...this.players.values()].map(({ sockets, ...p }) => ({ ...p, ink: Math.floor(p.ink) })),
      kills: [...this.kills.entries()].filter(([, n]) => n).map(([i, n]) => [i, n]),
      chunks: [...this.chunks.values()].filter(ch => ch.pop).map(ch => [ch.cx, ch.cy, deflateSync(Buffer.from(ch.cells.buffer, ch.cells.byteOffset, N * 2)).toString('base64')]),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(data));
    fs.renameSync(this.file + '.tmp', this.file);
  }
  load() { // returns what the simulation starts from
    const init = { gen: 0, kills: [], chunks: [] };
    if (!this.file || !fs.existsSync(this.file)) return init;
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.gen = init.gen = d.gen || 0; this.nextId = d.nextId || 1;
      for (const p of d.players || []) { p.sockets = 0; this.players.set(p.id, p); this.byToken.set(p.token, p); }
      init.kills = d.kills || [];
      for (const [i, n] of init.kills) this.kills[i] = n;
      let pop = 0;
      for (const [cx, cy, b64] of d.chunks || []) {
        const raw = inflateSync(Buffer.from(b64, 'base64'));
        const key = chunkKey(cx, cy), buf = new SharedArrayBuffer(CHUNK_BYTES), ch = new Mirror(key, cx, cy, buf);
        new Uint8Array(buf, 0, N * 2).set(raw.subarray(0, N * 2));
        for (let i = 0; i < N; i++) if (ch.cells[i]) { ch.pop++; this.counts[ch.cells[i]]++; }
        pop += ch.pop;
        this.chunks.set(key, ch); init.chunks.push({ cx, cy, buf });
      }
      this.pop = pop;
      console.log(`loaded ${this.mode} world: gen ${this.gen}, ${this.chunks.size} chunks, ${pop} cells, ${this.players.size} players`);
    } catch (e) { console.error(`could not load ${this.file}:`, e.message); }
    return init;
  }
}
