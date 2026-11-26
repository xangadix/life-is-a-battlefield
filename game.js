// One game room: authoritative simulation, players, ink, round state.
import { deflateSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { W, H, INK_MAX, INK_REGEN, BRUSH_MAX, ZOOM_MIN, ZOOM_MAX, MAX_PAINT_POINTS, LIBRARY, patternCells, stepLife, mod } from './shared/life.js';

const COUNTDOWN_S = 3;
const GPS_MIN = 1, GPS_MAX = 60;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function newPlayer(id) {
  const w = 40, h = 40;
  return {
    id, name: '', token: null, socketId: null, ink: INK_MAX, count: 0,
    zone: { x: (id === 1 ? 0.15 : 0.85) * W - w / 2, y: H / 2 - h / 2, w, h },
  };
}

// states: waiting (lobby) → countdown → running ⇄ paused → over
export class Game {
  constructor(code, { roundSeconds = 300 } = {}) {
    this.code = code;
    this.roundSeconds = roundSeconds; // 0 = endless
    this.grid = new Uint8Array(W * H);
    this.next = new Uint8Array(W * H);
    this.killed = new Uint8Array(W * H);
    this.packed = new Uint8Array(W * H / 4);
    this.players = { 1: newPlayer(1), 2: newPlayer(2) };
    this.gps = 15;
    this.state = 'waiting'; this.reason = '';
    this.lastActive = Date.now();
    this.lastFrame = 0;
    this.reset();
  }

  each() { return [this.players[1], this.players[2]]; }
  bothConnected() { return this.each().every(p => p.socketId); }
  setState(state, reason = '') { this.state = state; this.reason = reason; this.dirtyMeta = true; }

  reset() {
    this.grid.fill(0); this.killed.fill(0);
    this.kills = [0, 0, 0];
    for (const p of this.each()) { p.ink = INK_MAX; p.count = 0; }
    this.gen = 0; this.elapsed = 0; this.acc = 0; this.countdown = 0; this.winner = 0;
    this.dirtyGrid = this.dirtyMeta = true;
  }

  // ---- players ----
  join(slot, name, token, socketId) {
    const p = this.players[slot];
    if (!p) return { error: 'Unknown player slot.' };
    const same = !!token && token === p.token;
    if (p.socketId && !same) return { error: `Player ${slot} is already connected on another device.` };
    const replaced = same && p.socketId && p.socketId !== socketId ? p.socketId : null;
    if (!same) p.token = randomUUID();
    p.name = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 16) || `Player ${slot}`;
    p.socketId = socketId;
    this.dirtyMeta = true;
    this.maybeStart();
    return { token: p.token, replaced, zone: p.zone };
  }
  leave(socketId) {
    for (const p of this.each()) {
      if (p.socketId !== socketId) continue;
      p.socketId = null;
      this.dirtyMeta = true;
      if (this.state === 'countdown' || this.state === 'running') {
        if (this.gen === 0) this.setState('waiting');
        else this.setState('paused', 'disconnect');
      }
    }
  }
  maybeStart() {
    if (!this.bothConnected()) return;
    if (this.state === 'waiting' || (this.state === 'paused' && this.reason === 'disconnect')) this.startCountdown();
  }
  startCountdown() { this.countdown = COUNTDOWN_S; this.setState('countdown'); }

  // ---- main screen controls ----
  togglePause() {
    if (this.state === 'running') this.setState('paused', 'manual');
    else if (this.state === 'paused' && this.bothConnected()) this.startCountdown();
  }
  restart() {
    this.reset();
    if (this.bothConnected()) this.startCountdown(); else this.setState('waiting');
  }
  setSpeed(delta) { this.gps = clamp(this.gps + delta, GPS_MIN, GPS_MAX); this.dirtyMeta = true; }

  // ---- player actions ----
  paint(slot, { pts, brush, erase } = {}) {
    if (this.state !== 'running' || !Array.isArray(pts) || pts.length > MAX_PAINT_POINTS) return;
    const p = this.players[slot], g = this.grid;
    const b = clamp(Math.floor(brush) || 1, 1, BRUSH_MAX), r0 = -Math.floor((b - 1) / 2);
    for (const pt of pts) {
      if (!Array.isArray(pt)) continue;
      const cx = Math.floor(pt[0]), cy = Math.floor(pt[1]);
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
      for (let dy = r0; dy < r0 + b; dy++) for (let dx = r0; dx < r0 + b; dx++) {
        const i = mod(cy + dy, H) * W + mod(cx + dx, W);
        if (erase) { if (g[i] === slot) { g[i] = 0; p.count--; } }
        else if (g[i] === 0 && p.ink >= 1) { g[i] = slot; p.ink -= 1; p.count++; } // only empty cells
      }
    }
    this.dirtyGrid = true;
  }
  // places the pattern on empty + own cells (enemy cells are left alone); all-or-nothing on ink
  stamp(slot, { pattern, rot, x, y } = {}) {
    if (this.state !== 'running') return { error: 'The game is not running.' };
    if (!Object.hasOwn(LIBRARY, pattern)) return { error: 'Unknown pattern.' };
    const cx = Math.floor(x), cy = Math.floor(y);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return { error: 'Bad position.' };
    const p = this.players[slot], g = this.grid;
    const idx = new Set(patternCells(pattern, Number(rot) & 3, slot === 2, cx, cy).map(([a, b]) => mod(b, H) * W + mod(a, W)));
    let cost = 0;
    for (const i of idx) if (g[i] === 0) cost++;
    if (p.ink < cost) return { error: `Not enough ink (${cost} needed).` };
    for (const i of idx) if (g[i] === 0) { g[i] = slot; p.count++; }
    p.ink -= cost;
    this.dirtyGrid = true;
    return { ok: true };
  }
  setZone(slot, z) {
    if (!z || typeof z !== 'object') return;
    const w = clamp(+z.w, ZOOM_MIN, Math.min(ZOOM_MAX, W)), h = clamp(+z.h, 1, H), x = +z.x, y = +z.y;
    if (![w, h, x, y].every(Number.isFinite)) return;
    this.players[slot].zone = { x: mod(x, W), y: mod(y, H), w, h };
    this.dirtyMeta = true;
  }

  // ---- time ----
  update(dt) {
    if (this.state === 'countdown') {
      const before = Math.ceil(this.countdown);
      this.countdown -= dt;
      if (this.countdown <= 0) { this.countdown = 0; this.setState('running'); }
      else if (Math.ceil(this.countdown) !== before) this.dirtyMeta = true;
    }
    if (this.state !== 'running') return;
    this.elapsed += dt;
    this.acc += dt;
    let n = 0;
    while (this.acc >= 1 / this.gps && n < 4) { this.step(); this.acc -= 1 / this.gps; n++; }
    if (this.acc > 1) this.acc = 0;
    if (this.roundSeconds && this.elapsed >= this.roundSeconds) this.finish();
  }
  step() {
    const [c1, c2] = stepLife(this.grid, this.next, this.killed, W, H, this.kills);
    [this.grid, this.next] = [this.next, this.grid];
    this.players[1].count = c1; this.players[2].count = c2;
    for (const p of this.each()) p.ink = Math.min(INK_MAX, p.ink + INK_REGEN);
    this.gen++;
    this.dirtyGrid = true;
  }
  finish() {
    const [a, b] = this.each();
    this.winner = a.count > b.count ? 1 : b.count > a.count ? 2 : 0; // 0 = draw
    this.setState('over');
  }

  // ---- network snapshots ----
  meta() {
    const pub = p => ({ name: p.name, connected: !!p.socketId, ink: Math.floor(p.ink), count: p.count, kills: this.kills[p.id], zone: p.zone });
    return {
      code: this.code, state: this.state, reason: this.reason, countdown: Math.ceil(this.countdown),
      gen: this.gen, gps: this.gps, roundSeconds: this.roundSeconds,
      timeLeft: this.roundSeconds ? Math.max(0, Math.ceil(this.roundSeconds - this.elapsed)) : null,
      winner: this.winner, players: { 1: pub(this.players[1]), 2: pub(this.players[2]) },
    };
  }
  // 2 bits per cell (0 empty, 1 P1, 2 P2, 3 killed flash), 4 cells per byte, zlib-deflated
  frame() {
    const g = this.grid, k = this.killed, out = this.packed;
    for (let i = 0, j = 0; j < out.length; j++, i += 4) {
      out[j] = (k[i] ? 3 : g[i]) | (k[i + 1] ? 3 : g[i + 1]) << 2 | (k[i + 2] ? 3 : g[i + 2]) << 4 | (k[i + 3] ? 3 : g[i + 3]) << 6;
    }
    return deflateSync(out, { level: 1 });
  }
}
