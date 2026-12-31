// Each strip carries the edges of one colour group. Interpolate those
// edges first, then measure across the strip in the fragment shader.
// Interpolating texture coordinates at the vertices would shear the artwork
// along a diagonal wherever a stream grows or shrinks.
import type { Bands } from "../api";
import { program } from "./gl";
import type { View } from "./view";
import { rgb, type Theme } from "./theme";
import pigment from "./streams.glsl?raw";

export interface StreamFrame {
  now: number;
  bands: Bands;
  years: Float64Array; // world y at each year
  alpha: number;
  cut: number;
  dim: number;
  flow: boolean;
}

const STEPS = 4;
const STRIDE = 14; // world xy, edges, slot and density, seven banks and distance downstream
const MAX_RIPPLES = 3;
const RIPPLE_MS = 1180;

const STREAM_VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 a_world;
layout(location=1) in vec2 a_edges;
layout(location=2) in vec2 a_group;
layout(location=3) in vec4 a_banks0;
layout(location=4) in vec4 a_banks1;
uniform vec4 u_view;
out vec2 v_world;
out vec2 v_edges;
flat out int v_slot;
flat out float v_density;
out vec4 v_banks0, v_banks1;
void main() {
  gl_Position = vec4(a_world * u_view.xy + u_view.zw, 0., 1.);
  v_world = a_world;
  v_edges = a_edges;
  v_slot = int(a_group.x);
  v_density = a_group.y;
  v_banks0 = a_banks0;
  v_banks1 = a_banks1;
}`;

const STREAM_FS = `#version 300 es
precision highp float;
#define MAX_RIPPLES ${MAX_RIPPLES}
${pigment}`;

// A monotone cubic through the annual observations rounds corners without
// introducing new peaks. A flat or reversing boundary has zero tangent.
function smoothEdge(x: number[], out: Float32Array) {
  let m = 0;
  let p = 0;
  for (let i = 0; i < x.length - 1; i++) {
    const d = x[i + 1] - x[i];
    const next = i + 2 < x.length ? x[i + 2] - x[i + 1] : d;
    const n = d * next > 0 ? 2 * d * next / (d + next) : 0;
    for (let k = 0; k < STEPS; k++) {
      const t = k / STEPS;
      out[p++] = x[i] + t * (t * (3 - 2 * t) * d + (1 - t) * ((1 - t) * m - t * n));
    }
    m = n;
  }
  out[p] = x[x.length - 1];
}

// A repeating table of independent random pairs. Interpolating samples in
// hardware keeps the extra layers of pigment cheap on a Retina display.
function makeNoise(gl: WebGL2RenderingContext) {
  const bytes = new Uint8Array(256 * 256 * 2);
  let seed = 1979;
  for (let i = 0; i < bytes.length; i++) {
    seed = Math.imul(seed, 1664525) + 1013904223;
    bytes[i] = seed >>> 24;
  }
  const tex = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, 256, 256, 0, gl.RG, gl.UNSIGNED_BYTE, bytes);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return tex;
}

export class Streams {
  private canvas = document.createElement("canvas");
  private gl: WebGL2RenderingContext;
  private raf = 0;
  private time = 0;
  private last = 0;
  private speed = 0;
  private drops: { x: number; y: number; r: number; at: number; dx: number; dy: number }[] = [];
  private ripples = new Float32Array(MAX_RIPPLES * 4);
  private directions = new Float32Array(MAX_RIPPLES * 2);
  private buf: WebGLBuffer;
  private u: Record<string, WebGLUniformLocation | null> = {};
  private bands?: Bands;
  private rows = new Float32Array(0);
  private kx = 1;
  private ky = 1;
  private mesh = new Float32Array(0);
  private edges: Float32Array[] = [];

  constructor(host: HTMLElement, private mapFramePending: () => boolean) {
    const canvas = this.canvas;
    canvas.className = "map-layer";
    canvas.setAttribute("aria-hidden", "true");
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false });
    if (!gl) throw new Error("WebGL2 is not available in this browser.");
    this.gl = gl;
    const prog = program(gl, STREAM_VS, STREAM_FS);
    gl.useProgram(prog);
    host.prepend(canvas);
    for (const name of ["view", "slots", "noise", "cut", "alpha", "ground", "dark", "time", "detail", "scale", "ripple", "direction"])
      this.u[name] = gl.getUniformLocation(prog, "u_" + name);
    this.buf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    for (const [loc, size, start] of [[0, 2, 0], [1, 2, 2], [2, 2, 4], [3, 4, 6], [4, 4, 10]]) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, STRIDE * 4, start * 4);
    }
    makeNoise(gl);
    gl.uniform1i(this.u.noise, 0);
  }

  // Tide needs one strip per colour group, with the same seven internal
  // banks on both sides of every join.
  private upload({ bands, years }: StreamFrame) {
    const all = bands.areas;
    const areas = all.filter((a, i) => a.slot !== all[i + 1]?.slot);
    const n = (years.length - 1) * STEPS + 1;
    const count = (n + 1) * 2 * areas.length;
    const gl = this.gl;
    if (this.mesh.length !== count * STRIDE) this.mesh = new Float32Array(count * STRIDE);
    if (this.edges.length !== areas.length + 1 || this.rows.length !== n) {
      this.edges = Array.from({ length: areas.length + 1 }, () => new Float32Array(n));
      this.rows = new Float32Array(n);
    }
    const { edges, rows, mesh: data } = this;
    for (let j = 0; j < n; j++) {
      const t = j / STEPS;
      const k = Math.min(years.length - 2, Math.floor(t));
      rows[j] = years[k] + (years[k + 1] - years[k]) * (t - k);
    }
    smoothEdge(all[0].lo, edges[0]);
    for (let i = 0; i < areas.length; i++) {
      const hi = edges[i + 1];
      smoothEdge(areas[i].hi, hi);
      // Narrow or closing streams must never turn inside out.
      for (let j = 0; j < n; j++) hi[j] = Math.max(edges[i][j], hi[j]);
    }

    // Colour slots follow the groups from left to right. A missing slot
    // has zero width, just like one that closes up during filtering.
    const banks: Float32Array[] = [];
    for (let k = 0, i = 0; k < 7; k++) {
      if (areas[i]?.slot === k) i++;
      banks.push(edges[i]);
    }
    const travel = new Float32Array(n);
    let p = 0;
    for (let i = 0; i < areas.length; i++) {
      // Integrate along the centreline from the head of the current.
      // Keep it in world units so panning and zooming don't reset phase.
      const lo = edges[i], hi = edges[i + 1];
      let meanWidth = 0;
      for (let j = n - 2; j >= 0; j--) {
        const dx = (lo[j + 1] - lo[j] + hi[j + 1] - hi[j]) * .5;
        const dy = rows[j + 1] - rows[j];
        travel[j] = travel[j + 1] + Math.hypot(dx, dy);
        meanWidth += .5 * dy * (hi[j] - lo[j] + hi[j + 1] - lo[j + 1]);
      }
      const density = Math.max(.84, 5.2 * meanWidth);
      // Repeat the two outer vertices to join strips with zero-area triangles.
      p += STRIDE;
      const start = p;
      for (let j = 0; j < n; j++) {
        for (let side = 0; side < 2; side++) {
          data[p++] = edges[i + side][j];
          data[p++] = rows[j];
          data[p++] = lo[j];
          data[p++] = hi[j];
          data[p++] = areas[i].slot;
          data[p++] = density;
          for (let k = 0; k < 7; k++) data[p++] = banks[k][j];
          data[p++] = travel[j];
        }
      }
      data.copyWithin(start - STRIDE, start, start + STRIDE);
      data.copyWithin(p, p - STRIDE, p);
      p += STRIDE;
    }
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    this.bands = bands;
  }

  draw(s: StreamFrame, v: View, theme: Theme, dpr: number) {
    const { gl, u, canvas } = this;
    const w = Math.round(v.w * dpr), h = Math.round(v.h * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      gl.viewport(0, 0, w, h);
    }
    if (s.bands !== this.bands) this.upload(s);
    const ground = rgb(theme.surface);
    gl.clearColor(...ground, 1);
    gl.uniform3fv(u.slots, theme.slots.flatMap(rgb));
    gl.uniform3fv(u.ground, ground);
    gl.uniform1i(u.dark, theme.name === "dark" ? 1 : 0);
    const x = 2 * v.kx / v.w, y = -2 * v.ky * v.turn * v.dir / v.h;
    gl.uniform4f(u.view, x, y, -v.cx * x, -v.cy * y);
    this.kx = v.kx;
    this.ky = v.ky;
    gl.uniform2f(u.scale, v.kx, v.ky);
    gl.uniform1f(u.cut, s.cut);
    // At close range the art gives way to the papers and their links.
    const detail = Math.min(1, Math.max(0, Math.log2(v.zoom()) / 4));
    gl.uniform1f(u.detail, detail);
    const depth = s.alpha * (.12 + .88 * s.dim) * (1 - .8 * detail);
    gl.uniform1f(u.alpha, depth);
    this.speed = Math.min(1, 1050 / v.ky);
    if (s.flow && detail < 1) {
      if (!this.raf) {
        this.last = s.now;
        this.raf = requestAnimationFrame(this.tick);
      }
    } else this.stop();
    this.paint(s.now);
  }

  // Interpolate a cross section of the same curved mesh used for painting.
  private section(y: number) {
    const rows = this.rows;
    let i = 0, hi = rows.length - 2;
    while (i < hi) {
      const mid = (i + hi + 1) >> 1;
      if (rows[mid] <= y) i = mid;
      else hi = mid - 1;
    }
    const t = Math.max(0, Math.min(1, (y - rows[i]) / (rows[i + 1] - rows[i])));
    return this.edges.map((e) => e[i] + (e[i + 1] - e[i]) * t);
  }

  splash(x: number, y: number, r: number, at: number) {
    if (!this.raf) return;
    // A sweep across a cluster shouldn't flash every paper. Retarget a
    // wave that hasn't crested yet and let older ones run out behind it.
    const newest = this.drops.at(-1);
    if (newest && at - newest.at < 60) this.drops.pop();
    if (this.drops.length === MAX_RIPPLES) this.drops.shift();
    // Measure the tangent across a short stretch of this streamline. Carry
    // the whole disturbance together, even as it expands across a bank.
    const here = this.section(y);
    let i = 0;
    while (i < here.length - 2 && here[i + 1] <= x) i++;
    const u = (x - here[i]) / Math.max(1e-7, here[i + 1] - here[i]);
    const along = (row: number[]) => row[i] + u * (row[i + 1] - row[i]);
    const span = 12 / this.ky;
    const slope = (along(this.section(y - span)) - along(this.section(y + span))) * this.kx / 24;
    const length = Math.hypot(slope, 1);
    this.drops.push({ x, y, r, at, dx: slope / length, dy: -1 / length });
  }

  private paint(now: number) {
    const gl = this.gl;
    if (this.raf) {
      this.time += Math.min(Math.max(0, now - this.last), 100) * .001 * this.speed;
      this.last = now;
    }
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(this.u.time, this.time);
    while (this.drops.length && now - this.drops[0].at >= RIPPLE_MS) this.drops.shift();
    this.ripples.fill(1); // age = 1 disables an unused wave
    for (let i = 0; i < this.drops.length; i++) {
      const d = this.drops[this.drops.length - 1 - i];
      const age = Math.max(0, now - d.at) / RIPPLE_MS;
      const drift = 18 * age;
      this.ripples.set([d.x + d.dx * drift / this.kx, d.y + d.dy * drift / this.ky, d.r, age], i * 4);
      this.directions.set([d.dx, d.dy], i * 2);
    }
    gl.uniform4fv(this.u.ripple, this.ripples);
    if (this.drops.length) gl.uniform2fv(this.u.direction, this.directions);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, this.mesh.length / STRIDE);
  }

  // Run the quiet current at 30 fps, and let the short-lived ripples use
  // up to 60. A map frame will already paint the water at the same timestamp.
  private tick = (now: number) => {
    const interval = this.drops.length ? 16 : 32;
    if (now - this.last >= interval && !document.hidden && !this.mapFramePending()) this.paint(now);
    this.raf = requestAnimationFrame(this.tick);
  };

  stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.drops.length = 0;
  }

  release() {
    this.stop();
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
