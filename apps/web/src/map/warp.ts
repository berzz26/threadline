// Closing up the map around switched-off fields.
//
// In the field arrangement every year's width is shared out among the research
// areas (bands.json). When a colour group is switched off its streams should
// not leave a hole: they close up, and the streams still shown spread out over
// the whole width, year by year. That is a warp of x,
//
//   x' = W(x, y)
//
// piecewise linear in x for each year: the stretch of x a hidden group holds
// maps to a point, every other stretch is scaled by 1 / (the share of that
// year the shown groups hold). Between two years the edges are interpolated
// in world y, like the streams themselves are drawn.
//
// Everything that turns a field position into a place on screen goes through
// it: the dot and link shaders read it from a small float texture (data()),
// the canvases, picking and the camera use x() and its inverse here. Two
// warps and a mix give the slide from one set of fields to another.
import type { Bands } from "../api";

/** A run of neighbouring streams of one colour group: the unit that is shown or hidden. */
interface Run {
  slot: number;
  lo: number[];
  hi: number[];
}

export class Warp {
  /** edges per row: one more than the runs of streams */
  readonly ne: number;
  readonly rows: number;
  /** world y of each row (a year) */
  readonly rowY: Float64Array;
  /** where each edge is stored, and where it is drawn before and after the slide in progress: rows * ne each */
  private src: Float64Array;
  private from: Float64Array;
  private to: Float64Array;
  /** `from` and `to` blended at `mix`: what x() uses */
  private now: Float64Array;
  private slots: number[];
  /** 0 = at `from`, 1 = at `to` */
  mix = 1;
  /** counts up whenever from/to change, so the renderer knows to upload the texture again */
  version = 0;
  /** false while nothing is switched off and no slide is running: x() is then the identity */
  on = false;
  mask = 255;
  /** the shaders find a row from a world y by formula, which needs one row a year from the first year of the axis */
  private usable: boolean;
  /** what they need for that: t0, the first year, and the base of the (logarithmic) time axis */
  readonly time: [number, number, number];

  constructor(bands: Bands, time: { y0: number; y1: number; t0: number }, yearToWorld: (year: number) => number) {
    const areas = [...bands.areas].sort((a, b) => a.rank - b.rank);
    const runs: Run[] = [];
    for (const a of areas) {
      const last = runs[runs.length - 1];
      if (last && last.slot === a.slot) last.hi = a.hi;
      else runs.push({ slot: a.slot, lo: a.lo, hi: a.hi });
    }
    this.slots = runs.map((r) => r.slot);
    this.ne = runs.length + 1;
    this.rows = bands.years.length;
    this.rowY = Float64Array.from(bands.years, yearToWorld);
    this.usable = this.rows > 1 && bands.years[0] === time.y0 && bands.years.every((y, j) => y === time.y0 + j);
    this.time = [time.t0, time.y0, (time.t0 - time.y1) / (time.t0 - time.y0)];
    const n = this.rows * this.ne;
    this.src = new Float64Array(n);
    for (let j = 0; j < this.rows; j++) {
      for (let k = 0; k < runs.length; k++) this.src[j * this.ne + k] = runs[k].lo[j];
      this.src[j * this.ne + runs.length] = runs[runs.length - 1].hi[j];
    }
    this.from = this.src.slice();
    this.to = this.src.slice();
    this.now = this.src.slice();
  }

  /** Where the edges go when only the groups in `mask` are shown. */
  private placed(mask: number) {
    const out = new Float64Array(this.src.length);
    const ne = this.ne;
    for (let j = 0; j < this.rows; j++) {
      const o = j * ne;
      const a = this.src[o];
      const b = this.src[o + ne - 1];
      let shown = 0;
      for (let k = 0; k + 1 < ne; k++) if ((mask >> this.slots[k]) & 1) shown += this.src[o + k + 1] - this.src[o + k];
      // a year in which the shown groups hold nothing stays as it is
      const scale = shown > 1e-9 ? (b - a) / shown : 0;
      out[o] = a;
      for (let k = 0; k + 1 < ne; k++) {
        const w = this.src[o + k + 1] - this.src[o + k];
        out[o + k + 1] = scale ? out[o + k] + ((mask >> this.slots[k]) & 1 ? w * scale : 0) : this.src[o + k + 1];
      }
    }
    return out;
  }

  /** Start sliding to the layout for `mask` from wherever the layout is now. Returns false if nothing changes. */
  setMask(mask: number) {
    if (mask === this.mask || !this.usable) return false;
    this.mask = mask;
    this.from = this.now.slice();
    this.to = this.placed(mask);
    this.mix = 0;
    this.on = true;
    this.version++;
    return true;
  }

  /** Move along the slide (0..1). At the end, with nothing switched off, the warp turns itself off. */
  setMix(m: number) {
    this.mix = m;
    const { from, to, now } = this;
    for (let i = 0; i < now.length; i++) now[i] = from[i] + (to[i] - from[i]) * m;
    if (m >= 1) {
      let same = true;
      for (let i = 0; i < now.length && same; i++) same = Math.abs(now[i] - this.src[i]) < 1e-12;
      this.on = !same;
    }
  }

  /** The row at or below world y, and how far toward the next one y lies. */
  private at(wy: number): [number, number] {
    const y = this.rowY;
    let lo = 0;
    let hi = this.rows - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (y[mid] <= wy) lo = mid;
      else hi = mid - 1;
    }
    return [lo, Math.min(1, Math.max(0, (wy - y[lo]) / (y[lo + 1] - y[lo])))];
  }

  /** Where a field position is drawn. */
  x(wx: number, wy: number) {
    if (!this.on) return wx;
    return this.map(wx, wy, this.src, this.now);
  }
  /** The field position drawn at x' (the left end of the stretch, where a hidden group has closed up). */
  inv(wx: number, wy: number) {
    if (!this.on) return wx;
    return this.map(wx, wy, this.now, this.src);
  }

  private map(x: number, wy: number, a: Float64Array, b: Float64Array) {
    const [j, t] = this.at(wy);
    const ne = this.ne;
    const o0 = j * ne;
    const o1 = o0 + ne;
    const edge = (arr: Float64Array, k: number) => arr[o0 + k] + (arr[o1 + k] - arr[o0 + k]) * t;
    let lo = edge(a, 0);
    if (x <= lo) return edge(b, 0) + (x - lo);
    for (let k = 1; k < ne; k++) {
      const hi = edge(a, k);
      if (x <= hi) {
        const f = hi > lo ? (x - lo) / (hi - lo) : 0;
        const b0 = edge(b, k - 1);
        return b0 + (edge(b, k) - b0) * f;
      }
      lo = hi;
    }
    return edge(b, ne - 1) + (x - lo);
  }

  /**
   * The stretch of field positions that can be on screen when the drawn
   * positions xa..xb are, anywhere between world y ya and yb: what tiles to ask for.
   */
  source(xa: number, xb: number, ya: number, yb: number): [number, number] {
    if (!this.on) return [xa, xb];
    const [j0] = this.at(Math.min(ya, yb));
    const [j1] = this.at(Math.max(ya, yb));
    let lo = Infinity;
    let hi = -Infinity;
    const ne = this.ne;
    for (let j = j0; j <= Math.min(this.rows - 1, j1 + 1); j++) {
      const o = j * ne;
      // the first stretch that reaches past xa, and the last that starts before xb
      let a = this.src[o + ne - 1];
      let b = this.src[o];
      for (let k = 0; k + 1 < ne; k++) {
        const d0 = this.now[o + k];
        const d1 = this.now[o + k + 1];
        if (d1 - d0 < 1e-12 || d1 < xa || d0 > xb) continue;
        const s0 = this.src[o + k];
        const s1 = this.src[o + k + 1];
        const at = (d: number) => s0 + ((s1 - s0) * (d - d0)) / (d1 - d0);
        a = Math.min(a, at(Math.max(xa, d0)));
        b = Math.max(b, at(Math.min(xb, d1)));
      }
      if (a <= b) {
        lo = Math.min(lo, a);
        hi = Math.max(hi, b);
      }
    }
    // beyond the ends of the map nothing is warped
    if (xa < 0) lo = Math.min(lo, xa);
    if (xb > 1) hi = Math.max(hi, xb);
    return lo <= hi ? [lo, hi] : [xa, xb];
  }

  /**
   * How much wider than stored the shown streams are drawn, on average over
   * the years between world y ya and yb: with half the map switched off the
   * rest is twice as wide, and has room for twice the papers.
   */
  spread(ya: number, yb: number) {
    if (!this.on) return 1;
    const [j0] = this.at(Math.min(ya, yb));
    const [j1] = this.at(Math.max(ya, yb));
    const ne = this.ne;
    let sum = 0;
    let n = 0;
    for (let j = j0; j <= Math.min(this.rows - 1, j1 + 1); j++) {
      const o = j * ne;
      let stored = 0;
      let drawn = 0;
      for (let k = 0; k + 1 < ne; k++) {
        const d = this.now[o + k + 1] - this.now[o + k];
        // A closing channel contributes only the width it still occupies.
        // Counting its entire stored width until it reaches zero would
        // change dot and link opacity in one step at the end of the slide.
        drawn += d;
        stored += Math.min(d, this.src[o + k + 1] - this.src[o + k]);
      }
      if (stored > 1e-9) {
        sum += Math.log(drawn / stored);
        n++;
      }
    }
    return n ? Math.exp(sum / n) : 1;
  }

  /** The stream edges of bands.json as they are drawn now: for the canvas layers. */
  bandsNow(bands: Bands): Bands {
    if (!this.on) return bands;
    const ne = this.ne;
    const row = (edges: number[]) =>
      edges.map((x, j) => {
        // exactly on a year: only that row's edges matter
        const o = j * ne;
        let lo = this.src[o];
        if (x <= lo) return this.now[o] + (x - lo);
        for (let k = 1; k < ne; k++) {
          const hi = this.src[o + k];
          if (x <= hi) {
            const f = hi > lo ? (x - lo) / (hi - lo) : 0;
            return this.now[o + k - 1] + (this.now[o + k] - this.now[o + k - 1]) * f;
          }
          lo = hi;
        }
        return this.now[o + ne - 1] + (x - lo);
      });
    return {
      ...bands,
      areas: bands.areas.map((a) => ({ ...a, lo: row(a.lo), hi: row(a.hi) })),
      topics: bands.topics.map((t) => ({ ...t, lo: row(t.lo), hi: row(t.hi) })),
    };
  }

  /** The texture the shaders read: rows x edges, each texel (stored x, drawn x before, drawn x after, the row's world y). */
  data() {
    const out = new Float32Array(this.rows * this.ne * 4);
    for (let j = 0; j < this.rows; j++) {
      for (let k = 0; k < this.ne; k++) {
        const i = j * this.ne + k;
        out[i * 4] = this.src[i];
        out[i * 4 + 1] = this.from[i];
        out[i * 4 + 2] = this.to[i];
        out[i * 4 + 3] = this.rowY[j];
      }
    }
    return out;
  }
}
