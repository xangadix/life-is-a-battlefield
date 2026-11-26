// End-to-end check of the MMO namespace: enter, join (teams + solo), view, paint, stamp, chunks, overview, persistence.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { io } from 'socket.io-client';

const PORT = 3997, URL = `http://localhost:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-data-'));
const start = () => spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, DATA_DIR: DATA }, stdio: ['ignore', 'ignore', 'inherit'] });
let srv = start();
const wait = ms => new Promise(r => setTimeout(r, ms));
const done = code => { srv.kill('SIGKILL'); fs.rmSync(DATA, { recursive: true, force: true }); process.exit(code); };
const check = (c, m) => { if (!c) { console.error('FAIL:', m); done(1); } console.log('ok  ', m); };
const ack = (s, ev, d) => new Promise(r => s.emit(ev, d, r));
await wait(900);

check((await fetch(URL + '/mmo/teams')).ok && (await fetch(URL + '/mmo/solo')).ok, 'MMO pages served');
check((await fetch(URL + '/mmo/nope')).status === 404, 'unknown mode → 404');

// team war
const a = io(URL + '/mmo'), b = io(URL + '/mmo'), spec = io(URL + '/mmo');
const got = { a: [], spec: [], over: 0, meta: null, me: null };
a.on('chunks', m => got.a.push(m)); spec.on('chunks', m => got.spec.push(m));
spec.on('overview', () => got.over++); spec.on('meta', m => got.meta = m); a.on('me', m => got.me = m);
for (const s of [a, b, spec]) check((await ack(s, 'enter', { mode: 'teams' })).ok, 'enter teams world');
check((await ack(a, 'join', { name: 'Ann' })).error, 'joining without a team is rejected');
const ja = await ack(a, 'join', { name: 'Ann', team: 1 });
const jb = await ack(b, 'join', { name: 'Ben', team: 3 });
check(ja.token && jb.token && ja.start, 'two players joined different teams');

a.emit('view', { x0: 1900, y0: 1900, x1: 2200, y1: 2100 });
spec.emit('view', { x0: 1900, y0: 1900, x1: 2200, y1: 2100 });
check((await ack(a, 'stamp', { pattern: 'gosper', rot: 0, flip: false, x: 2000, y: 2000 })).ok, 'team 1 stamps a Gosper gun');
check((await ack(b, 'stamp', { pattern: 'lwss', rot: 0, flip: true, x: 2080, y: 1995 })).ok, 'team 3 stamps a ship');
b.emit('paint', { pts: [[2100, 2050], [2101, 2050]], brush: 3, erase: false });
await wait(2500);
const last = got.a.at(-1);
check(last && last.keys.length > 0 && last.rect.length === 4, `player receives chunk updates (${got.a.length} msgs, ${last?.keys.length} chunks in view)`);
const total = got.a.reduce((n, m) => n + m.data.byteLength, 0);
check(true, `chunk traffic so far: ${(total / 1024).toFixed(1)} KB`);
const blob = Buffer.from(got.a.find(m => m.data.byteLength > 0).data), len = blob.readUInt32LE(4);
check(inflateSync(blob.subarray(8, 8 + len)).length === 64 * 64 * 2, 'chunk payload decodes to 64×64 uint16');
// regression: many chunks changing at once used to exceed socket.io's 10-attachment limit → "parse error" disconnects
let dropped = false; a.on('disconnect', () => { dropped = true; });
for (let i = 0; i < 20; i++) await ack(a, 'stamp', { pattern: 'glider', rot: i & 3, x: 1910 + (i % 5) * 64, y: 1910 + Math.floor(i / 5) * 50 });
await wait(1500);
const busy = got.a.at(-1);
check(!dropped && busy.keys.length > 10, `${busy.keys.length} chunks in view stream without disconnects`);
check(got.spec.length > 0, 'spectator receives chunks too');
check(got.over > 0 && got.meta?.board?.length === 8, 'overview + leaderboard (8 teams) arrive');
check(got.meta.board.find(r => r.id === 1).cells > 0 && got.meta.board.find(r => r.id === 3).cells > 0, 'both teams have living cells');
check(got.me && got.me.ink < 300 && got.me.rank >= 1, `player gets personal stats (ink ${got.me.ink}, rank ${got.me.rank})`);
const loc = await ack(a, 'locate', null);
check(loc && Math.abs(loc.x - 2000) < 200, `"find me" points near the gun (${loc?.x}, ${loc?.y})`);
spec.emit('view', null); // zoomed out: overview only
check((await ack(spec, 'stamp', { pattern: 'glider', x: 10, y: 10 })).error, 'spectator cannot stamp');

// free for all
const c = io(URL + '/mmo'), d = io(URL + '/mmo');
await ack(c, 'enter', { mode: 'solo' }); await ack(d, 'enter', { mode: 'solo' });
const jc = await ack(c, 'join', { name: 'Cleo', color: '#3b82ff' });
check(jc.id && jc.color === '#3b82ff', 'free-for-all player gets their own colour');
check((await ack(d, 'join', { name: 'Dan', color: '#3a83fe' })).error, 'a nearly identical colour is refused');
const lobby = await ack(d, 'lobby', null);
check(lobby.taken.includes('#3b82ff'), 'lobby lists taken colours');
check((await ack(c, 'stamp', { pattern: 'glider', rot: 1, x: 500, y: 500 })).ok, 'solo player stamps');

// reconnect with token + persistence across restart
a.disconnect();
const a2 = io(URL + '/mmo'); await ack(a2, 'enter', { mode: 'teams' });
const ra = await ack(a2, 'join', { token: ja.token });
check(ra.team === 1 && ra.name === 'Ann', 'player rejoins with token');
await wait(300);
srv.kill('SIGTERM'); await wait(800);
check(fs.existsSync(path.join(DATA, 'mmo-teams.json')), 'world saved on shutdown');
srv = start(); await wait(1200);
const s2 = await (await fetch(URL + '/api/mmo')).json();
check(s2.teams.pop > 0 && s2.solo.players >= 1, `world restored after restart (${s2.teams.pop} cells, ${s2.solo.players} solo players)`);
console.log('\nall good');
done(0);
