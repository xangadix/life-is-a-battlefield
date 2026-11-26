// Unit checks for the chunked multi-colour world.
import { World } from '../mmo-world.js';
import { WORLD } from '../shared/mmo.js';
import { stepLife } from '../shared/life.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const check = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } console.log('ok  ', m); };
const put = (w, col, cells, ox, oy) => w.edit(cells.flatMap(([x, y]) => [ox + x, oy + y, 0, col]));
const live = w => { const out = []; for (const ch of w.chunks.values()) for (let i = 0; i < 4096; i++) if (ch.cells[i]) out.push([ch.cx * 64 + (i & 63), ch.cy * 64 + (i >> 6), ch.cells[i]]); return out.sort((a, b) => a[1] - b[1] || a[0] - b[0]); };

// 1. glider crossing chunk corners keeps its shape and population
let w = new World('solo', null);
put(w, 7, [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]], 60, 60); // heads down-right, through the 4-chunk corner at (64,64)
for (let i = 0; i < 40; i++) w.step();
const g = live(w);
check(g.length === 5 && g.every(c => c[2] === 7), 'glider survives 40 gens across chunk borders');
check(g[0][0] === 71 && g[0][1] === 70, `glider moved 10 cells diagonally (top cell at ${g[0][0]},${g[0][1]})`);

// 2. matches the reference 2-colour stepper on a random soup that spans several chunks
w = new World('solo', null);
const S = 150, ref = new Uint8Array(S * S);
for (let i = 0; i < ref.length; i++) ref[i] = Math.random() < 0.35 ? (Math.random() < 0.5 ? 1 : 2) : 0;
// keep the reference finite: a dead border of 30 cells around the soup, simulated in a big enough box
const B = 400, big = new Uint8Array(B * B), nxt = new Uint8Array(B * B), kl = new Uint8Array(B * B), kk = [0, 0, 0];
const OFF = 1000; // place the soup at 1000,1000 in the world (a chunk-unaligned spot)
for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { big[(y + 125) * B + x + 125] = ref[y * S + x]; }
put(w, 1, [...ref].map((v, i) => v === 1 ? [i % S, Math.floor(i / S)] : null).filter(Boolean), OFF, OFF);
put(w, 2, [...ref].map((v, i) => v === 2 ? [i % S, Math.floor(i / S)] : null).filter(Boolean), OFF, OFF);
let same = true, a = big, b = nxt;
for (let gen = 0; gen < 30; gen++) {
  stepLife(a, b, kl, B, B, kk); [a, b] = [b, a];
  w.step();
}
// births with 3 different colours can't happen with 2 colours, so the result must be identical
const got = new Map(live(w).map(([x, y, v]) => [`${x - OFF + 125},${y - OFF + 125}`, v]));
let refN = 0;
for (let i = 0; i < a.length; i++) if (a[i]) { refN++; if (got.get(`${i % B},${Math.floor(i / B)}`) !== a[i]) same = false; }
check(same && refN === got.size, `30 gens of a 2-colour soup match the battle-mode simulation exactly (${refN} cells)`);
check(w.kills[1] === kk[1] && w.kills[2] === kk[2], `kill credits match (${w.kills[1]} / ${w.kills[2]})`);

// 3. the world wraps: a glider flying off the corner comes back in at the opposite corner, intact
w = new World('solo', null);
put(w, 3, [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]], WORLD - 10, WORLD - 10);
for (let i = 0; i < 60; i++) w.step();
check(w.pop === 5 && live(w).every(([x, y]) => x < 12 && y < 12), 'a glider wraps around the world corner intact');
// edits outside the map wrap too: a block at (-1,-1) lands in all 4 corners and stays a block
w = new World('solo', null);
put(w, 3, [[0, 0], [1, 0], [0, 1], [1, 1]], -1, -1);
for (let i = 0; i < 10; i++) w.step();
check(live(w).map(c => c.slice(0, 2).join()).join(' ') === `0,0 ${WORLD - 1},0 0,${WORLD - 1} ${WORLD - 1},${WORLD - 1}`, 'a block across the corner seam stays a block');

// 4. three colours: birth with 3 different parents picks one of them
w = new World('solo', null);
put(w, 4, [[0, 0]], 100, 100); put(w, 5, [[2, 0]], 100, 100); put(w, 6, [[1, 2]], 100, 100);
w.step();
const born = live(w).find(([x, y]) => x === 101 && y === 101);
check(born && [4, 5, 6].includes(born[2]), `3-colour birth takes a parent colour (${born?.[2]})`);

// 5. performance: dense random soup over 400 chunks
w = new World('teams', null);
for (let cy = 20; cy < 40; cy++) for (let cx = 20; cx < 40; cx++) {
  const ops = [];
  for (let i = 0; i < 1200; i++) ops.push(cx * 64 + Math.floor(Math.random() * 64), cy * 64 + Math.floor(Math.random() * 64), 0, 1 + Math.floor(Math.random() * 8));
  w.edit(ops);
}
let t0 = performance.now(); for (let i = 0; i < 10; i++) w.step(); const ms = (performance.now() - t0) / 10;
check(true, `step with ${w.chunks.size} chunks / ${w.pop} cells: ${ms.toFixed(1)} ms`);
t0 = performance.now(); const ov = w.overview(); let enc = 0; for (const ch of w.chunks.values()) enc += w.encoded(ch).length;
check(true, `overview ${ov.length} B, all chunks encoded ${(enc / 1024).toFixed(0)} KB in ${(performance.now() - t0).toFixed(1)} ms`);

// 6. save + load round trip
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bl-')), 'w.json');
const p = w.join({ name: 'Ann', team: 3 }).player;
w.file = file; w.save();
const w2 = new World('teams', file);
check(w2.pop === w.pop && w2.chunks.size === w.chunks.size && w2.byToken.get(p.token)?.name === 'Ann', 'world + players survive save/load');
fs.rmSync(path.dirname(file), { recursive: true });

// 7. colour rules for free-for-all
w = new World('solo', null);
check(w.join({ name: 'a', color: '#ff3b3b' }).player, 'first colour accepted');
check(w.join({ name: 'b', color: '#ff3d3d' }).error, 'near-identical colour rejected');
check(w.join({ name: 'c', color: '#202020' }).error, 'dark colour rejected');
check(w.join({ name: 'd', color: '#39ff5a' }).player, 'different colour accepted');

// 8. skipping settled regions (still lifes, blinkers) gives exactly the same world as simulating everything
{
  const rnd0 = Math.random; Math.random = () => 0.5; // births with 3 different parents are random otherwise
  let seed = 7; const R = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const ws = [new World('solo', null), new World('solo', null)]; ws[1].noSkip = true;
  const ps = ws.map(x => [1, 2, 3].map(i => x.join({ name: 'p' + i, color: ['#ff3b3b', '#39ff5a', '#3b82ff'][i - 1] }).player));
  for (const x of ws) { seed = 7; const ops = []; for (let i = 0; i < 6000; i++) ops.push(1900 + Math.floor(R() * 300), 1900 + Math.floor(R() * 300), 0, 1 + Math.floor(R() * 3)); x.edit(ops); }
  let skipped = 0;
  for (let gen = 0; gen < 400; gen++) {
    if (gen % 37 === 36) { const xx = 1900 + (gen * 13) % 300, yy = 1900 + (gen * 7) % 300;
      ws.forEach((x, i) => { ps[i][gen % 3].ink = 300; x.stamp(ps[i][gen % 3], { pattern: 'glider', rot: gen & 3, flip: false, x: xx, y: yy }); x.paint(ps[i][(gen + 1) % 3], { pts: [[xx + 5, yy], [xx + 6, yy]], brush: 2, erase: true }); }); }
    ws[0].step(); ws[1].step(); skipped += ws[0].skipped;
  }
  Math.random = rnd0;
  const [a, b] = ws.map(live);
  check(skipped > 0 && a.length === b.length && a.every((c, i) => c.join() === b[i].join()), `settled skipping matches full simulation (${skipped} chunk-steps skipped, ${a.length} cells)`);
  check([1, 2, 3].every(c => ws[0].counts[c] === ws[1].counts[c] && ws[0].kills[c] === ws[1].kills[c]), 'cell counts and kills match too');
}

// 9. overview pixels computed by the simulation stay consistent with the cells (after steps, skips and edits)
{
  const ok = w => [...w.chunks.values()].every(ch => {
    const sum = w.summary(ch);
    for (let b = 0; b < 64; b++) {
      const by = b >> 3, bx = b & 7, here = new Set();
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { const v = ch.cells[(by * 8 + y) * 64 + bx * 8 + x]; if (v) here.add(v); }
      if (here.size ? !here.has(sum[b]) : sum[b] !== 0) return false;
    }
    return true;
  });
  const x = new World('solo', null), q = x.join({ name: 'q', color: '#ff3b3b' }).player, r2 = x.join({ name: 'r', color: '#39ff5a' }).player;
  let seed = 3; const R = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const ops = []; for (let i = 0; i < 5000; i++) ops.push(500 + Math.floor(R() * 260), 500 + Math.floor(R() * 260), 0, R() < 0.5 ? q.id : r2.id);
  x.edit(ops);
  let good = ok(x);
  for (let g = 0; g < 120; g++) { x.step(); if (g % 30 === 0) { q.ink = 300; x.stamp(q, { pattern: 'glider', rot: 1, flip: false, x: 600, y: 600 }); good &&= ok(x); } }
  check(good && ok(x) && x.sim.skipped >= 0, `overview pixels match the cells (${x.chunks.size} chunks)`);
}
// 10. noise slowly wears away ash and keeps counts / lists consistent
{
  const x = new World('solo', null), q = x.join({ name: 'q', color: '#ff3b3b' }).player;
  const ops = []; for (let by = 0; by < 20; by++) for (let bx = 0; bx < 20; bx++) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) ops.push(1000 + bx * 5 + dx, 1000 + by * 5 + dy, 0, q.id);
  x.edit(ops); // a field of 400 blocks: pure ash
  x.sim.noise = 2e-3; // 100× the real rate, so the test is quick
  let flips = 0;
  for (let g = 0; g < 600; g++) { x.step(); flips += x.sim.flips; }
  const real = live(x).length;
  check(flips > 0 && x.pop < 1600, `noise erodes ash (${flips} flips, 1600 → ${x.pop} cells)`);
  check(real === x.pop && x.counts[q.id] === real, 'population and counts match the cells after noise');
}
// 11. decay: still lifes and blinkers die after DECAY generations, gliders don't, and skipping still matches
{
  const rnd0 = Math.random; Math.random = () => 0.5;
  const ws = [new World('solo', null), new World('solo', null)]; ws[1].noSkip = true;
  for (const x of ws) {
    x.sim.decay = 60;
    const id = x.join({ name: 'z', color: '#ff3b3b' }).player.id, ops = [];
    for (let b = 0; b < 30; b++) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) ops.push(1000 + (b % 6) * 7 + dx, 1000 + ((b / 6) | 0) * 7 + dy, 0, id); // blocks
    for (let b = 0; b < 10; b++) for (const dx of [0, 1, 2]) ops.push(1200 + b * 9 + dx, 1200, 0, id);                                   // blinkers
    for (const [dx, dy] of [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]]) ops.push(1500 + dx, 1500 + dy, 0, id);                              // glider
    x.edit(ops);
  }
  const pops = [[], []]; let skipped = 0;
  for (let g = 0; g < 200; g++) { ws.forEach((x, i) => { x.step(); pops[i].push(x.pop); }); skipped += ws[0].skipped; }
  Math.random = rnd0;
  const [a, b] = ws.map(live);
  check(a.length === b.length && a.every((c, i) => c.join() === b[i].join()) && skipped > 0 && pops[0].join() === pops[1].join(), `decay with skipping matches full simulation (${skipped} chunk-steps skipped)`);
  check(a.length === 5 && a.every(([x, y]) => x > 1500 && y > 1500), `ash decayed, the glider survived (${a.length} cells left)`);
}
console.log('\nall good');
