// Massive Multiplayer Life: constants + colour helpers, shared by server and browser (served at /shared/mmo.js).

export const CHUNK = 64;                         // world is stored in 64×64 chunks; only chunks with life exist
export const WORLD_CHUNKS = 64;
export const WORLD = CHUNK * WORLD_CHUNKS;       // 4096 × 4096 cells. The world wraps around (a torus), like the duel board
export const BLOCK = 8, SUM = CHUNK / BLOCK;     // overview map: 1 pixel per 8×8 cells, 8×8 summary per chunk
export const OVERVIEW = WORLD / BLOCK;           // overview map size (512 × 512)
export const KILLED = 0xffff;                    // marker for the white "killed" flash in chunk data
export const INK_MAX = 300, INK_REGEN = 9;       // ink, regenerates per second while online
export const ZOOM_MIN = 12;                      // view width in cells
export const DETAIL_MAX_CHUNKS = 260;            // zoomed out further than this many chunks → overview map only
export const MIN_COLOR_DIST = 0.08;              // free-for-all: OKLab distance between player colours

export const MODES = {
  teams: { title: 'TEAM WAR', blurb: 'Pick one of 8 teams and fight for your colour.' },
  solo:  { title: 'FREE FOR ALL', blurb: 'Your own colour against everybody else.' },
};

export const TEAMS = [null,
  { name: 'Red',    color: '#ff3b3b' },
  { name: 'Green',  color: '#39ff5a' },
  { name: 'Blue',   color: '#3b82ff' },
  { name: 'Yellow', color: '#ffd83b' },
  { name: 'Purple', color: '#b54bff' },
  { name: 'Cyan',   color: '#2ee6e6' },
  { name: 'Pink',   color: '#ff5cc8' },
  { name: 'Orange', color: '#ff8a1f' },
];

export const chunkKey = (cx, cy) => cy * WORLD_CHUNKS + cx;
// the world wraps around: any integer coordinate maps onto it (both sizes are powers of 2, so & works for negatives too)
export const wrap = n => n & (WORLD - 1);
export const wrapChunk = n => n & (WORLD_CHUNKS - 1);

// ---- colours ----
export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const lin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export function oklab(hex) {
  const [r, g, b] = hexToRgb(hex).map(lin);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
          1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
          0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// why a colour can't be used in free-for-all, or null if it's fine
export function colorProblem(hex, taken = []) {
  if (typeof hex !== 'string' || !/^#[0-9a-f]{6}$/i.test(hex)) return 'Pick a colour.';
  const c = oklab(hex);
  if (c[0] < 0.55) return 'Too dark to see on the black board.';
  if (Math.hypot(c[1], c[2]) < 0.06) return 'Too grey, pick a more vivid colour.';
  for (const t of taken) if (dist(c, oklab(t)) < MIN_COLOR_DIST) return 'Too close to a colour someone already has.';
  return null;
}
