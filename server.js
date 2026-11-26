import express from 'express';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import QRCode from 'qrcode';
import { Game } from './game.js';
import { setupMMO } from './mmo-server.js';

const PORT = Number(process.env.PORT) || 6464;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const MAX_GAMES = 50;
const IDLE_MS = 15 * 60 * 1000;   // drop games nobody has been connected to for 15 min
const FRAME_MS = 1000 / 30;       // max board frames per second per game

// address phones can reach: PUBLIC_URL, or this machine's LAN IP
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  return 'localhost';
}
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://${lanAddress()}:${PORT}`).replace(/\/$/, '');

const games = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newCode() {
  let c;
  do c = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  while (games.has(c));
  return c;
}
const findGame = code => games.get(String(code || '').toUpperCase());

// ---- http ----
const app = express();
app.use(express.json());
app.use(express.static(path.join(ROOT, 'public')));
app.use('/shared', express.static(path.join(ROOT, 'shared')));
app.get('/game/:code', (req, res) => res.sendFile(path.join(ROOT, 'public', 'screen.html')));
app.get('/play/:code/:slot', (req, res) => res.sendFile(path.join(ROOT, 'public', 'play.html')));
app.get('/api/info', (req, res) => res.json({ publicUrl: PUBLIC_URL }));
app.post('/api/games', (req, res) => {
  if (games.size >= MAX_GAMES) return res.status(503).json({ error: 'Too many games running, try again later.' });
  const s = Number(req.body?.roundSeconds);
  const roundSeconds = [0, 180, 300, 600].includes(s) ? s : 300;
  const code = newCode();
  games.set(code, new Game(code, { roundSeconds }));
  res.json({ code });
});
app.get('/qr.svg', async (req, res) => {
  const data = String(req.query.data || '');
  if (!data || data.length > 300) return res.status(400).end();
  const svg = await QRCode.toString(data, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(svg);
});

// ---- sockets ----
const server = http.createServer(app);
const io = new Server(server);
setupMMO(app, io, ROOT); // Massive Multiplayer Life: /mmo/teams, /mmo/solo

io.on('connection', socket => {
  let game = null, slot = 0; // slot 0 = main screen / spectator
  const sendFull = g => socket.emit('frame', g.meta(), g.frame());

  socket.on('watch', ({ room } = {}, ack) => {
    const g = findGame(room);
    if (!g) return ack?.({ error: 'Game not found.', fatal: true });
    game = g; slot = 0;
    socket.join(g.code);
    ack?.({ ok: true });
    sendFull(g);
  });

  socket.on('join', ({ room, slot: s, name, token } = {}, ack) => {
    if (typeof ack !== 'function') return;
    const g = findGame(room);
    if (!g) return ack({ error: 'Game not found.', fatal: true });
    if (game && slot) game.leave(socket.id); // switching slots on the same socket
    const r = g.join(Number(s), name, token, socket.id);
    if (r.error) return ack(r);
    if (r.replaced) { // same player opened the link again elsewhere: the newest connection wins
      const old = io.sockets.sockets.get(r.replaced);
      old?.emit('kicked'); old?.disconnect(true);
    }
    game = g; slot = Number(s);
    socket.join(g.code);
    ack({ ok: true, token: r.token, zone: r.zone });
    sendFull(g);
  });

  socket.on('zone', z => { if (game && slot) game.setZone(slot, z); });
  socket.on('paint', d => { if (game && slot) game.paint(slot, d); });
  socket.on('stamp', (d, ack) => { if (game && slot) { const r = game.stamp(slot, d); if (typeof ack === 'function') ack(r); } });
  socket.on('control', cmd => {
    if (!game || slot) return; // main screen only
    if (cmd === 'pause') game.togglePause();
    else if (cmd === 'restart') game.restart();
    else if (cmd === 'faster') game.setSpeed(5);
    else if (cmd === 'slower') game.setSpeed(-5);
  });
  socket.on('disconnect', () => { if (game && slot) game.leave(socket.id); });
});

// ---- tick: simulate every game, push frames/meta to its room ----
let last = performance.now();
setInterval(() => {
  const now = performance.now(), dt = Math.min(0.25, (now - last) / 1000);
  last = now;
  for (const [code, g] of games) {
    const listeners = io.sockets.adapter.rooms.get(code)?.size || 0;
    if (listeners) g.lastActive = Date.now();
    else if (Date.now() - g.lastActive > IDLE_MS) { games.delete(code); continue; }
    g.update(dt);
    if (g.dirtyGrid && now - g.lastFrame >= FRAME_MS) {
      io.to(code).emit('frame', g.meta(), g.frame());
      g.dirtyGrid = g.dirtyMeta = false; g.lastFrame = now;
    } else if (g.dirtyMeta) {
      io.to(code).emit('meta', g.meta());
      g.dirtyMeta = false;
    }
  }
}, 1000 / 60);

server.listen(PORT, () => {
  console.log(`Life Is a Battlefield running on http://localhost:${PORT}`);
  console.log(`Phones join via ${PUBLIC_URL}  (set PUBLIC_URL to override)`);
});
