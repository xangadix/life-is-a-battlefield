# Life Is a Battlefield: handoff notes

State of the project at the end of the first long working session (2026-11-24/25), for whoever (human or Claude) continues it.
`README.md` covers rules, controls and the file layout. This file covers **why things are the way they are**, what is fragile, and what is still open.

## What it is

A battle version of Conway's Game of Life, as a Node app (Express + socket.io, ESM, Node ≥ 18; the user's server runs Node 22).
It started as a single `index.html` (still in the root together with `index_backup.html`; the app doesn't use either).

- **Home page** (`public/index.html`):
  1. "CLICK TO ENTER", only if the browser blocks sound.
  2. Quote: *"In the grim darkness of the infinite grid, there is only war"*. White on black, fades in and out, must stay on one line.
  3. Menu with the title **LIFE IS A BATTLEFIELD** and menu music.
- **1 vs 1 Duel:**
  - NEW GAME → `/game/:code` is the main screen (the "battlefield", with QR codes and join status).
  - Two phones join via `/play/:code/:slot` with a nickname. The game auto-starts when both are in.
  - The server simulates a 640×360 torus authoritatively (`game.js`, `shared/life.js`).
- **Massive Multiplayer Life:** two persistent worlds, `/mmo/teams` (Team War, 8 fixed colours) and `/mmo/solo` (Free for All, pick any colour not too close to a taken one).
  - The map is 4096×4096 and wraps around (a torus), since 2026-11-26. Before that the edges were dead.
  - Everyone pans the whole map and plays from one page (`public/mmo.html`). `?watch` gives spectate mode.
- **Battle rule (both modes):**
  - Normal B3/S23.
  - A newborn cell takes the majority colour of its 3 parents (a random parent if all three differ).
  - A cell dies if it has ≥ 2 enemy neighbours and more enemy than friendly neighbours. The most common enemy colour gets the kill.
  - Colours never mix.

## Running it

- `npm start` serves on **port 6464**, because 3000 isn't public. `PUBLIC_URL` overrides the address shown in the QR codes, which is otherwise the LAN IP (89.200.203.121).
- `npm test` runs `test/mmo-world.js` (simulation correctness), `test/mmo-smoke.js` (MMO over sockets, port 3997) and `test/smoke.js` (duel, port 3999). All 46 checks pass.
- **The user (daan) runs the server themselves** to see the logs. Don't start or keep it running from Claude Code. For experiments, use a test port and `DATA_DIR=<temp dir>`, and stop it afterwards.
- Worlds are saved to `data/mmo-{teams,solo}.json` every 60 s and on SIGINT/SIGTERM.

## Environment gotchas

- **Slow machine:** 2 cores, 4 GB RAM, swap nearly full. Claude Code reaps background processes under memory pressure. Wall-clock benchmarks vary 2× when the user's server is running, so compare with `process.cpuUsage()`.
- **Permissions:** Claude Code runs as user `claude`, the project belongs to `daan`. Files are shared with ACLs, and default ACLs on the directories give `daan` rwX on new files. If the user's server gets `EACCES` again, run `setfacl -m u:daan:rwX <path>`, or `-d -m` for directory defaults.
- **socket.io-parser limit:** at most 10 binary attachments per packet, or the client disconnects with a "parse error". That's why `sendDetail` packs all changed chunks into **one** blob (`[key u32, len u32, deflated bytes]…`). A regression test covers this.
- **Shell kill commands:** `pkill -f <pattern>` matched its own shell once and killed the command. Find a PID with `ss -ltnpH 'sport = :PORT'` and check its owner instead.
- **No ffmpeg** on the machine. Headless Chrome `--dump-dom` doesn't wait for async work such as `decodeAudioData`.

## MMO architecture (the performance work)

The worlds grew to about 265k cells, with glider streams from guns all over the map. Speed went 1.9 gen/s → ~10 (cap) → 3.4 as the world grew → about 7–10 after the last round of fixes. Here's how it works now.

**`mmo-sim.js`: the simulation.**
- 64×64 chunks. Every chunk owns **one SharedArrayBuffer** holding:
  - 3 cell buffers (current, previous, next) as Uint16 colour ids;
  - 3 overview summaries (8×8 pixels);
  - 3 kill-marker buffers.
- The simulation only writes into the *next* buffer and then rotates (`setSlots`), so the main thread can read the current buffer without locks.
- **Sparse evolve:**
  - `fillPad` copies the chunk plus a 1-cell border into a 66×66 pad, and every live cell bumps its 8 neighbours' counts (`cnt`/`cand`, offset by P+1).
  - `evolve` only visits candidates, so the cost is per live cell, not per 4096-cell chunk.
  - Each chunk keeps per-buffer **live-cell lists** (`lists[slot]`, null = rescan).
- **Settled-region skipping:**
  - If a chunk and its 8 neighbours equal their state 2 generations ago (still lifes, blinkers), without kills or edits, the next state is the previous buffer. Nothing is computed.
  - What has to stay true for this to be correct: `still` flags, `structGen` (when a chunk appeared or disappeared), `editGen` (2-step guard after edits), `prevPop` and the per-buffer histograms (`hist`) for the colour counts.
  - The "same as 2 generations ago" test runs inside evolve: every written cell matches `prev` and pop === prevPop.
  - A test checks that skipping gives a result identical to `noSkip` (deterministic `Math.random`).
- Per-buffer versions (`sv`) mean a blinking chunk reuses its 2 versions, so the main thread's compressed cache (`enc[slot]`) hits.

**`mmo-sim-worker.js`:** one worker per world.
- Steps at max 10 gen/s, with at least a 5 ms gap so edits get in.
- After each step it posts `{born, removed, upd: Float64Array[key, slot, ver, pop, lastKills, heat]…}`.
- Counts and kills are copied into shared Uint32Arrays.

**`mmo-world.js`: the main thread.**
- Handles players, ink, leaderboard, meta, overview (packs the shared summaries), `encoded()` per chunk and save/load.
- `Mirror` objects are views on the worker's buffers.
- Edits (`paint`/`stamp`) check empty cells and ink against the mirror, then send `[x, y, expect, v]…` ops to the worker.
- `new World(mode, file)` without `{worker: true}` runs the simulation in-process (tests: `w.step()`, `w.edit()`, `w.sim`).

**`mmo-server.js`:**
- Socket namespace `/mmo`.
- Each client sends its view rectangle. It gets changed chunks only when the view covers ≤ 260 chunks.
- Overview every 600 ms, meta every 1 s, personal stats ("me") every 250 ms.

**Measured on the real world (265k cells):**
- about 100 ms CPU per step (was 243);
- main-thread overview 10 ms (was 118);
- server response time 3 ms average;
- about 300 MB RSS for the server.

## Wrapping (2026-11-26)

- `wrap()` / `wrapChunk()` in `shared/mmo.js` (bit masks, so they also work for negative numbers). The simulation, `World.cellAt/paint/stamp` and `Sim.edit/cellAt` wrap every coordinate.
- The client keeps the camera inside [0, WORLD). It sends a view rect that may stick out past the seam, and the server wraps each chunk key. Chunks are drawn at the copy nearest the camera (`nearCopy`), the overview is tiled 3×3, and `flyTo` takes the short way around (`near`). The seam is drawn as the old red border line (the user found wrapping without it confusing).
- Trade-off the user accepted: gliders from guns and the space nonfiller's ring no longer leave the world, so traffic only stops when it hits something.
- Also fixed: `sendView` used to drop the last view change inside its 100 ms throttle, so after quick zooms parts of the view only showed the blurry overview.

## Donut view (2026-11-26)

- 🍩 button in the MMO header (or `?donut` in the URL; the choice is remembered in localStorage as `bl:donut`) swaps the flat map for the whole world on a spinning torus. A square that wraps both ways is exactly a torus surface, so nothing is cut.
- `public/donut.js`: plain WebGL, no libraries. Texture = the overview canvas (1 px per 8×8 cells), refreshed on every overview message, with the red seam drawn on the texture edges. The world's centre faces the camera on the outside of the ring; the seams meet at the back, on the inside.
- Drag to turn, wheel or pinch to zoom; after 3 s idle it slowly spins around its own axis. Watch-only: drawing stays in the flat view, and the page sends `view: null` (overview only) while the donut is up.
- Tested in headless Chrome with SwiftShader (`--use-angle=swiftshader --enable-unsafe-swiftshader`); a real phone hasn't been tried yet.

## Open topics / ideas

1. **A game rule to keep the world manageable.** Chosen (2026-11-25): **stale-cell decay + a little noise**, MMO only. **2026-11-26: noise turned off** (`NOISE = 0`): it made flying rakes dissolve for no visible reason. The user wants it off; its code and test stay. Decay stays on at 3000.
   - `DECAY = 3000` (5 min) in `mmo-sim.js`: a cell that has looked the same for that long (same colour as 2 generations ago, so still lifes and blinkers) dies. Per-cell `since[]` (the generation it last changed), `minSince` per chunk; a settled chunk is simulated anyway when `t - minSince >= DECAY`. A test checks skip = noSkip with decay on.
   - Side effect: static parts of guns (the Gosper gun's end blocks) decay too, so **guns live about 5 minutes**, then break into debris that decays later.
   - `NOISE = 2e-5`: per live cell per generation, a random cell in its 3×3 neighbourhood flips (kill, or birth in that cell's colour), through `edit()`.
   - Only the worker turns both on; in-process `World`s (tests) have them off unless `sim.decay` / `sim.noise` are set.
   - Earlier notes: The load is now mostly *moving* stuff (glider streams from guns), so fading debris alone won't help much. Options discussed:
   - erosion of settled chunks;
   - fade-to-grey then disappear;
   - score decay for old cells;
   - gliders dying at the world edge (moot since the world wraps; gliders now circle until they hit something);
   - ink upkeep for guns;
   - age-based fading.
2. **Menu music:** `public/music/life_is_a_battlefield.mp3`, user-supplied, 294 s.
   - It starts at `MUSIC_START = 36` s (also the `#t=36` in the `<audio>` src) to skip the long intro, and loops back there.
   - 36 s is an estimate from the source MIDI (the vocal melody enters at about 36–40 s). The MP3 is shorter than the MIDI, so the exact mapping is unknown. Adjust it if it starts awkwardly.
   - Not checked by ear yet; the user still has to try it in a real browser.
   - The music only plays on the menu: not during the quote, and game pages have no audio.
   - If the MP3 was made from bitmidi's 69947.mid, it is a cover of a copyrighted song. Fine on a private server; worth replacing before the game goes public.
3. **Offered but not done:**
   - more server logging (joins, leaves, periodic stats);
   - a pm2/systemd setup;
   - 16×16 sub-chunk tiles for settledness (more skipping next to active areas);
   - bit-parallel or WASM evolve;
   - client-side caching of a blinker's two states (period-2 chunks are still re-sent every generation to viewers, about 70–150 KB/s for a busy view).
4. **Cosmetic:** the package and folder are still named `battle-life`.

## Working with the user

- Speaks Dutch and English and writes quick, informal, sometimes typo-heavy messages. Read for intent, for example "title screen" meant the quote card, and "is in the map music" meant the MP3 is in the music folder.
- Likes being asked about real ambiguities, but don't over-ask: when they say "the mp3 is fine", stop investigating.
- Wants to see the server logs themselves, so they start the server.
