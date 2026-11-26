// Worker thread: runs one world's simulation as fast as it can (max 10 generations/s) and reports every step.
import { parentPort, workerData } from 'node:worker_threads';
import { Sim, NOISE, DECAY } from './mmo-sim.js';

const TARGET_GPS = 10;
const sim = new Sim({ noise: NOISE, decay: DECAY }), counts = new Uint32Array(workerData.counts), kills = new Uint32Array(workerData.kills);
let stepMs = 0, gps = 0, last = 0, started = false;

function loop() {
  const t0 = performance.now();
  sim.step();
  const t1 = performance.now();
  stepMs = stepMs ? stepMs * 0.8 + (t1 - t0) * 0.2 : t1 - t0;
  if (last) gps = gps ? gps * 0.8 + 200 / (t0 - last) : 1000 / (t0 - last);
  last = t0;
  parentPort.postMessage({ type: 'step', ...sim.flush(true, counts, kills), stepMs, gps });
  // leave a little gap so edits from players get in between steps
  setTimeout(loop, Math.max(5, 1000 / TARGET_GPS - (performance.now() - t0)));
}

parentPort.on('message', m => {
  if (m.type === 'init') { sim.adopt(m); if (!started) { started = true; loop(); } }
  else if (m.type === 'edit') { sim.edit(m.ops); parentPort.postMessage({ type: 'edit', ...sim.flush(false, counts, kills) }); }
  else if (m.type === 'resetKills') sim.resetKills(m.id);
});
