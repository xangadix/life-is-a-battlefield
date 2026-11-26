import { W, H } from '/shared/life.js';

// ImageData is RGBA in memory → little-endian uint32 0xAABBGGRR
const PALETTE = new Uint32Array([0xff0a0a0a, 0xff3b3bff, 0xff5aff39, 0xffffffff]); // empty, P1, P2, killed

export async function inflate(buf) {
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Holds the latest battlefield, both as cell values and as a W×H canvas to draw from.
export class Board {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = W; this.canvas.height = H;
    this.ctx = this.canvas.getContext('2d');
    this.img = this.ctx.createImageData(W, H);
    this.px = new Uint32Array(this.img.data.buffer);
    this.cells = new Uint8Array(W * H);
    this.pending = null; this.busy = false;
    this.px.fill(PALETTE[0]); this.ctx.putImageData(this.img, 0, 0);
  }
  // decode frames one at a time; if several arrive meanwhile, only the newest is decoded
  async push(buf) {
    this.pending = buf;
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.pending) {
        const b = this.pending; this.pending = null;
        this.unpack(await inflate(b));
      }
    } finally { this.busy = false; }
  }
  unpack(raw) {
    const { cells, px } = this;
    for (let j = 0, i = 0; j < raw.length; j++, i += 4) {
      const b = raw[j];
      let v = b & 3;        cells[i] = v;     px[i] = PALETTE[v];
      v = (b >> 2) & 3;     cells[i + 1] = v; px[i + 1] = PALETTE[v];
      v = (b >> 4) & 3;     cells[i + 2] = v; px[i + 2] = PALETTE[v];
      v = (b >> 6) & 3;     cells[i + 3] = v; px[i + 3] = PALETTE[v];
    }
    this.ctx.putImageData(this.img, 0, 0);
  }
}

export const fmtTime = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode etc. */ } },
};
