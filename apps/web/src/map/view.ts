// Camera for the map. World space is the unit square: x is position in "idea
// space", y is time (0 = worldY0, 1 = worldY1). Newer is up on screen by default.

export const TILE_PX = 594; // on-screen size at which a tile level (512 papers a tile) is "in focus": the density of dots

export class View {
  w = 1; // viewport in CSS px
  h = 1;
  cx = 0.5; // world centre
  cy = 0.5;
  kx = 1000; // px per world unit, horizontally
  ratio = 1; // ky / kx
  dir: 1 | -1 = -1; // -1: newer papers toward the top of the screen
  /**
   * 1, except while time is being flipped. `dir` changes at once, and what is
   * drawn turns over about the middle of the view as this goes from -1 (still
   * the old way up) to 1. Only sy() knows about it: the camera and the pointer
   * work with the view as it will be.
   */
  turn = 1;
  y0 = 1900;
  y1 = 2028;
  t0 = 2040;
  maxLevel = 12;
  /** dots are sized against the most cited paper of the years in view: see gainFor() and map.ts */
  gain = 1;
  /** left / right / top / bottom insets (px) covered by UI chrome */
  inset = { l: 64, r: 0, t: 0, b: 0 };
  /** px at the right and the bottom that a floating panel stands over; the map is not fitted around it, only allowed to slide out from under it */
  cover = { r: 0, b: 0 };

  get ky() {
    return this.kx * this.ratio;
  }
  sx(wx: number) {
    return this.w / 2 + (wx - this.cx) * this.kx;
  }
  sy(wy: number) {
    return this.h / 2 + (wy - this.cy) * this.ky * this.dir * this.turn;
  }
  wx(sx: number) {
    return this.cx + (sx - this.w / 2) / this.kx;
  }
  wy(sy: number) {
    return this.cy + ((sy - this.h / 2) / this.ky) * this.dir;
  }
  // The time axis is log(t0 - year): recent decades get more room (see
  // pipeline/layout.py). These two convert between world y and calendar year.
  year(wy: number) {
    return this.t0 - (this.t0 - this.y0) * Math.pow((this.t0 - this.y1) / (this.t0 - this.y0), wy);
  }
  yearToWorld(year: number) {
    const y = Math.min(this.y1, Math.max(this.y0, year));
    return Math.log((this.t0 - this.y0) / (this.t0 - y)) / Math.log((this.t0 - this.y0) / (this.t0 - this.y1));
  }

  /** Continuous level of detail: tile level L is fully shown once lod >= L. */
  lod(bias = 0) {
    return 0.5 * Math.log2((this.kx * this.ky) / (TILE_PX * TILE_PX)) + bias;
  }
  /** Zoom relative to "the whole width fits the window". */
  zoom() {
    return this.kx / Math.max(1, this.w);
  }

  /** Dots grow gently with zoom, and are smaller on narrow screens. */
  zoomBoost() {
    const screen = Math.min(1, Math.max(0.55, Math.sqrt(this.w / 1300)));
    return Math.min(6, Math.pow(Math.max(this.zoom(), 0.5), 0.3)) * screen * DOT;
  }
  /** Size multiplier for dots: the zoom, times the gain that sizes them to the years in view. */
  boost() {
    return this.zoomBoost() * this.gain;
  }

  /**
   * The gain that draws a paper with `top` citations, the most cited of the
   * years in view, as the largest dot: TOP_R px before the zoom boost, and
   * never pushed past the radius cap by the gain alone.
   */
  gainFor(top: number) {
    const term = 0.21 + 0.11 * Math.pow(top + 1, 0.42);
    const cap = (MAX_R - 0.6) / (term * this.zoomBoost());
    return Math.min(8, (TOP_R - 0.6) / term, Math.max(1, cap));
  }

  // Fit the entire plot, even at the widest zoom. The year gutter is
  // reserved, while a floating panel never changes the zoom limit.
  minK() {
    const aw = this.w - this.inset.l - this.inset.r;
    const ah = this.h - this.inset.t - this.inset.b;
    return Math.max(aw, ah / this.ratio, 1);
  }
  maxK() {
    return Math.max(this.minK(), this.w * Math.pow(2, this.maxLevel + 0.6));
  }

  constrain() {
    this.kx = Math.min(this.maxK(), Math.max(this.minK(), this.kx));
    // Bound the centre directly in world coordinates. Only the area under
    // an open panel can move beyond a bank, to uncover a selected paper.
    // Use the settled time direction even while the flip is being drawn.
    const left = (this.w / 2 - this.inset.l) / this.kx;
    const right = (this.w / 2 - this.inset.r - this.cover.r) / this.kx;
    const top = (this.h / 2 - this.inset.t) / this.ky;
    const bottom = (this.h / 2 - this.inset.b - this.cover.b) / this.ky;
    this.cx = Math.max(left, Math.min(1 - right, this.cx));
    this.cy = this.dir === 1
      ? Math.max(top, Math.min(1 - bottom, this.cy))
      : Math.max(bottom, Math.min(1 - top, this.cy));
  }

  zoomAt(sx: number, sy: number, factor: number) {
    const wx = this.wx(sx);
    const wy = this.wy(sy);
    const k = Math.min(this.maxK(), Math.max(this.minK(), this.kx * factor));
    if (k === this.kx) return;
    this.kx = k;
    this.cx = wx - (sx - this.w / 2) / this.kx;
    this.cy = wy - ((sy - this.h / 2) / this.ky) * this.dir;
    this.constrain();
  }

  /** Stretch or squeeze time only, keeping the year under the pointer fixed. */
  stretchAt(sy: number, factor: number) {
    const wy = this.wy(sy);
    const minRatio = (this.h - this.inset.t - this.inset.b) / this.kx;
    this.ratio = Math.max(minRatio, Math.min(40, Math.max(0.05, this.ratio * factor)));
    this.cy = wy - ((sy - this.h / 2) / this.ky) * this.dir;
    this.constrain();
  }

  pan(dx: number, dy: number) {
    this.cx -= dx / this.kx;
    this.cy -= (dy / this.ky) * this.dir;
    this.constrain();
  }

  /** Fit a drag in screen coordinates to the unobscured plot, in either direction. */
  regionTarget(x0: number, y0: number, x1: number, y1: number) {
    const dx = Math.abs(x1 - x0), dy = Math.abs(y1 - y0);
    if (dx < 8 || dy < 8) return null;
    const { l, r, t, b } = this.inset;
    const w = this.w - l - r - this.cover.r;
    const h = this.h - t - b - this.cover.b;
    const v = Object.assign(new View(), this);
    // Fit each axis separately. At a scale limit, keep the whole selection
    // visible and show a little more on the axis that ran out of zoom.
    const ky = this.ky * h / dy;
    v.kx = Math.min(this.kx * w / dx, this.maxK(), ky / .05);
    v.ratio = Math.min(40, Math.max(.05, ky / v.kx));
    v.cx = this.wx((x0 + x1) / 2) - (l + w / 2 - this.w / 2) / v.kx;
    v.cy = this.wy((y0 + y1) / 2) - (t + h / 2 - this.h / 2) / v.ky * this.dir;
    v.constrain();
    return v.snapshot();
  }

  /** Fit a world rectangle inside the un-inset part of the viewport. */
  fit(x0: number, x1: number, wy0: number, wy1: number, lockRatio = false) {
    const aw = Math.max(50, this.w - this.inset.l - this.inset.r);
    const ah = Math.max(50, this.h - this.inset.t - this.inset.b);
    if (lockRatio) {
      this.kx = Math.min(aw / (x1 - x0), ah / ((wy1 - wy0) * this.ratio));
    } else {
      this.kx = aw / (x1 - x0);
      this.ratio = ah / (wy1 - wy0) / this.kx;
    }
    this.cx = (x0 + x1) / 2 - (this.inset.l - this.inset.r) / 2 / this.kx;
    this.cy = (wy0 + wy1) / 2 - ((this.inset.t - this.inset.b) / 2 / this.ky) * this.dir;
    this.constrain();
  }

  /** World rectangle currently on screen. */
  bounds() {
    const xa = this.wx(0);
    const xb = this.wx(this.w);
    const ya = this.wy(0);
    const yb = this.wy(this.h);
    return { x0: Math.min(xa, xb), x1: Math.max(xa, xb), y0: Math.min(ya, yb), y1: Math.max(ya, yb) };
  }

  snapshot() {
    return { cx: this.cx, cy: this.cy, kx: this.kx, ratio: this.ratio };
  }
}

/** The largest a dot is ever drawn, and the size of the most cited paper in view before the zoom boost (CSS px). */
const MAX_R = 46;
const TOP_R = 25;
/** Overall dot size. Fewer, larger dots read better than many specks: see TILE_PX. */
const DOT = 1.25;
/** How far the dot, its glint and the edge of its links rise per pixel of bounce. */
export const BOUNCE_LIFT = 0.53;

const rawRadius = (cites: number, boost: number) => 0.6 + (0.21 + 0.11 * Math.pow(cites + 1, 0.42)) * boost;

/**
 * Dot radius in CSS px: area grows almost in proportion to citations. `boost`
 * is View.boost(): everything grows a little as you zoom in. Must match the
 * shaders in renderer.ts.
 */
export function radius(cites: number, boost: number) {
  return Math.min(MAX_R, rawRadius(cites, boost));
}

/** 0..1: how visible a paper is at this zoom (dots too small to read fade out). Mirrors the shader. */
export function visibility(cites: number, boost: number) {
  const t = Math.min(1, Math.max(0, (rawRadius(cites, boost) - 1.2) / 0.55));
  return t * t * (3 - 2 * t);
}

export const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
