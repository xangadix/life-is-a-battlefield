# Life Is a Battlefield

Conway's Game of Life as a war game, in two modes:

- **1 vs 1 Duel**: one big **battlefield screen** (TV / laptop) shows the whole board. Each of the two players
  controls their own zoomed-in view from a **phone or another browser**.
- **Massive Multiplayer Life**: one persistent 4096×4096 world that everybody plays in at once, from their own device.
  - **Team War** (`/mmo/teams`): pick one of 8 team colours.
  - **Free for All** (`/mmo/solo`): pick any colour nobody else has.

  Add `?watch` to either link to spectate. Spectators can pan around freely or use **Follow the action**.

![The menu: Life Is a Battlefield, with the 1 vs 1 Duel and Massive Multiplayer Life](public/screenshots/menu.jpg)

![A 1 vs 1 duel: the battlefield screen in the middle, the two players' controllers left and right](public/screenshots/battlemode.jpg)

![Free for All in Massive Multiplayer Life, with four players fighting over the map](public/screenshots/screen_6.jpg)

## Run

```bash
npm install
npm start            # http://localhost:6464
```

1. Open `http://localhost:6464` on the big screen. After the intro quote, choose a round length and press **NEW GAME**.
2. The battlefield shows two QR codes / links: one for player 1 (red) and one for player 2 (green).
3. Each player scans their code and enters a nickname. The game starts with a countdown once both are connected.

Phones must be able to reach the server. When the main screen runs on `localhost`, the QR codes use this machine's LAN IP.
Behind a proxy or tunnel, set the address explicitly:

```bash
PUBLIC_URL=https://battle.example.com PORT=6464 npm start
```

## Controls

**Controller (phone):** one finger draws, erases or moves, depending on the mode. Two fingers pan and pinch-zoom.
Tap the minimap to jump. Pick a pattern to stamp it: the preview appears above your finger and the pattern is placed when you lift.
On a computer: left-drag to draw, right-drag to erase, scroll to zoom, WASD/arrows to move, Q/R to rotate, 1/2/3 to switch mode.

**Battlefield screen:** Space pause/resume · R restart · `[` `]` speed.

## Massive Multiplayer Life

- Same rules as the duel. Every colour other than your own counts as an enemy for the kill rule.
  If a cell is born from 3 parents of 3 different colours, it takes the colour of one of them at random.
- The world is stored in 64×64 chunks. Only chunks with life in them use memory or CPU.
- Each world simulates in its own worker thread, with the cells in shared memory, so the server stays responsive. Regions that repeat every 1 or 2 generations (still lifes and blinkers, the debris of old battles) are replayed instead of recomputed.
  The world wraps around: what leaves at one edge comes back in at the opposite edge.
- Everyone can pan and zoom over the whole map. When you zoom far out, you see an overview where 1 pixel is 8×8 cells.
  Tap the minimap to jump, and use **Find me** to fly to your own cells.
- Ink: max 300, refills at 9 per second while you're online. Pattern stamps can be rotated and mirrored.
- Your player and colour are remembered in your browser. In Free for All, a colour becomes free again after
  its owner has been offline for 24 hours with no cells left.
- The worlds are saved to `data/mmo-*.json` every minute and when the server shuts down. Set `DATA_DIR` to store them elsewhere.
- **Keeping it playable:** the simulation runs at up to 10 generations per second. If steps get expensive, it slows down
  automatically so the server stays responsive. Above 1.5 million living cells, nobody can add new cells until some die off.

## Rules

- Conway B3/S23 on a 640×360 board that wraps around at the edges. A new cell takes the colour most of its parents have.
- **Kill rule:** a cell with ≥ 2 enemy neighbours that outnumber its friends dies, and the kill is credited to the enemy.
- Painting and stamping cost ink (max 300, +0.6 per generation) and only fill **empty** cells.
- A timed round ends with the player who has the most cells winning. If a player disconnects, the game pauses until they rejoin
  from the same browser (their slot is remembered), or until someone else scans the QR code.

## Layout

| File | |
|---|---|
| `server.js` | Express + Socket.IO: rooms, QR codes, 60 Hz tick, frame broadcast |
| `game.js` | one game: authoritative simulation, players, ink, round state |
| `shared/life.js` | rules, pattern library, constants (used by server **and** browser) |
| `public/index.html` | intro quote + main menu |
| `public/screen.html` | battlefield screen (`/game/CODE`) |
| `public/play.html` | player controller (`/play/CODE/1` or `/2`) |
| `mmo-world.js` | persistent MMO world (main thread): players, ink, leaderboard, what clients see, save/load |
| `mmo-sim.js`, `mmo-sim-worker.js` | the chunked multi-colour simulation and the worker thread that runs it |
| `mmo-server.js` | MMO routes, `/mmo` socket namespace, per-client chunk streaming |
| `shared/mmo.js` | MMO constants, team colours, colour-distance rules |
| `public/mmo.html` | MMO client: join screen, world view, leaderboard, spectating |
| `test/smoke.js` | duel end-to-end test: `npm run smoke` |
| `test/mmo-world.js`, `test/mmo-smoke.js` | MMO simulation + network tests: `npm test` |

The server runs the simulation. Each frame is 2 bits per cell, zlib-compressed (usually < 5 KB), sent at up to 30 fps to everyone in the room.
# life-is-a-battlefield
