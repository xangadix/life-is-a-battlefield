// Donut view: the Massive Multiplayer world drawn on a torus you can spin around.
// The world wraps left↔right and top↕bottom, and a square that wraps both ways IS the surface of a donut,
// so every glider stream runs around it without a seam. World x goes around the ring, world y around the tube.
// Plain WebGL (no libraries). The texture is the overview map (1 pixel per 8×8 cells) the page already gets.

const R = 1, r = 0.48;          // ring radius, tube radius
const NU = 256, NV = 96;        // mesh segments around the ring / around the tube
const BG = '#161616', SEAM = '#a33';

const VS = `
attribute vec3 pos; attribute vec3 nrm; attribute vec2 uv;
uniform mat4 mvp; uniform mat4 model;
varying vec2 vUv; varying vec3 vN;
void main() { vUv = uv; vN = (model * vec4(nrm, 0.0)).xyz; gl_Position = mvp * vec4(pos, 1.0); }`;
const FS = `
precision mediump float;
uniform sampler2D tex; varying vec2 vUv; varying vec3 vN;
void main() {
  vec3 n = normalize(vN), c = texture2D(tex, vUv).rgb;
  float d = max(dot(n, normalize(vec3(0.4, 0.7, 0.6))), 0.0);
  float rim = pow(1.0 - abs(n.z), 3.0) * 0.12;              // a faint edge glow so the shape reads on black
  gl_FragColor = vec4(c * (0.45 + 0.8 * d) + rim, 1.0);
}`;

// ---- tiny matrix helpers (column-major, like WebGL wants) ----
const mul = (a, b) => { const o = new Float32Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; o[i * 4 + j] = s; } return o; };
const perspective = (fov, aspect, near, far) => { const f = 1 / Math.tan(fov / 2), nf = 1 / (near - far); return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]); };
const translate = z => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, z, 1]);
const rotZ = a => { const c = Math.cos(a), s = Math.sin(a); return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]); };
// quaternions [x, y, z, w]
const qAxis = (x, y, z, a) => { const s = Math.sin(a / 2); return [x * s, y * s, z * s, Math.cos(a / 2)]; };
const qMul = (a, b) => [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0], a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
const qNorm = q => { const l = Math.hypot(...q); return q.map(v => v / l); };
const qMat = ([x, y, z, w]) => new Float32Array([1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0, 2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0, 2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0, 0, 0, 0, 1]);

function torus() {
  const pos = [], nrm = [], uv = [], idx = [];
  for (let i = 0; i <= NU; i++) {
    // the middle of the world (u = 0.5) faces the camera at the start; the seam (u = 0) is round the back
    const u = i / NU, t = (u - 0.5) * 2 * Math.PI - Math.PI / 2, ct = Math.cos(t), st = Math.sin(t);
    for (let j = 0; j <= NV; j++) {
      // the middle of the world (v = 0.5) is on the outside of the ring, the seam (v = 0) on the inside;
      // φ runs backwards so world y (down) goes down on the outside: the world isn't mirrored
      const v = j / NV, p = -(v - 0.5) * 2 * Math.PI, cp = Math.cos(p), sp = Math.sin(p);
      pos.push((R + r * cp) * ct, (R + r * cp) * st, r * sp);
      nrm.push(cp * ct, cp * st, sp);
      uv.push(u, v);
    }
  }
  for (let i = 0; i < NU; i++) for (let j = 0; j < NV; j++) {
    const a = i * (NV + 1) + j, b = a + NV + 1;
    idx.push(a, b, a + 1, b, b + 1, a + 1);
  }
  return { pos: new Float32Array(pos), nrm: new Float32Array(nrm), uv: new Float32Array(uv), idx: new Uint16Array(idx) };
}

export function createDonut(canvas) {
  const gl = canvas.getContext('webgl', { antialias: true });
  if (!gl) return null;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
  gl.useProgram(prog);
  const mesh = torus();
  for (const [name, data, n] of [['pos', mesh.pos, 3], ['nrm', mesh.nrm, 3], ['uv', mesh.uv, 2]]) {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, name); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, n, gl.FLOAT, false, 0, 0);
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.idx, gl.STATIC_DRAW);
  const uMvp = gl.getUniformLocation(prog, 'mvp'), uModel = gl.getUniformLocation(prog, 'model');
  gl.enable(gl.DEPTH_TEST);

  // texture: dark grey surface, the overview's coloured pixels on top, the red seam along the world's edges
  const tc = document.createElement('canvas'), tctx = tc.getContext('2d');
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  function update(ov) {
    if (tc.width !== ov.width) { tc.width = ov.width; tc.height = ov.height; }
    tctx.globalCompositeOperation = 'source-over'; tctx.fillStyle = BG; tctx.fillRect(0, 0, tc.width, tc.height);
    tctx.globalCompositeOperation = 'lighten'; tctx.drawImage(ov, 0, 0); // black (empty) stays grey, cells win
    tctx.globalCompositeOperation = 'source-over'; tctx.fillStyle = SEAM; tctx.fillRect(0, 0, tc.width, 1); tctx.fillRect(0, 0, 1, tc.height);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tc);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  // camera: drag to turn it any way you like, wheel / pinch to zoom; left alone it slowly spins around its own axis
  let q = qAxis(1, 0, 0, -1.0), spin = 0, dist = 3.6, idleSince = 0, raf = 0, last = 0;
  const pointers = new Map(); let pinch = null;
  canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, dist }; } });
  canvas.addEventListener('pointermove', e => {
    const p = pointers.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 2 && pinch) { const [a, b] = [...pointers.values()]; dist = clampDist(pinch.dist * pinch.d / (Math.hypot(a.x - b.x, a.y - b.y) || 1)); }
    else if (pointers.size === 1) { const k = 3 / Math.max(300, canvas.clientHeight); q = qNorm(qMul(qMul(qAxis(0, 1, 0, dx * k), qAxis(1, 0, 0, dy * k)), q)); }
    idleSince = performance.now();
  });
  const up = e => { pointers.delete(e.pointerId); if (pointers.size < 2) pinch = null; };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('wheel', e => { e.preventDefault(); dist = clampDist(dist * Math.exp(e.deltaY * 0.001)); idleSince = performance.now(); }, { passive: false });
  const clampDist = d => Math.max(1.9, Math.min(9, d));

  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (t - (last || t)) / 1000); last = t;
    if (t - idleSince > 3000) spin += dt * 0.12;
    const dpr = devicePixelRatio || 1, w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const model = mul(qMat(q), rotZ(spin));
    gl.uniformMatrix4fv(uModel, false, model);
    gl.uniformMatrix4fv(uMvp, false, mul(perspective(0.7, w / h, 0.1, 50), mul(translate(-dist), model)));
    gl.drawElements(gl.TRIANGLES, mesh.idx.length, gl.UNSIGNED_SHORT, 0);
  }
  return {
    update,
    start() { if (!raf) { last = 0; raf = requestAnimationFrame(frame); } },
    stop() { cancelAnimationFrame(raf); raf = 0; pointers.clear(); pinch = null; },
  };
}
