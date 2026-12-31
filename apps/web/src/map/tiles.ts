// Map tiles: fetch, decode and cache. See pipeline/bake.py for the byte layout.
import { jitter } from "./lens";
//
// The pyramid is additive: every paper is in exactly one tile, and a tile holds
// the most cited papers of its square that no coarser tile already holds. So a
// view is drawn from *all* levels up to the current one, coarse to fine.

export interface Tile {
  key: string;
  level: number;
  tx: number;
  ty: number;
  state: "loading" | "ready" | "error";
  n: number;
  /** world position, 32-bit fixed point (divide by 2^32). Index 0 is the most cited paper. */
  x: Uint32Array;
  y: Uint32Array;
  pid: Uint32Array;
  cites: Uint32Array;
  /** (cites + 1)^0.42, the part of a dot's radius that depends on the paper (see view.ts radius()) */
  pw: Float32Array;
  area: Uint8Array;
  half: Uint8Array;
  recent: Uint8Array;
  /** publication year - 1900 */
  yr: Uint8Array;
  titles: string[];
  bylines: string[];
  /** which of the four child tiles exist (bit 0..3) */
  kids: number;
  /** the leftmost paper's world x: in a masked lens the tile is complete to the right of this */
  minX: number;
  ne: number;
  /**
   * For a tile of another arrangement: where each of its papers sits in the
   * field arrangement (world x), fetched when the papers have to travel to or
   * from the field map. The renderer keeps a copy (`givenSent`).
   */
  given?: Float32Array;
  givenSent?: boolean;
  /** GPU-ready interleaved buffers, consumed (and released) by the renderer */
  pointData: ArrayBuffer | null;
  edgeData: Float32Array | null;
  gpu: unknown;
  loadedAt: number;
  usedAt: number;
  abort?: AbortController;
}

const MAGIC = 0x324c5450;
export const POINT_STRIDE = 20;
export const EDGE_STRIDE = 32;

export const tileKey = (level: number, tx: number, ty: number) => `${level}/${tx}_${ty}`;

function decode(buf: ArrayBuffer, t: Tile, areaSlot: Uint8Array) {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error("bad tile");
  const n = dv.getUint16(4, true);
  t.kids = dv.getUint8(6);
  const level = dv.getUint8(7);
  const ne = dv.getUint32(8, true);
  const jsonLen = dv.getUint32(12, true);
  let o = 16;
  const take = <T>(make: (b: ArrayBuffer, o: number, n: number) => T, count: number, bytes: number, pad = 1): T => {
    const a = make(buf, o, count);
    o += count * bytes;
    o += (pad - (o % pad)) % pad;
    return a;
  };
  const u16 = (b: ArrayBuffer, off: number, c: number) => new Uint16Array(b, off, c);
  const u32 = (b: ArrayBuffer, off: number, c: number) => new Uint32Array(b, off, c);
  const u8 = (b: ArrayBuffer, off: number, c: number) => new Uint8Array(b, off, c);
  t.n = n;
  t.x = take(u32, n, 4);
  t.y = take(u32, n, 4);
  t.pid = take(u32, n, 4);
  t.cites = take(u32, n, 4);
  t.pw = new Float32Array(n);
  for (let i = 0; i < n; i++) t.pw[i] = Math.pow(t.cites[i] + 1, 0.42);
  t.area = take(u8, n, 1);
  t.half = take(u8, n, 1);
  t.recent = take(u8, n, 1);
  t.yr = take(u8, n, 1);
  const ex = take(u32, ne, 4);
  const ey = take(u32, ne, 4);
  const esrc = take(u16, ne, 2, 4);
  const elvl = take(u8, ne, 1, 4);
  const js = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, o, jsonLen)));
  t.titles = js.t;
  t.bylines = js.a;
  t.ne = ne;

  // points, least cited first so the most cited are painted on top. The GPU
  // gets float32 offsets from the tile origin, computed here in doubles.
  const scale = Math.pow(2, level);
  const F = 1 / 4294967296;
  let minX = 4294967296;
  for (let i = 0; i < n; i++) if (t.x[i] < minX) minX = t.x[i];
  t.minX = minX * F;
  const pd = new ArrayBuffer(n * POINT_STRIDE);
  const pv = new DataView(pd);
  for (let i = 0; i < n; i++) {
    const j = n - 1 - i;
    const b = i * POINT_STRIDE;
    pv.setFloat32(b, t.x[j] * F * scale - t.tx, true);
    pv.setFloat32(b + 4, t.y[j] * F * scale - t.ty, true);
    pv.setFloat32(b + 8, t.cites[j], true);
    pv.setUint8(b + 12, areaSlot[t.area[j]] ?? 7);
    pv.setUint8(b + 13, t.half[j]);
    pv.setUint8(b + 14, t.recent[j]);
    pv.setUint8(b + 15, t.yr[j]);
    pv.setFloat32(b + 16, jitter(t.pid[j]), true); // lets the shader place the paper in any lens
  }
  t.pointData = pd;

  // ambient edges: paper -> one of its most cited references, in tile units
  const ed = new Float32Array(ne * (EDGE_STRIDE / 4));
  let rank = 0;
  for (let i = 0; i < ne; i++) {
    const s = esrc[i];
    const b = i * 8;
    // a paper's links arrive most-cited reference first
    rank = i > 0 && esrc[i - 1] === s ? rank + 1 : 0;
    ed[b + 7] = rank;
    ed[b] = t.x[s] * F * scale - t.tx;
    ed[b + 1] = t.y[s] * F * scale - t.ty;
    ed[b + 2] = ex[i] * F * scale - t.tx;
    ed[b + 3] = ey[i] * F * scale - t.ty;
    ed[b + 4] = elvl[i];
    ed[b + 5] = t.cites[s];
    ed[b + 6] = areaSlot[t.area[s]] ?? 7;
  }
  t.edgeData = ed;
}

export class TileStore {
  tiles = new Map<string, Tile>();
  index: Set<number>[] = [];
  private under: Map<number, number>[] = [];
  maxLevel = 0;
  private active = 0;
  private queue: Tile[] = [];
  private failedAt = new Map<string, number>();
  onLoad: () => void = () => {};
  onEvict: (t: Tile) => void = () => {};

  /** `base` is the URL prefix the tiles live under, e.g. "" or "/m/cs" */
  constructor(private areaSlot: Uint8Array, private base = "", private maxActive = 10, private maxTiles = 900) {}

  /**
   * The index lists every tile that exists and, since 'PTI2', how many papers
   * lie in each tile and in all the tiles beneath it (pipeline/tileindex.py).
   */
  async loadIndex() {
    const buf = await (await fetch(`${this.base}/tiles/index.bin`)).arrayBuffer();
    const dv = new DataView(buf);
    const counted = dv.getUint32(0, true) === 0x32495450;
    const levels = dv.getUint32(4, true);
    let o = 8;
    for (let l = 0; l < levels; l++) {
      const n = dv.getUint32(o, true);
      o += 4;
      const keys = new Uint32Array(buf.slice(o, o + n * 4));
      o += n * 4;
      this.index.push(new Set(keys));
      if (counted) {
        const under = new Uint32Array(buf.slice(o, o + n * 4));
        o += n * 4;
        const m = new Map<number, number>();
        for (let i = 0; i < n; i++) m.set(keys[i], under[i]);
        this.under.push(m);
      }
    }
    this.maxLevel = levels - 1;
  }

  /** Does the index say how many papers each tile stands for? */
  get counted() {
    return this.under.length > 0;
  }
  /** Papers in this tile and in every tile beneath it (0 if there is no such tile). */
  papersUnder(level: number, tx: number, ty: number) {
    return this.under[level]?.get(tx * Math.pow(2, level) + ty) ?? 0;
  }

  has(level: number, tx: number, ty: number) {
    return level < this.index.length && this.index[level].has(tx * Math.pow(2, level) + ty);
  }

  /**
   * Declare which tiles the current view wants, most important first.
   * Loads that are no longer wanted are dropped from the queue.
   */
  want(list: { level: number; tx: number; ty: number }[], now: number) {
    const wanted = new Set<string>();
    const fresh: Tile[] = [];
    for (const w of list) {
      const key = tileKey(w.level, w.tx, w.ty);
      wanted.add(key);
      let t = this.tiles.get(key);
      if (!t && now - (this.failedAt.get(key) ?? -1e9) < 3000) continue;
      if (!t) {
        t = {
          key, level: w.level, tx: w.tx, ty: w.ty, state: "loading", n: 0,
          x: EMPTY32, y: EMPTY32, pid: EMPTY32, cites: EMPTY32, pw: EMPTYF, area: EMPTY8, half: EMPTY8, recent: EMPTY8,
          yr: EMPTY8, titles: [], bylines: [], kids: 0, minX: 0, ne: 0, pointData: null, edgeData: null, gpu: null,
          loadedAt: 0, usedAt: now,
        };
        this.tiles.set(key, t);
        fresh.push(t);
      }
      t.usedAt = now;
    }
    // stale queued loads make way for what is on screen now
    this.queue = this.queue.filter((t) => {
      if (wanted.has(t.key)) return true;
      this.tiles.delete(t.key);
      return false;
    });
    this.queue.push(...fresh);
    this.pump();
    if (this.tiles.size > this.maxTiles) this.evict(wanted);
  }

  private pump() {
    while (this.active < this.maxActive && this.queue.length) {
      const t = this.queue.shift()!;
      this.active++;
      t.abort = new AbortController();
      fetch(`${this.base}/tiles/${t.level}/${t.tx}_${t.ty}.bin`, { signal: t.abort.signal })
        .then((r) => {
          if (!r.ok) throw new Error(String(r.status));
          return r.arrayBuffer();
        })
        .then((buf) => {
          decode(buf, t, this.areaSlot);
          t.state = "ready";
          t.loadedAt = performance.now();
        })
        .catch(() => {
          // forget it, so the next frame that wants this tile asks again (after a pause)
          t.state = "error";
          this.failedAt.set(t.key, performance.now());
          this.tiles.delete(t.key);
          setTimeout(() => this.onLoad(), 3100); // wake the map so it asks again

        })
        .finally(() => {
          this.active--;
          this.onLoad();
          this.pump();
        });
    }
  }

  private evict(wanted: Set<string>) {
    const old = [...this.tiles.values()]
      .filter((t) => !wanted.has(t.key) && t.state !== "loading")
      .sort((a, b) => a.usedAt - b.usedAt);
    for (const t of old.slice(0, this.tiles.size - Math.floor(this.maxTiles * 0.8))) {
      this.onEvict(t);
      this.tiles.delete(t.key);
    }
  }

  get pending() {
    return this.active + this.queue.length;
  }
}

const EMPTY32 = new Uint32Array(0);
const EMPTYF = new Float32Array(0);
const EMPTY8 = new Uint8Array(0);
