// End-to-end smoke test: create a game, connect a main screen + 2 controllers, play a little.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { io } from 'socket.io-client';

const PORT = 3999, URL = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'bl-data-')) }, stdio: 'inherit' });
const wait = ms => new Promise(r => setTimeout(r, ms));
const check = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); srv.kill(); process.exit(1); } console.log('ok  ', msg); };
await wait(800);
try {
  for (const p of ['/', '/game/ABCD', '/play/ABCD/1', '/shared/life.js', '/common.js', '/socket.io/socket.io.js', '/qr.svg?data=hello'])
    check((await fetch(URL + p)).ok, `GET ${p}`);
  const { code } = await (await fetch(URL + '/api/games', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"roundSeconds":180}' })).json();
  check(/^[A-Z]{4}$/.test(code), `created game ${code}`);

  const screen = io(URL), metas = [];
  let lastFrame = null;
  screen.on('frame', (m, buf) => { metas.push(m); lastFrame = buf; });
  screen.on('meta', m => metas.push(m));
  const ack = (s, ev, data) => new Promise(r => s.emit(ev, data, r));
  check((await ack(screen, 'watch', { room: code })).ok, 'main screen watches');
  check((await ack(io(URL), 'watch', { room: 'ZZZZ' })).fatal, 'unknown room rejected');

  const p1 = io(URL), p2 = io(URL);
  const j1 = await ack(p1, 'join', { room: code, slot: 1, name: 'Alice' });
  check(j1.token && j1.zone, 'player 1 joined');
  await wait(100);
  check(metas.at(-1).state === 'waiting', 'still waiting with one player');
  check((await ack(io(URL), 'join', { room: code, slot: 1, name: 'Mallory' })).error, 'slot 1 cannot be stolen while connected');
  const j2 = await ack(p2, 'join', { room: code, slot: 2, name: 'Bob' });
  check(j2.token, 'player 2 joined');
  await wait(100);
  check(metas.at(-1).state === 'countdown', 'countdown starts when both are in');
  await wait(3300);
  check(metas.at(-1).state === 'running', 'game is running');

  check((await ack(p1, 'stamp', { pattern: 'gosper', rot: 0, x: 100, y: 100 })).ok, 'P1 stamps a Gosper gun');
  check((await ack(p2, 'stamp', { pattern: 'fishgun', rot: 1, x: 500, y: 200 })).ok, 'P2 stamps a fish gun');
  p1.emit('paint', { pts: [[300, 50], [301, 50]], brush: 3, erase: false });
  p1.emit('zone', { x: 80, y: 80, w: 50, h: 90 });
  await wait(1500);
  const m = metas.at(-1);
  check(m.gen > 10, `simulation advanced to gen ${m.gen}`);
  check(m.players[1].count > 0 && m.players[2].count > 0, `cells: P1 ${m.players[1].count}, P2 ${m.players[2].count}`);
  check(m.players[1].zone.w === 50, 'zone update reached the main screen');
  const raw = inflateSync(Buffer.from(lastFrame));
  check(raw.length === 640 * 360 / 4, `frame decodes (${lastFrame.byteLength} bytes compressed, ${raw.length} raw)`);

  p2.disconnect();
  await wait(150);
  check(metas.at(-1).state === 'paused' && metas.at(-1).reason === 'disconnect', 'pauses when a player drops');
  const p2b = io(URL);
  const r2 = await ack(p2b, 'join', { room: code, slot: 2, name: 'Bob', token: j2.token });
  check(r2.token === j2.token, 'player 2 reconnects with token');
  await wait(150);
  check(metas.at(-1).state === 'countdown', 'resumes with a countdown');

  screen.emit('control', 'restart');
  await wait(150);
  check(metas.at(-1).gen === 0 && metas.at(-1).players[1].count === 0, 'restart resets the board');
  console.log('\nall good');
} finally { srv.kill(); process.exit(0); }
