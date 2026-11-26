// Massive Multiplayer Life: routes + socket namespace /mmo + tick loop for the persistent worlds.
import path from 'node:path';
import { World } from './mmo-world.js';
import { CHUNK, WORLD_CHUNKS, DETAIL_MAX_CHUNKS, MODES, wrapChunk } from './shared/mmo.js';

const SEND_MS = 66;        // max detail updates per second per client ≈ 15
const OVERVIEW_MS = 600;
const META_MS = 1000;
const ME_MS = 250;
const SAVE_MS = 60_000;

export function setupMMO(app, io, root) {
  const worlds = {};
  for (const mode of Object.keys(MODES)) worlds[mode] = new World(mode, path.join(process.env.DATA_DIR || path.join(root, 'data'), `mmo-${mode}.json`), { worker: true });

  app.get('/mmo/:mode', (req, res) => worlds[req.params.mode]
    ? res.sendFile(path.join(root, 'public', 'mmo.html'))
    : res.status(404).send('Unknown game mode'));
  app.get('/api/mmo', (req, res) => res.json(Object.fromEntries(Object.entries(worlds).map(([m, w]) => [m, { online: w.online.size, pop: w.pop, players: w.players.size }]))));

  const nsp = io.of('/mmo');
  nsp.on('connection', socket => {
    const st = socket.data = { world: null, player: null, rect: null, sent: new Map(), lastKeys: '', dirty: false, lastSend: 0, bucket: 40, bucketT: Date.now(), lastLocate: 0 };
    const allow = (cost = 1) => { // simple rate limit on edits
      const now = Date.now();
      st.bucket = Math.min(40, st.bucket + (now - st.bucketT) / 25); st.bucketT = now;
      if (st.bucket < cost) return false;
      st.bucket -= cost; return true;
    };

    socket.on('enter', ({ mode } = {}, ack) => {
      if (typeof ack !== 'function') return;
      const w = worlds[mode];
      if (!w) return ack({ error: 'Unknown game mode.' });
      st.world = w;
      socket.join(mode);
      ack({ ok: true, lobby: w.lobby() });
      socket.emit('overview', w.overview());
      socket.emit('meta', w.meta());
    });
    socket.on('lobby', (_, ack) => { if (st.world && typeof ack === 'function') ack(st.world.lobby()); });
    socket.on('join', (d, ack) => {
      if (typeof ack !== 'function' || !st.world) return;
      if (st.player) { st.world.leave(st.player); st.player = null; }
      const r = st.world.join(d);
      if (r.error) return ack(r);
      const p = st.player = r.player;
      ack({ ok: true, token: p.token, id: p.id, name: p.name, color: p.color, team: p.team, start: st.world.startPoint(p) });
      socket.emit('me', st.world.me(p));
    });
    socket.on('view', v => { // visible rect in cells; null/absent → overview only
      const w = st.world; if (!w) return;
      if (!v || ![v.x0, v.y0, v.x1, v.y1].every(Number.isFinite)) { st.rect = null; return; }
      // the world wraps: the rect may stick out past an edge (unwrapped chunk coords); at most one world wide
      const c = n => Math.max(-WORLD_CHUNKS, Math.min(2 * WORLD_CHUNKS, Math.floor(n / CHUNK)));
      const r = [c(v.x0), c(v.y0), c(v.x1), c(v.y1)];
      r[2] = Math.min(r[2], r[0] + WORLD_CHUNKS - 1); r[3] = Math.min(r[3], r[1] + WORLD_CHUNKS - 1);
      if (r[2] < r[0] || r[3] < r[1] || (r[2] - r[0] + 1) * (r[3] - r[1] + 1) > DETAIL_MAX_CHUNKS) { st.rect = null; return; }
      st.rect = r; st.dirty = true;
    });
    socket.on('paint', d => { if (st.player && allow()) st.world.paint(st.player, d); });
    socket.on('stamp', (d, ack) => {
      if (typeof ack !== 'function') return;
      if (!st.player) return ack({ error: 'Join the game to place cells.' });
      if (!allow(5)) return ack({ error: 'Slow down a little.' });
      ack(st.world.stamp(st.player, d));
    });
    socket.on('locate', (_, ack) => {
      if (!st.player || typeof ack !== 'function' || Date.now() - st.lastLocate < 500) return;
      st.lastLocate = Date.now();
      ack(st.world.locate(st.world.colorOf(st.player)));
    });
    socket.on('disconnect', () => { if (st.player) st.world.leave(st.player); });
  });

  // send the chunks in a client's view that changed since we last sent them
  function sendDetail(socket, w) {
    const st = socket.data, [cx0, cy0, cx1, cy1] = st.rect, keys = [], data = [];
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
      const k = wrapChunk(cy) * WORLD_CHUNKS + wrapChunk(cx), ch = w.chunks.get(k);
      if (!ch) continue;
      keys.push(k);
      if (st.sent.get(k) !== ch.ver) {
        const enc = w.encoded(ch), head = Buffer.allocUnsafe(8);
        head.writeUInt32LE(k, 0); head.writeUInt32LE(enc.length, 4);
        data.push(head, enc); st.sent.set(k, ch.ver);
      }
    }
    const keyStr = keys.join(',') + '|' + st.rect.join(',');
    if (!data.length && keyStr === st.lastKeys) return;
    const present = new Set(keys);
    for (const k of st.sent.keys()) if (!present.has(k)) st.sent.delete(k);
    st.lastKeys = keyStr;
    // all changed chunks in ONE binary blob: [key u32, length u32, deflated bytes]… (socket.io allows max 10 attachments)
    socket.emit('chunks', { gen: w.gen, rect: st.rect, keys, data: Buffer.concat(data) });
  }

  const timers = {};
  setInterval(() => {
    const now = performance.now();
    for (const [mode, w] of Object.entries(worlds)) {
      const stepped = w.tick(now);
      const t = timers[mode] ??= { overview: 0, meta: 0, me: 0, save: now, forget: now };
      const ids = nsp.adapter.rooms.get(mode);
      if (!ids?.size) continue;
      const sockets = [...ids].map(id => nsp.sockets.get(id)).filter(Boolean);
      for (const s of sockets) {
        const st = s.data;
        if (st.rect && (stepped || st.dirty) && now - st.lastSend >= SEND_MS) { sendDetail(s, w); st.dirty = false; st.lastSend = now; }
      }
      if (now - t.overview >= OVERVIEW_MS) { nsp.to(mode).emit('overview', w.overview()); t.overview = now; }
      if (now - t.meta >= META_MS) { nsp.to(mode).emit('meta', w.meta()); t.meta = now; }
      if (now - t.me >= ME_MS) { for (const s of sockets) if (s.data.player) s.emit('me', w.me(s.data.player)); t.me = now; }
    }
  }, 20);

  // persistence + housekeeping
  const saveAll = () => { for (const w of Object.values(worlds)) { try { w.save(); } catch (e) { console.error('save failed:', e.message); } } };
  setInterval(saveAll, SAVE_MS);
  setInterval(() => { for (const w of Object.values(worlds)) w.forgetIdle(); }, 60_000);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { saveAll(); process.exit(0); });
  return worlds;
}
