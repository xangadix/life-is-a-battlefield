// Shared between the Node server and the browser (served at /shared/life.js).
// World coordinates: x to the right, y DOWN (row 0 is the top). The battlefield wraps around at the edges.

export const W = 640, H = 360;                 // battlefield size in cells (16:9)
export const INK_MAX = 300, INK_REGEN = 0.6;   // ink per generation
export const BRUSH_MAX = 9;
export const ZOOM_MIN = 12, ZOOM_MAX = 200;    // controller view width in cells
export const MAX_PAINT_POINTS = 400;           // per paint message
export const COLORS = ['#0a0a0a', '#ff3b3b', '#39ff5a', '#ffffff']; // empty, P1, P2, killed flash

export const mod = (a, n) => ((a % n) + n) % n;

// ---- pattern library (RLE). Oriented so they travel / shoot to the right for player 1; mirrored for player 2 ----
export const LIBRARY = {
  rpentomino: { name: 'R-pentomino (bomb)',      rle: 'b2o$2o$bo!' },
  acorn:      { name: 'Acorn (big bomb)',        rle: 'bo5b$3bo3b$2o2b3o!' },
  rabbits:    { name: 'Rabbits (huge bomb)',     rle: 'o3b3o$3o2bob$bo!' },
  nonfiller:  { name: 'Space nonfiller (ring)',  rle: '19b3o$18bo2bo$12b3o6bo4b3o$12bo2bobo3bo4bo2bo$12bo2bobo3bo4bo2bo$10bo10bo2bobob3o$10b2o2b2o2bobo4bo5bo$8bo16b2o2b3o$8b3obob2o10bo6bo$6bo8bo9bobo3b3o$6b3o5bo10bo8bo$3bobo25bob3o$2b5obo26bo$b2o6bo21b5o$2o4b2o18bobo$bobo3bo2bo15bo2bo3bobo$8bobo18b2o4b2o$b5o21bo6b2o$bo26bob5o$b3obo25bobo$2bo8bo10bo5b3o$3b3o3bobo9bo8bo$3bo6bo10b2obob3o$5b3o2b2o16bo$5bo5bo4bobo2b2o2b2o$6b3obobo2bo10bo$7bo2bo4bo3bobo2bo$7bo2bo4bo3bobo2bo$8b3o4bo6b3o$15bo2bo$15b3o!' }, // Jason Summers, 1999
  glider:     { name: 'Glider',                  rle: 'bo$2bo$3o!' },
  lwss:       { name: 'Fish (LWSS)',             rle: 'bo2bo$o4b$o3bo$4o!', flip: true },
  copperhead: { name: 'Copperhead (slow ship)',  rle: 'b2o2b2o$3b2o$3b2o$obo2bobo$o6bo2$o6bo$b2o2b2o$2b4o2$3b2o$3b2o!', rot: 1 },
  loafer:     { name: 'Loafer (very slow)',      rle: 'b2o2bob2o$o2bo2b2o$bobo$2bo$8bo$6b3o$5bo$6bo$7b2o!', flip: true },
  weekender:  { name: 'Weekender',               rle: 'bo12bob$bo12bob$obo10bobo$bo12bob$bo12bob$2bo3b4o3bo2b$6b4o6b$2b4o4b4o2b2$4bo6bo4b$5b2o2b2o!', rot: 1 },
  dart:       { name: 'Dart',                    rle: '7bo7b$6bobo6b$5bo3bo5b$6b3o6b2$4b2o3b2o4b$2bo3bobo3bo2b$b2o3bobo3b2ob$o5bobo5bo$bob2obobob2obob!', rot: 1 },
  turtle:     { name: 'Turtle',                  rle: 'b3o7bo$b2o2bob2ob2o$3b3o4bob$bo2bobo3bob$o4bo4bob$o4bo4bob$bo2bobo3bob$3b3o4bob$b2o2bob2ob2o$b3o7bo!', flip: true },
  spider:     { name: 'Spider (big)',            rle: '9bo7bo9b$3b2obobob2o3b2obobob2o3b$3obob3o9b3obob3o$o3bobo5bobo5bobo3bo$4b2o6bobo6b2o4b$b2o9bobo9b2ob$b2ob2o15b2ob2ob$5bo15bo5b!', rot: 1 },
  crab:       { name: 'Crab (diagonal)',         rle: '8b2o$7b2o$9bo$11b2o$10bo2$9bo2bo$b2o5b2o$2o5bo$2bo4bobo$4b2o2bo$4b2o!', flip: true },
  goose:      { name: 'Canada goose (diagonal)', rle: '3o10b$o9b2ob$bo6b3obo$3b2o2b2o4b$4bo8b$8bo4b$4b2o3bo3b$3bobob2o4b$3bobo2bob2ob$2bo4b2o4b$2b2o9b$2b2o!', flip: true },
  fishgun:    { name: 'Fish gun (LWSS gun)', pts: [[59,2],[58,3],[53,4],[54,4],[57,4],[62,4],[54,5],[56,5],[59,5],[61,5],[62,5],[57,6],[58,6],[46,16],[47,16],[49,16],[53,16],[55,16],[56,16],[46,17],[56,17],[47,18],[48,18],[54,18],[55,18],[44,19],[45,19],[46,19],[49,19],[50,19],[51,19],[52,19],[53,19],[56,19],[57,19],[58,19],[44,20],[47,20],[55,20],[58,20],[45,21],[46,21],[56,21],[57,21],[34,0],[32,1],[33,1],[34,1],[35,1],[33,2],[35,2],[36,2],[31,3],[33,3],[35,3],[36,3],[37,3],[33,4],[35,4],[36,4],[32,5],[33,5],[34,5],[35,5],[34,6],[23,2],[24,2],[21,3],[24,3],[20,4],[20,5],[20,6],[21,7],[24,7],[23,8],[24,8],[46,3],[47,3],[47,4],[12,5],[13,5],[12,6],[11,21],[12,21],[11,22],[8,23],[9,23],[7,24],[8,24],[9,24],[8,25],[9,25],[11,26],[11,27],[12,27],[0,23],[0,24],[1,24],[22,23],[23,23],[24,24],[25,25],[25,26],[25,27],[24,28],[22,29],[23,29],[17,24],[18,24],[16,25],[18,25],[18,26],[51,24],[51,25],[52,25],[52,26],[53,26],[52,27],[53,27],[54,27],[52,28],[53,28],[51,29],[52,29],[51,30],[40,26],[46,26],[47,26],[40,27],[42,27],[46,27],[47,27],[41,28],[43,28],[46,28],[47,28],[41,29],[44,29],[41,30],[43,30],[40,31],[42,31],[40,32],[63,26],[62,27],[63,27]] },
  spacerake:  { name: 'Space rake (moving gun)', rle: '11b2o5b4o$9b2ob2o3bo3bo$9b4o8bo$10b2o5bo2bob2$8bo13b$7b2o8b2o3b$6bo9bo2bo2b$7b5o4bo2bo2b$8b4o3b2ob2o2b$11bo4b2o4b4$18b4o$o2bo13bo3bo$4bo16bo$o3bo12bo2bo$b4o!' },
  gosper:     { name: 'Gosper glider gun',       rle: '24bo11b$22bobo11b$12b2o6b2o12b2o$11bo3bo4b2o12b2o$2o8bo5bo3b2o14b$2o8bo3bob2o4bobo11b$10bo5bo7bo11b$11bo3bo20b$12b2o!' },
  simkin:     { name: 'Simkin glider gun',       rle: '2o5b2o$2o5b2o2$4b2o$4b2o5$22b2ob2o$21bo5bo$21bo6bo2b2o$21b3o3bo3b2o$26bo4$20b2o$20bo$21b3o$23bo!', flip: true },
};

const rotCW = ([x, y]) => [-y, x]; // 90° clockwise (y down)

function parseRLE(r) {
  const c = []; let x = 0, y = 0, n = '';
  for (const ch of r) {
    if (ch >= '0' && ch <= '9') { n += ch; continue; }
    const k = n ? +n : 1; n = '';
    if (ch === 'b') x += k;
    else if (ch === 'o') { for (let i = 0; i < k; i++) c.push([x + i, y]); x += k; }
    else if (ch === '$') { y += k; x = 0; }
    else if (ch === '!') break;
  }
  return c;
}
for (const p of Object.values(LIBRARY)) {
  let c = p.pts ? p.pts.map(([x, y]) => [x, y]) : parseRLE(p.rle);
  if (p.flip) c = c.map(([x, y]) => [-x, y]);
  for (let i = 0; i < (p.rot || 0); i++) c = c.map(rotCW);
  p.cells = c;
}

// cells of a pattern centred on (cx, cy); mirror = player 2 (travels left); rot = clockwise quarter turns
export function patternCells(id, rot, mirror, cx, cy) {
  const pat = Object.hasOwn(LIBRARY, id) ? LIBRARY[id] : null;
  if (!pat) return null;
  let c = pat.cells;
  if (mirror) c = c.map(([x, y]) => [-x, y]);
  for (let i = 0; i < (rot & 3); i++) c = c.map(rotCW);
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of c) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  const ox = Math.round((x0 + x1) / 2), oy = Math.round((y0 + y1) / 2);
  return c.map(([x, y]) => [cx + x - ox, cy + y - oy]);
}

// ---- simulation: Conway B3/S23 on a torus, two colours ----
// Birth takes the majority colour of the 3 parents.
// KILL RULE: a live cell with >= 2 enemy neighbours that outnumber its friends dies; the kill goes to the enemy.
// Writes next[] and killed[] (1 = killed this generation), adds to kills[1] / kills[2], returns [count1, count2].
export function stepLife(grid, next, killed, w, h, kills) {
  let c1 = 0, c2 = 0;
  for (let y = 0; y < h; y++) {
    const ym = ((y - 1 + h) % h) * w, y0 = y * w, yp = ((y + 1) % h) * w;
    for (let x = 0; x < w; x++) {
      const xm = (x - 1 + w) % w, xp = (x + 1) % w;
      let n1 = 0, n2 = 0, v;
      v = grid[ym + xm]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[ym + x ]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[ym + xp]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[y0 + xm]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[y0 + xp]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[yp + xm]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[yp + x ]; if (v === 1) n1++; else if (v === 2) n2++;
      v = grid[yp + xp]; if (v === 1) n1++; else if (v === 2) n2++;
      const n = n1 + n2, cur = grid[y0 + x];
      let out = 0;
      killed[y0 + x] = 0;
      if (cur) {
        const friends = cur === 1 ? n1 : n2, enemies = cur === 1 ? n2 : n1;
        if (enemies >= 2 && enemies > friends) { killed[y0 + x] = 1; kills[3 - cur]++; }
        else if (n === 2 || n === 3) out = cur;
      } else if (n === 3) out = n1 > n2 ? 1 : 2;
      next[y0 + x] = out;
      if (out === 1) c1++; else if (out === 2) c2++;
    }
  }
  return [c1, c2];
}
