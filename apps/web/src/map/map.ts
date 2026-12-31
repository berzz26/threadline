// The map itself: camera, input, tile selection and the frame loop. The UI
// talks to it through a handful of methods and callbacks and never touches
// WebGL directly.
import type { Bands, Lineage, Meta, PaperDetail, PeekSet } from "../api";
import { LENS_CODE, lensX, type LensCfg, type LensId } from "./lens";
import { loadMapFonts } from "./fonts";
import { drawOverlay, drawUnderlay, forgetTextWidths, prepare, type Box, type LabelPoint, type LabelState, type LensAxis } from "./overlay";
import { CUT_N, Renderer, type DrawTile, type Highlight } from "./renderer";
import type { ColorMode, Theme } from "./theme";
import { tileKey, TileStore, type Tile } from "./tiles";
import { ease, radius, View, visibility } from "./view";
import { Streams } from "./streams";
import { Warp } from "./warp";

export interface Hit {
  pid: number;
  title: string;
  byline: string;
  cites: number;
  area: number;
  year: number;
  half: number;
  recent: number;
  wx: number;
  wy: number;
  sx: number;
  sy: number;
}

export interface MapOptions {
  mask: number; // bit per colour slot
  mode: ColorMode;
  edges: boolean;
  labels: boolean;
  names: boolean; // the names of the fields, written on the map
  flow: boolean; // animate Tide's current
  density: number; // level-of-detail bias, -1..1
}

export interface MapEvents {
  hover(hit: Hit | null): void;
  select(pid: number | null, hit: Hit | null): void;
  /** `hidden`: papers in view that have no dot (null if the tiles do not say how many there are) */
  view(info: { top: Hit[]; yearLo: number; yearHi: number; shown: number; hidden: number | null; zoom: number }): void;
  /** the reader moved the map themselves (not a camera move the app made) */
  input(): void;
}

const HOME_FROM = 1936;
const NO_PEEK: PeekSet = { x: [], y: [], c: [], a: [], h: [], r: [], t: [] };
const DOTS = 2500; // about how many dots a 1600x1000 map shows: see refill()
const PEEK_SPEED = 0.6; // px per ms at which the links of a hovered or a chosen paper draw themselves out, each along its own length
/** The share of the window that dots enlarged by the size gain may cover before the least cited are thinned out: see thin(). */
const INK = 0.24;
const FLIP_MS = 800; // how long the papers take to change places when time is flipped
const WARP_MS = 700; // how long the streams take to close up or open out when a field is switched off or on
const SHIFT_MS = 1000; // how long papers take to slide from one arrangement to another

/** a tile held still while the arrangement changes, with the opacity it had */
interface Frozen {
  tile: Tile;
  alpha: number;
}

export class PapersMap {
  view = new View();
  theme: Theme;
  opts: MapOptions = { mask: 255, mode: "area", edges: true, labels: true, names: true, density: 0, flow: false };
  private store: TileStore;
  private renderer: Renderer;
  private water?: Streams;
  private under: HTMLCanvasElement;
  private glc: HTMLCanvasElement;
  private over: HTMLCanvasElement;
  private areaSlot: Uint8Array;
  private raf = 0;
  private drawList: DrawTile[] = [];
  private hover: Hit | null = null;
  private selected: { pid: number; wx: number; wy: number; cites: number; title: string; slot: number; year: number } | null = null;
  /** which arrangement is shown: by field (the main map) or one of the lenses */
  private lens: LensId = "field";
  private lensCfg: Partial<Record<LensId, LensCfg>>;
  private stores = new Map<LensId, TileStore>();
  /** closes the map up around switched-off fields (field arrangement only): see warp.ts */
  private warp: Warp;
  private warpAt = -1e9; // when its slide began
  private flipAt = -1e9; // when the time axis was last turned over, and how far over it was then
  private flipFrom = 1;
  private warpSent = -1; // the version of its table the renderer has
  private drawnBands: { key: string; bands: Bands } | null = null;
  /**
   * A change of arrangement under way. One set of tiles is held and its papers
   * slide sideways (time never moves); `owner` is the lens those tiles belong
   * to. Going to the field map that is the destination's tiles, because field
   * positions are stored rather than computed; otherwise it is the source's.
   */
  /**
   * A change of arrangement under way. Two sets of papers travel together for
   * the whole of it: `ghost`, what the arrangement being left was showing,
   * and `set`, what the one being arrived at will show (for the view the
   * camera is heading to). The first fades out and the second in as they go,
   * so a paper in both is simply seen to move, and when they arrive the set
   * is exactly what stays.
   */
  private shift: { from: LensId; to: LensId; t0: number; dur: number; set: Frozen[]; rows: Float32Array | null; ghost: Frozen[]; selFrom: number | null } | null = null;
  /** asked to go back to the field map; waiting for its tiles */
  /** an arrangement asked for, waiting for its tiles for the view we are heading to (and, where needed, for field positions) */
  private pendingLens: { to: LensId; target: ReturnType<View["snapshot"]>; t0: number; selFrom: number | null; asked?: boolean } | null = null;
  private loadFieldX: (pids: Uint32Array) => Promise<Float32Array> = async (p) => new Float32Array(p.length);
  /** masked lens: world x per screen row, left of which the row is incomplete and not drawn */
  private rows = new Float32Array(CUT_N);
  /** when the selection (0) and the hover preview (1) began to draw themselves */
  private waveAt: [number, number] = [-1e9, -1e9];
  private peekEnds = new Float32Array(0); // the far ends of the hover sketch's links, as world offsets from the paper
  private wavePid = -1;
  private rowsOn = false;
  private rowsCam = { cy: 0, ky: 0 };
  private streams = 1; // how strongly the field streams are drawn (none in the lenses)
  private axisTop = 84;
  private linked = new Map<number, { wx: number; wy: number; cites: number; slot: number; area: number; year: number; half: number; recent: number }>();
  private linkedTitles = new Map<number, string>();
  private labelState: LabelState = { shown: new Map() };
  private anim: { t0: number; dur: number; from: ReturnType<View["snapshot"]>; to: ReturnType<View["snapshot"]> } | null = null;
  private inertia: { vx: number; vy: number; t: number } | null = null;
  private dimNow = 1;
  private viewTimer = 0;
  private ro: ResizeObserver;
  private resolution?: MediaQueryList;
  private homed = false;
  private boostNow = 1;
  private gainSet = false; // the first frame takes its size gain at once; after that it eases
  private keepNow = 99; // tile levels below this are drawn in full: see thin()
  private seen = -1; // dots in view this frame (a tile fading in counts in part), or -1 if not counted
  private inkByLevel: number[] = [];
  private inkPlain = 0;
  private fill = 0; // extra level of detail where the view would otherwise be sparse: see refill()
  private mapTop = 0; // citations of the most cited paper on the map
  ink = { gained: 0, plain: 0 }; // share of the window under dots, with and without the size gain
  private markers: { pid: number; wx: number; wy: number; cites: number; title: string }[] = [];
  private peekTimer = 0;
  private hoverAt = 0; // when the pointer came to the hovered paper, for the pulse that answers it
  /** the opening sweep from the oldest papers to the newest */
  private reveal: { t0: number; dur: number } | null = null;
  private cutNow = 1e9; // world y of the sweep line this frame
  /** readers who ask the system for less motion get cuts instead of flights */
  private calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  private loadPeek: (pid: number) => Promise<{ refs: PeekSet; cited: PeekSet }> = async () => ({ refs: NO_PEEK, cited: NO_PEEK });
  private wheel: { x: number; y: number; left: number } | null = null; // zoom still to apply, in log units
  private obstacles: Box[] = [];
  private tip: Box | null = null;
  private cover: () => { r: number; b: number } = () => ({ r: 0, b: 0 });
  private settled = false;
  /** the pointer's screen y while it is over the map, and whether it is on the time axis */
  private cursor: { x: number; y: number; onAxis: boolean } | null = null;
  /** a time range being dragged out on the axis: where it started (world y) and where the pointer is (screen y) */
  private brush: { wy: number; sy: number; id: number } | null = null;
  /** A mouse or pen drag that started in empty space. Coordinates stay in CSS pixels. */
  private region: (Box & { id: number }) | null = null;

  constructor(private host: HTMLElement, private meta: Meta, private bands: Bands, private events: MapEvents, theme: Theme, private tileBase = "") {
    this.theme = theme;
    this.view.y0 = meta.y0;
    this.view.y1 = meta.y1;
    this.view.t0 = meta.t0 ?? 2040;
    this.view.maxLevel = meta.maxLevel;
    this.warp = new Warp(bands, { y0: this.view.y0, y1: this.view.y1, t0: this.view.t0 }, (y) => this.view.yearToWorld(y));
    const slotOfGroup = new Map(meta.groups.map((g) => [g.id, g.slot]));
    this.areaSlot = new Uint8Array(256).fill(7); // an area id is a byte in the tiles; a map can have well over a hundred areas
    for (const a of meta.areas) this.areaSlot[a.id] = slotOfGroup.get(a.group) ?? 7;

    const mk = () => {
      const c = document.createElement("canvas");
      c.className = "map-layer";
      host.appendChild(c);
      return c;
    };
    this.under = mk();
    this.glc = mk();
    this.over = mk();
    this.renderer = new Renderer(this.glc, this.theme);
    this.lensCfg = meta.lenses ?? {};
    this.store = this.storeFor("field");

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.watchResolution();
    this.resize();
    this.bind();
    this.loadFaces();
  }

  /** Stop for good: no more frames, timers or requests. What it last drew stays in its canvases. */
  destroy() {
    this.dead = true;
    this.water?.stop();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.viewTimer);
    clearTimeout(this.peekTimer);
    this.ro.disconnect();
    this.resolution?.removeEventListener("change", this.watchResolution);
  }
  private dead = false;
  /** Give the graphics context back, once the map is off the page (a browser only allows a handful at a time). */
  release() {
    this.water?.release();
    this.renderer.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }

  /**
   * Where a position of the current arrangement is drawn (world x). In the
   * field arrangement switched-off fields close up, so this is not the stored
   * x; elsewhere it is.
   */
  private fx(wx: number, wy: number) {
    return this.lens === "field" ? this.warp.x(wx, wy) : wx;
  }
  /** The same for a paper of a tile. */
  private tx(t: Tile, i: number) {
    const x = t.x[i] / 4294967296;
    return this.lens === "field" && this.warp.on ? this.warp.x(x, t.y[i] / 4294967296) : x;
  }

  private storeFor(id: LensId) {
    let s = this.stores.get(id);
    if (!s) {
      s = new TileStore(this.areaSlot, id === "field" ? this.tileBase : `${this.tileBase}/lens/${id}`);
      s.onLoad = () => this.invalidate();
      s.onEvict = (t) => this.renderer.release(t);
      s.loadIndex().then(() => this.invalidate());
      this.stores.set(id, s);
    }
    return s;
  }

  // ---- arrangements -----------------------------------------------------------
  get currentLens() {
    return this.lens;
  }
  hasLens(id: LensId) {
    return id === "field" || !!this.lensCfg[id];
  }

  /**
   * Level-of-detail bias. A masked lens opens on a window of its width, where
   * the tiles are small on screen for the papers they hold: it draws a level deeper.
   */
  private lodBias() {
    return this.opts.density + (this.lensCfg[this.lens]?.masked ? 0.6 : 0) + this.fill;
  }

  /**
   * Level of detail follows how large a tile is on screen. That gives every
   * view the same number of dots only if papers were spread evenly, and they
   * are not: a tile holds the most cited papers of its square, which are the
   * older ones, so a view of the last few years comes out nearly empty. `fill`
   * is extra level of detail, raised until about DOTS dots (in a 1600x1000
   * map) are in view and let go again as the view fills by itself. It waits
   * for tiles on their way, and gives way to the ink budget (thin()).
   */
  private refill() {
    const v = this.view;
    // not while the opening is still filling the map in, nor while papers or tiles are on their way
    if (this.seen < 0 || this.rowsOn || this.shift || this.reveal || this.store.pending) return false;
    // The count uses the destination mask. Let the changing channel widths
    // control density while the outgoing papers are still visible.
    if (this.lens === "field" && this.warp.mix < 1) return false;
    const want = (DOTS * v.w * v.h) / 1.6e6;
    // how many levels short the view is: a level is four times the papers
    const short = 0.5 * Math.log2(want / Math.max(this.seen, want / 256));
    const room = this.store.maxLevel + 1.5 - (v.lod(this.lodBias()) - this.fill);
    let to = this.fill;
    if (short > 0.12 && this.keepNow === 99) to = Math.min(4, Math.max(0, room), this.fill + Math.min(short, 1.5) * 0.07);
    else if (short < -0.12) to = Math.max(0, this.fill + Math.max(short, -1.5) * 0.07);
    if (Math.abs(to - this.fill) < 1e-4) return false;
    this.fill = to;
    return true;
  }

  /** The stretch of the width a lens opens on. */
  private homeX(id: LensId): [number, number] {
    const c = this.lensCfg[id];
    if (id === "field" || !c) return [0, 1];
    const span = c.home[1] - c.home[0];
    return [Math.max(0, c.home[0] - 0.012 * span), Math.min(1, c.home[1] + 0.012 * span)];
  }
  private homeK(id: LensId) {
    const [x0, x1] = this.homeX(id);
    return Math.max(50, this.view.w - this.view.inset.l - this.view.inset.r) / (x1 - x0);
  }

  /** The camera for arriving in a lens: the same years, and the same zoom relative to its opening view. */
  private lensCamera(id: LensId, anchor: { x: number } | null, selFrom: number | null) {
    const cur = this.view;
    const v = new View();
    Object.assign(v, cur);
    v.inset = { ...cur.inset };
    v.maxLevel = id === "field" ? this.meta.maxLevel : this.lensCfg[id]!.maxLevel;
    const ky = cur.ky;
    const z = cur.kx / this.homeK(this.lens);
    let [x0, x1] = this.homeX(id);
    const ax = anchor ? (id === "field" && this.selected ? this.warp.x(anchor.x, this.selected.wy) : anchor.x) : 0;
    if (anchor && selFrom !== null && z > 1.06) {
      // zoomed in on a chosen paper: it stays where it is on screen and the rest rearranges around it
      v.kx = z * this.homeK(id);
      v.cx = ax - (cur.sx(selFrom) - cur.w / 2) / v.kx;
    } else {
      if (anchor) x0 = Math.min(x0, ax - 0.06 * (x1 - x0)); // keep the chosen paper in the picture
      v.kx = Math.max(50, v.w - v.inset.l - v.inset.r) / (x1 - x0);
      v.cx = (x0 + x1) / 2 - (v.inset.l - v.inset.r) / 2 / v.kx;
    }
    v.ratio = Math.min(40, Math.max(0.05, ky / v.kx));
    v.constrain();
    return v.snapshot();
  }

  /**
   * Rearrange the map. Papers keep their dates and slide sideways into the new
   * arrangement. `anchor` is the selected paper's position in the new lens, if
   * there is one: the camera keeps it in view.
   */
  setLens(id: LensId, anchor: { x: number } | null = null, animate = true) {
    if (!this.hasLens(id) || id === (this.pendingLens?.to ?? this.lens)) return;
    this.cancelRegion();
    this.endReveal();
    this.inertia = null;
    this.wheel = null;
    this.pendingLens = null;
    if (id === this.lens) return this.invalidate(); // changed their mind before the field tiles arrived
    this.setHover(null);
    const selFrom = this.selected ? this.selX() : null;
    const target = this.lensCamera(id, anchor, selFrom);
    this.markers = [];
    if (!animate || this.calm.matches || this.view.w < 2) {
      this.shift = null;
      this.arrive(id);
      this.anim = null;
      Object.assign(this.view, target);
      this.view.constrain();
      this.streams = id === "field" ? 1 : 0;
    } else {
      // the papers that will be shown there travel too: fetch their tiles for the view we are heading to first
      this.storeFor(id);
      this.pendingLens = { to: id, target, t0: performance.now(), selFrom };
    }
    this.invalidate();
    this.scheduleViewEvent();
  }

  private arrive(id: LensId) {
    this.lens = id;
    this.fill = 0;
    this.store = this.storeFor(id);
    this.view.maxLevel = id === "field" ? this.meta.maxLevel : this.lensCfg[id]!.maxLevel;
    this.labelState.shown.clear();
  }

  private beginShift(to: LensId, set: Frozen[], ghost: Frozen[], target: ReturnType<View["snapshot"]>, selFrom: number | null) {
    const from = this.lens;
    this.shift = { from, to, t0: performance.now(), dur: SHIFT_MS, set, rows: this.rowsOn ? this.rows.slice() : null, ghost, selFrom };
    this.arrive(to);
    this.go(target, SHIFT_MS);
  }

  /** World x where a paper of the arriving set (the tiles of the arrangement being changed to) is right now. */
  private slideX(t: Tile, i: number, e: number) {
    const sh = this.shift!;
    const wy = t.y[i] / 4294967296;
    const own = t.x[i] / 4294967296;
    const there = sh.to === "field" ? this.warp.x(own, wy) : own;
    const here =
      sh.from === "field"
        ? t.given
          ? this.warp.x(t.given[i], wy)
          : there
        : lensX(sh.from, this.lensCfg[sh.from]!.max, this.meta.lastYear + 1, { pid: t.pid[i], cites: t.cites[i], half: t.half[i], recent: t.recent[i], year: 1900 + t.yr[i] });
    return here + (there - here) * e;
  }
  private shiftEase(now = performance.now()) {
    const sh = this.shift;
    return sh ? ease(Math.min(1, Math.max(0, (now - sh.t0) / sh.dur))) : 1;
  }
  /** The selected paper's world x (it slides with everything else while the arrangement changes). */
  private selX() {
    const sel = this.selected;
    if (!sel) return 0;
    const sh = this.shift;
    const own = this.fx(sel.wx, sel.wy);
    if (!sh || sh.selFrom === null) return own;
    return sh.selFrom + (own - sh.selFrom) * this.shiftEase();
  }

  /** Where the papers' horizontal axis is labelled: just under the top bar. */
  setAxisTop(y: number) {
    this.axisTop = y;
    this.invalidate();
  }

  /**
   * Masked lenses (citations, recent citations): left-to-right there is the
   * importance of a paper, and a tile holds the rightmost papers of its square.
   * So a row of the screen is complete only to the right of its coarsest
   * unfinished tile's leftmost paper, and is drawn only that far: the left edge
   * of the cloud is "everything at least this cited", and it moves left as you
   * zoom in. Returns that edge as a world x per screen row.
   */
  private rowCuts(list: DrawTile[]): boolean {
    if (!this.lensCfg[this.lens]?.masked) {
      this.rowsOn = false;
      return false;
    }
    const v = this.view;
    const want = ROWS_A.fill(0);
    const drawn = new Map<string, number>();
    for (const it of list) drawn.set(it.tile.key, it.alpha);
    const vb = v.bounds();
    for (const it of list) {
      const t = it.tile;
      if (!t.kids) continue;
      const n = Math.pow(2, t.level + 1);
      for (let i = 0; i < 4; i++) {
        if (!((t.kids >> i) & 1)) continue;
        // a child still to come (or part-way in) leaves its square complete only as far as this tile reaches
        const cx = 2 * t.tx + (i & 1);
        const cy = 2 * t.ty + (i >> 1);
        if ((cx + 1) / n < vb.x0 || cx / n > vb.x1 || (cy + 1) / n < vb.y0 || cy / n > vb.y1) continue; // off screen: nothing to hide
        const a = drawn.get(tileKey(t.level + 1, cx, cy)) ?? 0;
        if (a >= 1) continue;
        const left = cx / n;
        if (t.minX <= left) continue;
        const cut = left + (t.minX - left) * (1 - a);
        const ya = v.sy(cy / n);
        const yb = v.sy((cy + 1) / n);
        const i0 = Math.max(0, Math.floor((Math.min(ya, yb) / v.h) * (CUT_N - 1)));
        const i1 = Math.min(CUT_N - 1, Math.ceil((Math.max(ya, yb) / v.h) * (CUT_N - 1)));
        for (let k = i0; k <= i1; k++) if (cut > want[k]) want[k] = cut;
      }
    }
    // Soften the steps between rows of tiles into a gentle edge. Each step is
    // first carried a little way into the row that reaches further left, so the
    // curve never dips below a row's own limit.
    let a = want;
    let b = ROWS_B;
    const R = 4;
    for (let i = 0; i < CUT_N; i++) {
      let m = 0;
      for (let k = Math.max(0, i - R); k <= Math.min(CUT_N - 1, i + R); k++) if (a[k] > m) m = a[k];
      b[i] = m;
    }
    [a, b] = [b, a];
    for (let pass = 0; pass < R; pass++) {
      for (let i = 0; i < CUT_N; i++) b[i] = (a[Math.max(0, i - 1)] + 2 * a[i] + a[Math.min(CUT_N - 1, i + 1)]) / 4;
      [a, b] = [b, a];
    }
    // glide to it, unless the camera is moving through time (then rows are not the same rows)
    const still = this.rowsOn && Math.abs(v.cy - this.rowsCam.cy) < 1e-9 && Math.abs(v.ky - this.rowsCam.ky) < 1e-6 * v.ky;
    let moving = false;
    for (let i = 0; i < CUT_N; i++) {
      if (still && Math.abs(a[i] - this.rows[i]) * v.kx > 0.5) {
        this.rows[i] += (a[i] - this.rows[i]) * 0.3;
        moving = true;
      } else this.rows[i] = a[i];
    }
    this.rowsOn = true;
    this.rowsCam = { cy: v.cy, ky: v.ky };
    return moving;
  }
  /** A point on the left edge of the drawn papers, if that edge is well inside the window. */
  private fog() {
    if (!this.rowsOn) return null;
    const v = this.view;
    const i = Math.round(CUT_N * 0.42);
    const x = v.sx(this.rows[i]);
    if (this.rows[i] <= 0 || x < v.inset.l + 150 || x > v.w - v.inset.r - 80) return null;
    return { x, y: (i / (CUT_N - 1)) * v.h };
  }

  /** Is this screen point left of the drawn part of its row? */
  private masked(sx: number, sy: number) {
    if (!this.rowsOn) return false;
    const f = Math.min(CUT_N - 1, Math.max(0, (sy / this.view.h) * (CUT_N - 1)));
    const i = Math.min(CUT_N - 2, Math.floor(f));
    const cut = this.rows[i] + (this.rows[i + 1] - this.rows[i]) * (f - i);
    return sx < this.view.sx(cut) - 4;
  }

  // ---- public API -----------------------------------------------------------
  invalidate() {
    if (!this.raf && !this.dead) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  setOptions(o: Partial<MapOptions>) {
    Object.assign(this.opts, o);
    // a field switched off or on: the streams close up or open out, and the papers slide with them
    if (this.warp.setMask(this.opts.mask)) {
      this.warpAt = performance.now();
      if (this.calm.matches) this.warp.setMix(1);
      this.setHover(null);
    }
    this.invalidate();
    this.scheduleViewEvent();
  }

  setTheme(theme: Theme) {
    this.theme = theme;
    this.renderer.setTheme(theme);
    this.invalidate();
    this.scheduleViewEvent(); // refresh the size key too
  }

  /** Leave room for the streams at a distance, less so on a small screen.
   * Only the drawn radii change. Visibility, tiles and the ink budget still
   * use view.boost(), so comparing styles never swaps out the papers. */
  paperBoost() {
    const v = this.view;
    if (this.theme.style === "original" || this.opts.mode !== "area") return v.boost();
    const overview = 1 - Math.min(1, Math.max(0, Math.log2(v.zoom()) / 3));
    return v.boost() * (1 - .25 * this.streams * overview * Math.min(1, v.w / 900));
  }

  /** The faces the map is set in may not be loaded yet: ask for them, and redraw when they are in. */
  private loadFaces() {
    const t = this.theme.type;
    loadMapFonts(() => {
      forgetTextWidths();
      this.invalidate();
    }, [...t.title, t.stream, t.topic]);
  }

  /** Play the opening: the field filling in from its oldest papers to its newest. */
  playReveal(dur = 2600) {
    if (this.calm.matches) return;
    this.reveal = { t0: performance.now() + 250, dur };
    this.cutNow = -1;
    this.invalidate();
  }
  private endReveal() {
    if (!this.reveal) return;
    this.reveal = null;
    this.cutNow = 1e9;
    this.invalidate();
  }

  /** Number these papers on the map (the first ten of a list in the side panel). */
  setMarkers(items: { pid: number; x: number; y: number; cites: number; title: string }[]) {
    this.markers = items.slice(0, 10).map((r) => ({ pid: r.pid, wx: r.x, wy: r.y, cites: r.cites, title: r.title }));
    this.invalidate();
  }

  /** How to fetch a paper's strongest links for the hover preview. */
  setFieldXLoader(fn: PapersMap["loadFieldX"]) {
    this.loadFieldX = fn;
  }
  setPeekLoader(fn: PapersMap["loadPeek"]) {
    this.loadPeek = fn;
  }

  /** Screen rectangles covered by UI panels; labels keep out of them. */
  setTip(tip: Box | null) {
    this.tip = tip;
    this.invalidate();
  }

  setObstacles(rects: Box[]) {
    this.obstacles = rects;
    this.invalidate();
  }

  /** What a panel floating over the map hides (px from the right and the bottom), asked for whenever a paper has to be shown. */
  setCover(fn: () => { r: number; b: number }) {
    this.cover = fn;
  }

  setInsets(i: Partial<View["inset"]>) {
    Object.assign(this.view.inset, i);
    this.view.constrain();
    this.invalidate();
    this.scheduleViewEvent();
  }

  /** Nudge the camera by screen pixels (keyboard arrows). */
  panBy(dx: number, dy: number) {
    this.anim = null;
    this.endReveal();
    this.events.input();
    this.view.pan(dx, dy);
    this.invalidate();
    this.scheduleViewEvent();
  }

  /** Room to leave above the newest year: a little air, and in the lenses the row of axis values that runs along the top. */
  private topAir() {
    return this.lens === "field" ? 16 : this.axisTop + 16;
  }

  home(animate = true) {
    const v = new View();
    Object.assign(v, { w: this.view.w, h: this.view.h, y0: this.view.y0, y1: this.view.y1, t0: this.view.t0, maxLevel: this.view.maxLevel, dir: this.view.dir });
    v.inset = { ...this.view.inset };
    const [x0, x1] = this.homeX(this.lens);
    // nothing floats over the map: only a little air above the newest year and below the oldest
    v.inset = { ...v.inset, t: v.inset.t + this.topAir(), b: v.inset.b + 8 };
    v.fit(x0, x1, v.yearToWorld(HOME_FROM), v.yearToWorld(this.meta.lastYear + 0.95));
    this.go(v.snapshot(), animate ? 700 : 0, this.reveal !== null);
  }

  /**
   * Show a span of years top to bottom. With `wholeWidth` the whole field is
   * shown across; otherwise the horizontal view stays as it is and only time
   * is stretched (dragging a range on the axis does this).
   */
  fitYears(from: number, to: number, wholeWidth = true, dur = 700) {
    const cur = this.view;
    const v = new View();
    Object.assign(v, cur);
    const lo = v.yearToWorld(Math.min(from, to));
    const hi = v.yearToWorld(Math.max(from, to));
    if (hi - lo < 1e-5) return;
    if (wholeWidth) {
      // a little air above the newest year and below the oldest
      v.inset = { ...cur.inset, t: cur.inset.t + this.topAir(), b: cur.inset.b + 12 };
      v.fit(...this.homeX(this.lens), lo, hi);
    } else {
      // a little air above the newest year of the range and below the oldest
      const top = this.topAir();
      const bottom = 14;
      const ah = Math.max(50, v.h - cur.inset.t - cur.inset.b - top - bottom);
      v.inset = { ...cur.inset };
      v.ratio = Math.min(40, Math.max(0.05, ah / (hi - lo) / v.kx));
      const off = ((cur.inset.t + top - cur.inset.b - bottom) / 2 / v.ky) * v.dir;
      v.cy = (lo + hi) / 2 - off;
      v.constrain();
    }
    this.go(v.snapshot(), dur);
    this.scheduleViewEvent();
  }

  /** Move the camera so a paper is comfortably visible, zooming in if it is not drawn yet. */
  flyTo(wx: number, wy: number, level: number, dur = 900) {
    const v = this.view;
    wx = this.fx(wx, wy);
    const target = Math.max(v.lod(this.lodBias()), level + 0.35);
    const factor = Math.pow(2, target - v.lod(this.lodBias()));
    const kx = Math.min(v.maxK(), v.kx * factor);
    const ky = kx * v.ratio;
    // the middle of what is left free of the axis and of any panel
    const c = this.cover();
    const cx = wx - (v.inset.l - v.inset.r - c.r) / 2 / kx;
    const cy = wy - ((v.inset.t - v.inset.b - c.b) / 2 / ky) * v.dir;
    this.go({ cx, cy, kx, ratio: v.ratio }, dur);
  }

  /** If a point is under a panel or off the edge, slide the map just far enough to show it. */
  ensureVisible(wx: number, wy: number) {
    const v = this.view;
    if (this.shift || this.anim) return;
    this.view.cover = this.cover();
    const pad = 44;
    const x = v.sx(this.fx(wx, wy));
    const y = v.sy(wy);
    const c = this.cover();
    const right = v.w - v.inset.r - c.r - pad, bottom = v.h - v.inset.b - c.b - pad;
    const dx = x > right ? right - x : x < v.inset.l + pad ? v.inset.l + pad - x : 0;
    const dy = y > bottom ? bottom - y : y < v.inset.t + pad ? v.inset.t + pad - y : 0;
    if (!dx && !dy) return;
    this.go({ cx: v.cx - dx / v.kx, cy: v.cy - (dy / v.ky) * v.dir, kx: v.kx, ratio: v.ratio }, 420);
  }

  /** Move the camera so all of these world points are in view. */
  showAll(pts: { x: number; y: number }[], dur = 850) {
    if (!pts.length) return;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of pts) {
      const x = this.fx(p.x, p.y);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
    }
    const px = Math.max((x1 - x0) * 0.14, 0.004);
    const py = Math.max((y1 - y0) * 0.14, 0.004);
    const v = new View();
    Object.assign(v, this.view);
    const c = this.cover();
    v.inset = { ...this.view.inset, t: this.view.inset.t + 70, b: this.view.inset.b + 40 + c.b, r: this.view.inset.r + c.r };
    v.fit(x0 - px, x1 + px, y0 - py, y1 + py, true);
    this.go(v.snapshot(), dur);
  }

  zoomBy(factor: number) {
    const v = this.view;
    const sx = (v.inset.l + v.w - v.inset.r) / 2;
    const to = new View();
    Object.assign(to, v);
    to.inset = v.inset;
    to.zoomAt(sx, v.h / 2, factor);
    this.go(to.snapshot(), 260);
  }

  /** Turn the time axis over. The papers travel to their new places rather than jumping there. */
  flipTime() {
    const v = this.view;
    v.dir = v.dir === 1 ? -1 : 1;
    // from wherever a flip still under way had got to
    v.turn = this.calm.matches ? 1 : -v.turn;
    this.flipFrom = v.turn;
    this.flipAt = performance.now();
    this.setHover(null);
    this.invalidate();
  }

  getState() {
    const v = this.view;
    return { x: v.cx, y: v.cy, k: v.kx / v.w, r: v.ratio };
  }
  setState(s: { x: number; y: number; k: number; r: number }) {
    const v = this.view;
    v.cx = s.x;
    v.cy = s.y;
    v.kx = s.k * v.w;
    v.ratio = s.r;
    v.constrain();
    this.homed = true;
    this.invalidate();
  }

  /**
   * Highlight a paper and its citations. By default that is everything it
   * cites and is cited by; pass a lineage to show its ancestry and descendants
   * a few generations deep instead.
   */
  setSelection(d: PaperDetail | null, lineage: Lineage | null = null) {
    clearTimeout(this.peekTimer);
    this.renderer.setHighlight(null, 1);
    this.linked.clear();
    this.linkedTitles.clear();
    if (!d) {
      this.selected = null;
      this.wavePid = -1;
      this.renderer.setHighlight(null);
      this.invalidate();
      return;
    }
    const p = d.paper;
    const slot = this.areaSlot[p.area];
    this.selected = { pid: p.pid, wx: p.x, wy: p.y, cites: p.cites, title: p.title, slot, year: p.year };
    const yr = (y: number) => Math.min(255, Math.max(0, y - 1900));
    const sets = lineage ? [lineage.points] : [d.refs.points, d.cited.points];
    const n = sets.reduce((a, s) => a + s.pid.length, 0);
    const pts = new Float32Array((n + 1) * 7);
    let k = 0;
    // least cited first so the important neighbours are painted last
    for (const set of sets) {
      for (let i = set.pid.length - 1; i >= 0; i--) {
        const sl = this.areaSlot[set.a[i]];
        pts.set([set.x[i] - p.x, set.y[i] - p.y, set.c[i], sl, set.h[i], set.r[i], yr(set.t[i])], k * 7);
        this.linked.set(set.pid[i], { wx: set.x[i], wy: set.y[i], cites: set.c[i], slot: sl, area: set.a[i], year: set.t[i], half: set.h[i], recent: set.r[i] });
        k++;
      }
    }
    pts.set([0, 0, p.cites, slot, p.half, p.recent, yr(p.year)], n * 7);
    // each link is drawn in the colour of the paper at its far end, and as
    // strongly as that paper is cited: the important neighbours stand out
    let eds: Float32Array;
    if (lineage) {
      const me = { wx: p.x, wy: p.y, cites: p.cites, slot };
      const at = (id: number) => (id === p.pid ? me : this.linked.get(id));
      eds = new Float32Array(lineage.edges.length * 8);
      lineage.edges.forEach(([a, b], i) => {
        const pa = at(a);
        const pb = at(b);
        if (!pa || !pb) return;
        // ancestors are known by the older paper, descendants by the newer one
        const far = a === p.pid ? pb : b === p.pid ? pa : pb.wy < p.y ? pb : pa;
        eds.set([pa.wx - p.x, pa.wy - p.y, pb.wx - p.x, pb.wy - p.y, 0, far.cites, far.slot, 0], i * 8);
      });
      for (const it of lineage.items) this.linkedTitles.set(it.pid, it.title);
    } else {
      eds = new Float32Array(n * 8);
      let e = 0;
      for (const set of sets) {
        for (let i = 0; i < set.pid.length; i++) {
          const dx = set.x[i] - p.x;
          const dy = set.y[i] - p.y;
          const info = [0, set.c[i], this.areaSlot[set.a[i]], 0];
          eds.set(set === sets[0] ? [0, 0, dx, dy, ...info] : [dx, dy, 0, 0, ...info], e++ * 8);
        }
      }
      for (const it of [...d.refs.items, ...d.cited.items]) this.linkedTitles.set(it.pid, it.title);
    }
    const h: Highlight = { ox: p.x, oy: p.y, cites: p.cites, points: pts, edges: eds, rich: true };
    // the links grow out of a newly chosen paper; a change of what is shown for the same paper just appears
    if (this.wavePid !== p.pid) this.waveAt[0] = performance.now();
    this.wavePid = p.pid;
    this.renderer.setHighlight(h);
    this.invalidate();
  }

  /** Briefly ring a paper (used when hovering list rows in the side panel). */
  setExternalHover(p: { pid: number; x: number; y: number; cites: number; title: string; area: number } | null) {
    this.hover = p
      ? { pid: p.pid, title: p.title, byline: "", cites: p.cites, area: p.area, year: 0, half: 255, recent: 0, wx: p.x, wy: p.y, sx: 0, sy: 0 }
      : null;
    this.invalidate();
  }

  // ---- camera animation -----------------------------------------------------
  private go(to: ReturnType<View["snapshot"]>, dur: number, startup = false) {
    this.cancelRegion();
    this.inertia = null;
    this.wheel = null;
    if (!startup) this.endReveal(); // any camera move the reader asked for ends the opening
    // whatever was under the pointer will not be there once the camera moves
    this.setHover(null);
    if (dur <= 0 || this.calm.matches) {
      Object.assign(this.view, to);
      this.view.constrain();
      this.anim = null;
    } else {
      this.anim = { t0: performance.now(), dur, from: this.view.snapshot(), to };
    }
    this.invalidate();
  }

  private stepAnim(now: number) {
    const a = this.anim;
    if (!a) return false;
    const t = Math.min(1, (now - a.t0) / a.dur);
    const e = ease(t);
    const v = this.view;
    // Each axis travels with its own scale. Interpolating the aspect ratio
    // directly would make time overshoot on narrow boxes and horizontal slides.
    const { from, to } = a;
    const ky0 = from.kx * from.ratio, ky1 = to.kx * to.ratio;
    v.kx = from.kx * Math.pow(to.kx / from.kx, e);
    const ky = ky0 * Math.pow(ky1 / ky0, e);
    v.ratio = ky / v.kx;
    const travel = (start: number, end: number, k: number) =>
      Math.abs(end - start) / start < 1e-4 ? e : (1 / start - 1 / k) / (1 / start - 1 / end);
    v.cx = from.cx + (to.cx - from.cx) * travel(from.kx, to.kx, v.kx);
    v.cy = from.cy + (to.cy - from.cy) * travel(ky0, ky1, ky);
    if (t >= 1) this.anim = null;
    return true;
  }

  // ---- input ------------------------------------------------------------------
  cancelRegion() {
    if (!this.region) return false;
    this.region = null;
    this.invalidate();
    return true;
  }

  private bind() {
    const el = this.host;
    const pointers = new Map<number, { x: number; y: number }>();
    let moved = 0;
    let last = { x: 0, y: 0, t: 0 };
    let vel = { x: 0, y: 0 };
    let pinch = 0;
    const local = (e: PointerEvent | WheelEvent | MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const onAxis = (p: { x: number }) => p.x < this.view.inset.l;
    const plotPoint = ({ x, y }: { x: number; y: number }) => {
      const { w, h, inset, cover } = this.view;
      return {
        x: Math.max(inset.l, Math.min(x, w - inset.r - cover.r)),
        y: Math.max(inset.t, Math.min(y, h - inset.b - cover.b)),
      };
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || this.region || this.brush) return;
      el.setPointerCapture(e.pointerId);
      const p = local(e);
      this.anim = null;
      this.inertia = null;
      this.wheel = null;
      this.endReveal();
      if (onAxis(p) && !pointers.size) {
        // dragging along the time axis picks out a range of years
        this.brush = { wy: this.view.wy(p.y), sy: p.y, id: e.pointerId };
        this.cursor = { x: p.x, y: p.y, onAxis: true };
        this.invalidate();
        return;
      }
      // Decide once at press time. Crossing a paper while drawing a box
      // must never start a hover, a selection, or a pan.
      if (!pointers.size && e.pointerType !== "touch" && !e.shiftKey && !this.pick(p.x, p.y)) {
        const { x, y } = plotPoint(p);
        this.region = { x0: x, y0: y, x1: x, y1: y, id: e.pointerId };
        this.cursor = null;
        this.invalidate();
        return;
      }
      pointers.set(e.pointerId, p);
      moved = 0;
      last = { ...p, t: performance.now() };
      vel = { x: 0, y: 0 };
      this.events.input();
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch = Math.hypot(a.x - b.x, a.y - b.y);
      }
    });
    el.addEventListener("pointermove", (e) => {
      const p = local(e);
      if (this.region) {
        if (e.pointerId === this.region.id) {
          const { x, y } = plotPoint(p);
          this.region.x1 = x;
          this.region.y1 = y;
          this.invalidate();
        }
        return;
      }
      if (this.brush) {
        if (e.pointerId === this.brush.id) {
          this.brush.sy = p.y;
          this.cursor = { x: p.x, y: p.y, onAxis: true };
          this.invalidate();
        }
        return;
      }
      const prev = pointers.get(e.pointerId);
      if (!prev) {
        // the year under the pointer is always marked on the axis
        const axis = onAxis(p);
        this.cursor = e.pointerType === "touch" ? null : { x: p.x, y: p.y, onAxis: axis };
        if (axis) {
          this.setHover(null);
          el.style.cursor = "ns-resize";
        } else {
          if (el.style.cursor === "ns-resize") el.style.cursor = "";
          this.pick(p.x, p.y);
        }
        this.invalidate();
        return;
      }
      pointers.set(e.pointerId, p);
      if (pointers.size === 1) {
        const dx = p.x - prev.x;
        const dy = p.y - prev.y;
        moved += Math.abs(dx) + Math.abs(dy);
        if (moved > 3) {
          el.classList.add("dragging");
          this.view.pan(dx, dy);
          if (this.cursor) this.cursor = { x: p.x, y: p.y, onAxis: false };
          const now = performance.now();
          const dt = Math.max(1, now - last.t);
          vel = { x: 0.7 * vel.x + 0.3 * ((p.x - last.x) / dt), y: 0.7 * vel.y + 0.3 * ((p.y - last.y) / dt) };
          last = { ...p, t: now };
          this.setHover(null);
          this.invalidate();
        }
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinch > 0) this.view.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / pinch);
        pinch = d;
        moved += 10;
        this.invalidate();
      }
    });
    const up = (e: PointerEvent) => {
      if (this.region?.id === e.pointerId) {
        const { x0, y0 } = this.region;
        this.cancelRegion();
        if (e.type !== "pointerup") return;
        const { x, y } = plotPoint(local(e));
        const target = this.view.regionTarget(x0, y0, x, y);
        if (target) {
          this.events.input();
          this.go(target, 520);
          this.scheduleViewEvent();
        } else if (Math.hypot(x - x0, y - y0) <= 3) {
          this.events.select(null, null);
        }
        return;
      }
      if (this.brush && e.pointerId === this.brush.id) {
        const b = this.brush;
        this.brush = null;
        if (e.type === "pointerup" && Math.abs(this.view.sy(b.wy) - b.sy) > 8) {
          this.events.input();
          this.fitYears(this.view.year(clamp01(b.wy)), this.view.year(clamp01(this.view.wy(b.sy))), false, 520);
        }
        if (e.pointerType === "touch") this.cursor = null;
        this.invalidate();
        return;
      }
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      el.classList.remove("dragging");
      if (pointers.size || e.type !== "pointerup") return;
      if (moved <= 3) {
        const p = local(e);
        const hit = this.pick(p.x, p.y);
        this.events.select(hit ? hit.pid : null, hit);
      } else if (performance.now() - last.t < 60 && Math.hypot(vel.x, vel.y) > 0.25) {
        this.inertia = { vx: vel.x, vy: vel.y, t: performance.now() };
        this.invalidate();
      }
      this.scheduleViewEvent();
    };
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("lostpointercapture", up);
    el.addEventListener("pointerleave", () => {
      if (this.cursor && !this.brush) {
        this.cursor = null;
        this.invalidate();
      }
      if (!pointers.size) this.setHover(null);
    });
    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (this.region) return;
        const p = local(e);
        this.anim = null;
        this.inertia = null;
        this.endReveal();
        this.events.input();
        this.setHover(null);
        const unit = e.deltaMode === 1 ? 32 : 1;
        const d = e.deltaY * unit;
        if ((e.shiftKey || onAxis(p)) && !e.ctrlKey) {
          // over the time axis the wheel stretches time alone
          this.wheel = null;
          this.view.stretchAt(p.y, Math.exp(-(d || e.deltaX * unit) * 0.0022));
        } else {
          // pinch gestures arrive as ctrl+wheel with small deltas
          const f = Math.exp(-d * (e.ctrlKey ? 0.011 : 0.0021));
          // A notched mouse wheel sends big steps: glide toward the target over
          // a few frames instead of jumping. Trackpads send small steps, which
          // this passes through almost immediately.
          this.wheel = { x: p.x, y: p.y, left: Math.min(3, Math.max(-3, (this.wheel?.left ?? 0) + Math.log(f))) };
        }
        this.invalidate();
        this.scheduleViewEvent();
      },
      { passive: false },
    );
    // Safari reports a trackpad pinch as gesture events rather than ctrl+wheel
    let gscale = 1;
    el.addEventListener("gesturestart", (e: any) => {
      e.preventDefault();
      gscale = 1;
      this.anim = null;
      this.wheel = null;
      this.inertia = null;
      this.endReveal();
      this.events.input();
    });
    el.addEventListener("gesturechange", (e: any) => {
      e.preventDefault();
      // on a touch screen the two pointers already drive the zoom; only a
      // trackpad pinch (no pointers down) comes through here alone
      if (pointers.size >= 2) return;
      const p = local(e);
      if (e.scale > 0) this.view.zoomAt(p.x, p.y, e.scale / gscale);
      gscale = e.scale || 1;
      this.invalidate();
    });
    el.addEventListener("gestureend", (e: any) => {
      e.preventDefault();
      this.scheduleViewEvent();
    });
    el.addEventListener("dblclick", (e) => {
      const p = local(e);
      if (onAxis(p)) return this.home(); // back to all of time
      const to = new View();
      Object.assign(to, this.view);
      to.inset = this.view.inset;
      to.zoomAt(p.x, p.y, e.shiftKey ? 0.5 : 2);
      this.go(to.snapshot(), 320);
      this.scheduleViewEvent();
    });
  }

  // Browser zoom or a move between displays can change the pixel density
  // without changing the map's CSS size. Watch the new density after each change.
  private watchResolution = () => {
    this.resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    this.resolution.addEventListener("change", this.watchResolution, { once: true });
    this.invalidate();
  };

  private resize() {
    this.cancelRegion();
    const r = this.host.getBoundingClientRect();
    const v = this.view;
    const first = !this.homed && r.width > 0;
    const w0 = v.w;
    v.w = Math.max(1, r.width);
    v.h = Math.max(1, r.height);
    if (first) {
      this.homed = true;
      this.home(false);
    } else if (v.w !== w0) {
      // The map got wider or narrower (a pane opened beside it, or the window
      // changed): the same stretch of the field stays in view, squeezed or
      // spread across the new width, and time does not move at all.
      const free0 = Math.max(1, w0 - v.inset.l - v.inset.r);
      const f = Math.max(1, v.w - v.inset.l - v.inset.r) / free0;
      const refit = (c: ReturnType<View["snapshot"]>) => {
        const left = c.cx + (v.inset.l - w0 / 2) / c.kx; // the world x at the left edge of the free part
        const ky = c.kx * c.ratio;
        c.kx *= f;
        c.ratio = Math.min(40, Math.max(0.05, ky / c.kx));
        c.cx = left - (v.inset.l - v.w / 2) / c.kx;
      };
      const now = v.snapshot();
      refit(now);
      Object.assign(v, now);
      // a camera move in flight is heading for a view worked out for the old width
      if (this.anim) {
        refit(this.anim.from);
        refit(this.anim.to);
      }
    }
    v.constrain();
    this.invalidate();
    this.scheduleViewEvent();
  }

  // ---- picking ----------------------------------------------------------------
  private visible(t: Tile, i: number) {
    const c = t.cites[i];
    return (this.opts.mask >> this.areaSlot[t.area[i]]) & 1 && visibility(c, this.boostNow) > 0.3;
  }

  private makeHit(t: Tile, i: number): Hit {
    const wx = t.x[i] / 4294967296;
    const wy = t.y[i] / 4294967296;
    return {
      pid: t.pid[i], title: t.titles[i], byline: t.bylines[i], cites: t.cites[i], area: t.area[i],
      year: 1900 + t.yr[i], half: t.half[i], recent: t.recent[i],
      wx, wy, sx: this.view.sx(this.fx(wx, wy)), sy: this.view.sy(wy),
    };
  }

  private pick(sx: number, sy: number): Hit | null {
    if (this.shift) return null; // nothing holds still to be pointed at
    const v = this.view;
    const zoom = this.paperBoost();
    let best: { t: Tile; i: number } | null = null;
    let bestD = Infinity;
    for (const it of this.drawList) {
      if (it.alpha < 0.35) continue;
      const t = it.tile;
      const ox = v.w / 2 + it.ox;
      const oy = v.h / 2 + it.oy;
      // tile-local rectangle that could contain a hit (sideways only where papers are drawn where they are stored)
      if (!this.warp.on && (sx < ox - 50 || sx > ox + it.sx + 50)) continue;
      const ya = Math.min(oy, oy + it.sy);
      if (sy < ya - 50 || sy > ya + Math.abs(it.sy) + 50) continue;
      for (let i = 0; i < t.n; i++) {
        const dy = v.sy(t.y[i] / 4294967296) - sy;
        if (dy > 50 || dy < -50) continue;
        const dx = v.sx(this.tx(t, i)) - sx;
        if (dx > 50 || dx < -50) continue;
        if (!this.visible(t, i) || t.y[i] / 4294967296 > this.cutNow) continue;
        if (this.masked(sx + dx, sy + dy)) continue;
        const r = radius(t.cites[i], zoom);
        const d = Math.hypot(dx, dy);
        // Under the pointer, the dot painted on top wins, and that is the most
        // cited one. With nothing under the pointer, the nearest dot within reach.
        const score = d <= r ? -1 - t.cites[i] : d - r;
        if (score < bestD && d <= r + 12) {
          bestD = score;
          best = { t, i };
        }
      }
    }
    // linked papers of the current selection are pickable even if their tile is not drawn
    let linkedHit: Hit | null = null;
    if (this.selected) {
      for (const [pid, p] of this.linked) {
        const title = this.linkedTitles.get(pid);
        if (!title) continue;
        const dx = v.sx(this.fx(p.wx, p.wy)) - sx;
        const dy = v.sy(p.wy) - sy;
        const r = Math.max(radius(p.cites, zoom), 2.5);
        const d = Math.hypot(dx, dy);
        const score = d <= r ? -1.5 - p.cites : d - r - 0.5;
        if (score < bestD && d <= r + 10) {
          bestD = score;
          linkedHit = {
            pid, title, byline: "", cites: p.cites, area: p.area, year: p.year,
            half: p.half, recent: p.recent, wx: p.wx, wy: p.wy, sx: v.sx(this.fx(p.wx, p.wy)), sy: v.sy(p.wy),
          };
        }
      }
    }
    if (linkedHit) {
      this.setHover(linkedHit);
      return linkedHit;
    }
    const hit = best ? this.makeHit(best.t, best.i) : null;
    this.setHover(hit);
    return hit;
  }

  /** After a short pause on a paper, sketch its strongest links without selecting it. */
  private peek(hit: Hit | null) {
    clearTimeout(this.peekTimer);
    this.renderer.setHighlight(null, 1);
    if (!hit || this.selected) return;
    this.peekTimer = window.setTimeout(() => {
      this.loadPeek(hit.pid)
        .then((r) => {
          if (this.hover?.pid !== hit.pid || this.selected) return;
          // Every link ends at a paper that is drawn: the papers at the far ends
          // are drawn with the sketch (each as its link arrives), whether or not
          // the map has them on screen at this zoom, and the hovered paper again
          // on top of them all so its links leave from under it.
          const n = r.refs.x.length + r.cited.x.length;
          const eds = new Float32Array(n * 8);
          const pts = new Float32Array((n + 1) * 7);
          const yr = (y: number) => Math.min(255, Math.max(0, y - 1900));
          let k = 0;
          for (const [set, cites] of [[r.refs, false], [r.cited, true]] as const) {
            for (let i = set.x.length - 1; i >= 0; i--) {
              const dx = set.x[i] - hit.wx;
              const dy = set.y[i] - hit.wy;
              const slot = this.areaSlot[set.a[i]];
              eds.set(cites ? [dx, dy, 0, 0, 0, set.c[i], slot, 0] : [0, 0, dx, dy, 0, set.c[i], slot, 0], k * 8);
              pts.set([dx, dy, set.c[i], slot, set.h[i], set.r[i], yr(set.t[i])], k * 7);
              k++;
            }
          }
          pts.set([0, 0, hit.cites, this.areaSlot[hit.area], hit.half, hit.recent, yr(hit.year)], n * 7);
          this.waveAt[1] = performance.now();
          this.peekEnds = new Float32Array(n * 2);
          for (let i = 0; i < n; i++) this.peekEnds.set([eds[i * 8] + eds[i * 8 + 2], eds[i * 8 + 1] + eds[i * 8 + 3]], i * 2);
          this.renderer.setHighlight({ ox: hit.wx, oy: hit.wy, cites: hit.cites, points: pts, edges: eds }, 1);
          this.invalidate();
        })
        .catch(() => {});
    }, 140);
  }

  private setHover(hit: Hit | null) {
    if (hit?.pid !== this.hover?.pid) {
      this.peek(hit);
      this.hover = hit;
      this.hoverAt = hit && !this.calm.matches ? performance.now() : 0;
      if (hit && this.hoverAt && this.theme.style === "tide" && this.opts.mode === "area" && this.lens === "field") {
        this.water?.splash(this.fx(hit.wx, hit.wy), hit.wy, radius(hit.cites, this.paperBoost()), this.hoverAt);
      }
      this.host.style.cursor = hit ? "pointer" : "";
      this.events.hover(hit);
      this.invalidate();
    } else if (hit) {
      this.hover = hit;
    }
  }

  /**
   * How much to scale every dot so that the most cited paper of the years in
   * view is the largest size. Looking at the last five years, say, nothing has
   * had time to gather what the classics have: without this every dot is small.
   * The years are those in the part of the window the panels leave free; the
   * most cited paper of each slice of the time axis comes with the map
   * (meta.timeTop).
   */
  private sizeGain() {
    const top = this.meta.timeTop;
    if (!top || !top.length) return 1;
    if (!this.mapTop) for (const c of top) if (c > this.mapTop) this.mapTop = c;
    const v = this.view;
    const at = (sy: number) => Math.min(top.length - 1, Math.max(0, Math.floor(v.wy(sy) * top.length)));
    const a = at(v.inset.t);
    const b = at(v.h - v.inset.b);
    let best = 0;
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) if (top[i] > best) best = top[i];
    return v.gainFor(best);
  }

  /**
   * Enlarged dots can flood a crowded stretch of years. The size gain may not
   * push the ink on the page (the share of the window under dots) past INK:
   * beyond that the deepest tile levels, the least cited papers in view, are
   * drawn fainter and then not at all. A view always keeps the ink it would
   * have at the gain of the whole map, so only the extra is ever thinned.
   */
  private thin(list: DrawTile[]): boolean {
    const v = this.view;
    let target = 99;
    let deepest = 0;
    const g0 = v.gainFor(this.mapTop);
    this.seen = -1;
    if (!this.shift) {
      const zb = v.zoomBoost();
      const a1 = 0.6 + 0.21 * zb * g0;
      const b1 = 0.11 * zb * g0;
      const a2 = 0.6 + 0.21 * zb * v.gain;
      const b2 = 0.11 * zb * v.gain;
      const gained: number[] = [];
      let plain = 0;
      let seen = 0;
      const { mask } = this.opts;
      for (const it of list) {
        const t = it.tile;
        deepest = Math.max(deepest, t.level);
        let s1 = 0;
        let s2 = 0;
        let n = 0;
        for (let i = 0; i < t.n; i++) {
          if (!((mask >> this.areaSlot[t.area[i]]) & 1)) continue;
          const sy = v.sy(t.y[i] / 4294967296);
          if (sy < 0 || sy > v.h) continue;
          const sx = v.sx(this.tx(t, i));
          if (sx < 0 || sx > v.w) continue;
          const r1 = Math.min(46, a1 + b1 * t.pw[i]);
          const r2 = Math.min(46, a2 + b2 * t.pw[i]);
          if (r1 > 1.4) s1 += r1 * r1;
          if (r2 > 1.4) {
            s2 += r2 * r2;
            n++;
          }
        }
        plain += it.alpha * s1;
        gained[t.level] = (gained[t.level] ?? 0) + it.alpha * s2;
        seen += it.alpha * n;
      }
      this.seen = seen;
      this.inkByLevel = gained;
      this.inkPlain = plain;
    }
    if (v.gain > g0 * 1.02 && !this.shift) {
      const gained = this.inkByLevel;
      const plain = this.inkPlain;
      const k = Math.PI / Math.max(1, v.w * v.h);
      let total = 0;
      for (const g of gained) total += g ?? 0;
      this.ink = { gained: total * k, plain: plain * k };
      const allowed = Math.max(INK / k, plain);
      for (let L = deepest; L >= 1 && total > allowed; L--) {
        const g = gained[L] ?? 0;
        if (total - g <= allowed) {
          target = L + 1 - (total - allowed) / Math.max(g, 1e-9);
          total = allowed;
        } else {
          total -= g;
          target = L;
        }
      }
    } else for (const it of list) deepest = Math.max(deepest, it.tile.level);

    // ease, so a level does not pop when the view or the gain changes
    const full = deepest + 1;
    const to = Math.min(target, full);
    let moving = false;
    if (this.keepNow > full) this.keepNow = target >= full || this.calm.matches ? 99 : full;
    if (this.keepNow !== 99) {
      if (this.calm.matches || Math.abs(to - this.keepNow) < 0.01) this.keepNow = target >= full ? 99 : to;
      else {
        this.keepNow += (to - this.keepNow) * 0.2;
        moving = true;
      }
    }
    if (this.keepNow !== 99) for (const it of list) if (it.tile.level > 0) it.alpha *= Math.min(1, Math.max(0, this.keepNow - it.tile.level));
    return moving;
  }

  /**
   * How much line an even pen stroke has drawn `dt` ms after a paper was
   * hovered or chosen (the shader turns that into each link's own progress),
   * or 1e9 once the longest link, and the bright tip running off its end,
   * must be done. `ends`: the far ends of the links as world offsets from the
   * paper, if they are at hand.
   */
  private peekWave(dt: number, ends: Float32Array | null) {
    const v = this.view;
    // a link is no longer than its control polygon; what is off screen need not be waited for
    let longest = v.w + v.h;
    if (ends && !this.warp.on) {
      longest = 0;
      for (let i = 0; i < ends.length; i += 2) longest = Math.max(longest, Math.abs(ends[i]) * v.kx + Math.abs(ends[i + 1]) * v.ky);
      longest = Math.min(longest, v.w + v.h);
    }
    const drawn = Math.max(0, dt) * PEEK_SPEED;
    return drawn > longest + 260 ? 1e9 : drawn;
  }

  /** The streams as they are drawn now: bands.json, closed up around the fields that are switched off. */
  private bandsDrawn() {
    if (!this.warp.on) return this.bands;
    const key = this.warp.version + "/" + this.warp.mix;
    if (this.drawnBands?.key !== key) this.drawnBands = { key, bands: this.warp.bandsNow(this.bands) };
    return this.drawnBands.bands;
  }

  // ---- frame ------------------------------------------------------------------
  private selectTiles(now: number, store = this.store, v = this.view, bias = this.lodBias()) {
    const b = v.bounds();
    // Field tiles are cut where papers are stored, not where they are drawn:
    // ask for the stretch of stored positions that is on screen, and since the
    // shown streams are wider than stored there is room for a finer level.
    const warped = this.warp.on && store === this.stores.get("field");
    if (warped) [b.x0, b.x1] = this.warp.source(b.x0, b.x1, b.y0, b.y1);
    const spread = warped ? this.warp.spread(b.y0, b.y1) : 1;
    const lod = v.lod(bias) + 0.5 * Math.log2(spread);
    const want: { level: number; tx: number; ty: number; d: number }[] = [];
    const list: DrawTile[] = [];
    const top = Math.min(store.maxLevel, Math.ceil(lod + 0.75));
    for (let L = 0; L <= top; L++) {
      const n = Math.pow(2, L);
      const mx = 50 / ((v.kx * spread) / n);
      const my = 50 / (v.ky / n);
      const x0 = Math.max(0, Math.floor(b.x0 * n - mx));
      const x1 = Math.min(n - 1, Math.floor(b.x1 * n + mx));
      const y0 = Math.max(0, Math.floor(b.y0 * n - my));
      const y1 = Math.min(n - 1, Math.floor(b.y1 * n + my));
      const alpha = L === 0 ? 1 : Math.min(1, Math.max(0, (lod - (L - 0.5)) / 0.5)); // the top level is always there
      for (let tx = x0; tx <= x1; tx++) {
        for (let ty = y0; ty <= y1; ty++) {
          if (!store.has(L, tx, ty)) continue;
          const d = Math.hypot((tx + 0.5) / n - v.cx, ((ty + 0.5) / n - v.cy) * v.ratio);
          want.push({ level: L, tx, ty, d });
          const t = store.tiles.get(`${L}/${tx}_${ty}`);
          if (t && t.state === "ready" && alpha > 0) {
            const loadFade = Math.min(1, (now - t.loadedAt) / 260);
            list.push({
              tile: t,
              alpha: alpha * loadFade,
              ox: (tx / n - v.cx) * v.kx,
              oy: (ty / n - v.cy) * v.ky * v.dir,
              sx: v.kx / n,
              sy: (v.ky / n) * v.dir,
              // 1e6 with a soft edge of 1 is exact in float32 (1e9 - 0.01 is not, and
              // smoothstep with equal edges is undefined)
              cut: this.cutNow >= 1e8 ? 1e6 : this.cutNow * n - ty,
              cutSoft: this.cutNow >= 1e8 ? 1 : 0.012 * n,
            });
          }
        }
      }
    }
    want.sort((a, b2) => a.level - b2.level || a.d - b2.d);
    if (store.index.length) store.want(want, now);
    return { list, lod, wanted: want.length };
  }

  /** A held tile, placed for the camera as it is now. */
  private place(f: Frozen, alpha: number): DrawTile {
    const v = this.view;
    const t = f.tile;
    const n = Math.pow(2, t.level);
    return { tile: t, alpha: f.alpha * alpha, ox: (t.tx / n - v.cx) * v.kx, oy: (t.ty / n - v.cy) * v.ky * v.dir, sx: v.kx / n, sy: (v.ky / n) * v.dir, cut: 1e6, cutSoft: 1 };
  }

  private labelCandidates(): LabelPoint[] {
    const v = this.view;
    const out: LabelPoint[] = [];
    const sel = this.selected;
    const PER_TILE = 24;
    const sh = this.shift;
    // in the recent-citations lens the papers that matter are the ones cited lately
    const weigh = this.lens === "now" && !sh ? (t: Tile, i: number) => (t.cites[i] * t.recent[i]) / 255 : (t: Tile, i: number) => t.cites[i];
    if (sh) {
      // titles ride along with their papers
      const e = this.shiftEase();
      for (const f of sh.set) {
        if (f.alpha < 0.6) continue;
        const t = f.tile;
        let taken = 0;
        for (let i = 0; i < t.n && taken < 12; i++) {
          if (!this.visible(t, i)) continue;
          const sx = v.sx(this.slideX(t, i, e));
          const sy = v.sy(t.y[i] / 4294967296);
          if (sx < v.inset.l || sx > v.w - v.inset.r || sy < 0 || sy > v.h) continue;
          out.push({ pid: t.pid[i], sx, sy, cites: t.cites[i], title: t.titles[i], slot: this.areaSlot[t.area[i]], rank: 0 });
          taken++;
        }
      }
    } else if (!sel) {
      for (const it of this.drawList) {
        if (it.alpha < 0.6) continue;
        const t = it.tile;
        let taken = 0;
        for (let i = 0; i < t.n && taken < PER_TILE; i++) {
          const sy = v.sy(t.y[i] / 4294967296);
          if (sy < 0 || sy > v.h) continue;
          const sx = v.sx(this.tx(t, i));
          if (sx < v.inset.l || sx > v.w - v.inset.r) continue;
          if (!this.visible(t, i) || t.y[i] / 4294967296 > this.cutNow - 0.006) continue;
          if (this.masked(sx, sy)) continue;
          out.push({ pid: t.pid[i], sx, sy, cites: t.cites[i], weight: weigh(t, i), title: t.titles[i], slot: this.areaSlot[t.area[i]], rank: 0, year: 1900 + t.yr[i] });
          taken++;
        }
      }
    } else {
      for (const [pid, p] of this.linked) {
        const title = this.linkedTitles.get(pid);
        if (!title) continue;
        const sx = v.sx(this.fx(p.wx, p.wy));
        const sy = v.sy(p.wy);
        if (sx < v.inset.l || sx > v.w - v.inset.r || sy < 0 || sy > v.h) continue;
        out.push({ pid, sx, sy, cites: p.cites, title, slot: p.slot, rank: 1 });
      }
    }
    if (!sel && !sh && this.markers.length) {
      // papers pinned from the side panel are named first, so a pin is never
      // mistaken for whatever happens to be labelled next to it
      const pinned = new Set(this.markers.map((m) => m.pid));
      for (let i = out.length - 1; i >= 0; i--) if (pinned.has(out[i].pid)) out.splice(i, 1);
      for (const m of this.markers) {
        if (m.wy > this.cutNow) continue;
        const sx = v.sx(this.fx(m.wx, m.wy));
        const sy = v.sy(m.wy);
        if (sx < v.inset.l || sx > v.w - v.inset.r || sy < 0 || sy > v.h) continue;
        out.push({ pid: m.pid, sx, sy, cites: m.cites, title: m.title, slot: 0, rank: 3 });
      }
    }
    out.sort((a, b) => b.rank - a.rank || (b.weight ?? b.cites) - (a.weight ?? a.cites));
    return out.slice(0, 260);
  }

  private frame(now: number) {
    this.raf = 0;
    const v = this.view;
    let again = false;
    this.view.cover = this.cover();
    if (this.stepAnim(now)) again = true;
    if (this.inertia) {
      const dt = Math.min(40, now - this.inertia.t);
      this.inertia.t = now;
      v.pan(this.inertia.vx * dt, this.inertia.vy * dt);
      const decay = Math.exp(-dt / 240);
      this.inertia.vx *= decay;
      this.inertia.vy *= decay;
      if (Math.hypot(this.inertia.vx, this.inertia.vy) < 0.02) {
        this.inertia = null;
        this.scheduleViewEvent();
      } else again = true;
    }
    if (this.wheel) {
      const take = Math.abs(this.wheel.left) < 0.004 ? this.wheel.left : this.wheel.left * 0.3;
      v.zoomAt(this.wheel.x, this.wheel.y, Math.exp(take));
      this.wheel.left -= take;
      if (!this.wheel.left || (take < 0 ? v.kx <= v.minK() : v.kx >= v.maxK())) {
        this.wheel = null;
        this.scheduleViewEvent();
      } else again = true;
    }
    v.constrain();

    if (this.reveal) {
      const k = Math.min(1, (now - this.reveal.t0) / this.reveal.dur);
      const b = v.bounds();
      // sweep the visible stretch of time, a touch past both ends
      this.cutNow = b.y0 - 0.02 + (b.y1 - b.y0 + 0.05) * (1 - Math.pow(1 - k, 2.2));
      if (k >= 1) {
        this.reveal = null;
        this.cutNow = 1e9;
      }
      again = true;
    }
    // going back to the field map: wait (briefly) for the tiles of the view we are heading to
    const pend = this.pendingLens;
    if (pend) {
      const tv = new View();
      Object.assign(tv, v, pend.target);
      tv.inset = v.inset;
      tv.maxLevel = pend.to === "field" ? this.meta.maxLevel : this.lensCfg[pend.to]!.maxLevel;
      const ds = this.storeFor(pend.to);
      const got = this.selectTiles(now, ds, tv, (this.lensCfg[pend.to]?.masked ? 0.6 : 0) + this.opts.density);
      const late = now - pend.t0 > 900;
      if (ds.index.length && (late || (got.list.length > 0 && !ds.pending))) {
        const set = got.list.map((d) => ({ tile: d.tile, alpha: d.tile.level === 0 ? 1 : Math.min(1, Math.max(0, (got.lod - (d.tile.level - 0.5)) / 0.5)) }));
        const ghost = this.drawList.map((d) => ({ tile: d.tile, alpha: d.alpha }));
        // Between the field map and another arrangement, the papers of the other
        // arrangement's tiles need their field positions to travel: ask for them once.
        const need = (pend.to === "field" ? (this.lens === "field" ? [] : ghost) : this.lens === "field" ? set : []).map((f) => f.tile).filter((t) => !t.given && t.n);
        if (need.length && !pend.asked && !late) {
          pend.asked = true;
          const ids = new Uint32Array(need.reduce((n, t) => n + t.n, 0));
          let o = 0;
          for (const t of need) {
            ids.set(t.pid, o);
            o += t.n;
          }
          this.loadFieldX(ids)
            .then((xs) => {
              let at = 0;
              for (const t of need) {
                t.given = xs.subarray(at, at + t.n);
                at += t.n;
              }
            })
            .catch(() => {})
            .finally(() => {
              if (this.pendingLens === pend) pend.t0 = -1e9; // go now, with or without them
              this.invalidate();
            });
        } else if (!need.length || late) {
          this.pendingLens = null;
          this.beginShift(pend.to, set, ghost, pend.target, pend.selFrom);
        }
      }
      again = true;
    }

    // the time axis turning over
    if (v.turn !== 1) {
      const t = Math.min(1, (now - this.flipAt) / FLIP_MS);
      v.turn = t >= 1 ? 1 : this.flipFrom + (1 - this.flipFrom) * ease(t);
      again = true;
    }
    // fields switched off or on: the streams are on their way to their new places
    if (this.warp.mix < 1) {
      this.warp.setMix(ease(Math.max(0, Math.min(1, (now - this.warpAt) / WARP_MS))));
      again = true;
    }
    if (this.warpSent !== this.warp.version) {
      this.warpSent = this.warp.version;
      this.renderer.setWarp(this.warp.data(), this.warp.ne, this.warp.rows);
    }

    // dots are sized against the most cited paper of the years in view
    const gain = this.sizeGain();
    if (!this.gainSet || this.calm.matches || Math.abs(v.gain - gain) < 0.004 * gain) {
      v.gain = gain;
      this.gainSet = true;
    } else {
      v.gain += (gain - v.gain) * 0.16;
      again = true;
    }

    const live = this.selectTiles(now);
    const lod = live.lod;
    this.drawList = live.list;
    if (this.thin(this.drawList)) again = true;
    if (this.refill()) again = true;
    this.drawList = this.drawList.filter((it) => it.alpha > 0.003);
    for (const it of this.drawList) if (now - it.tile.loadedAt < 260) again = true;
    if (this.rowCuts(this.drawList)) again = true;
    const rows = this.rowsOn ? this.rows : null;
    for (const it of this.drawList) it.rows = rows;

    // what to draw: normally the live tiles; during a change of arrangement, the held ones on the move
    const sh = this.shift;
    let items = this.drawList;
    let slide = 1;
    if (sh) {
      const k = Math.min(1, (now - sh.t0) / sh.dur);
      slide = ease(k);
      // where a tile's papers are in the other arrangement: by formula for a lens, by the positions given to it for the field map
      const code = (lens: LensId, t: Tile) => (lens === "field" ? (t.given ? 4 : 0) : LENS_CODE[lens]);
      const [out, come] = handOver(Math.min(1, Math.max(0, (k - 0.08) / 0.84)));
      items = [];
      if (out.alpha > 0) for (const f of sh.ghost) items.push({ ...this.place(f, out.alpha), sizeBy: f.alpha, glow: out.glow, own: sh.from === "field", morph: { a: 0, b: code(sh.to, f.tile), t: slide }, rows: sh.rows });
      for (const f of sh.set) items.push({ ...this.place(f, come.alpha), sizeBy: f.alpha, glow: come.glow, own: sh.to === "field", morph: { a: code(sh.from, f.tile), b: 0, t: slide }, rows });
      if (k >= 1) this.shift = null;
      again = true;
    }
    // the streams belong to the field map and fade with it
    this.streams = sh ? (sh.to === "field" ? slide : sh.from === "field" ? 1 - slide : 0) : this.lens === "field" ? 1 : 0;
    const axes: LensAxis[] = [];
    const axis = (id: LensId, alpha: number) => {
      const c = this.lensCfg[id];
      if (id !== "field" && c && alpha > 0.01) axes.push({ id, max: c.max, alpha, lastYear: this.meta.lastYear });
    };
    if (sh) {
      axis(sh.from, 1 - slide);
      axis(sh.to, slide);
    } else axis(this.lens, 1);

    // dim the crowd while a paper's citations are highlighted
    const dimTarget = this.selected ? 0.2 : 1;
    if (Math.abs(this.dimNow - dimTarget) > 0.004) {
      this.dimNow += (dimTarget - this.dimNow) * 0.22;
      again = true;
    } else this.dimNow = dimTarget;

    const zoom = v.zoom();
    const boost = (this.boostNow = v.boost());
    const paperBoost = this.paperBoost();
    const dpr = window.devicePixelRatio || 1;
    const showTopics = Math.min(1, Math.max(0, (Math.log2(zoom) - 1.6) / 1.2));

    // a selection, or the links sketched on hover, draw themselves outward from the paper
    const peek = this.peekWave(now - this.waveAt[1], this.peekEnds);
    const chosen = this.peekWave(now - this.waveAt[0], null);
    if (chosen < 1e9 || peek < 1e9) again = true;

    const cands = this.labelCandidates();
    const hov = this.hover;
    const age = this.hoverAt ? Math.max(0, now - this.hoverAt) / 1000 : 1;
    // A damped spring, measured in screen pixels. Only the visible mark
    // springs, so picking and the endpoints of links stay anchored.
    let bounce: [number, number, number] | null = null;
    if (hov && age < .74 && hov.pid !== this.selected?.pid) {
      const r = radius(hov.cites, paperBoost);
      const spring = Math.sin(16 * age) * Math.exp(-5.9 * age);
      bounce = [v.sx(this.fx(hov.wx, hov.wy)) - v.w / 2, v.sy(hov.wy) - v.h / 2, Math.min(7, 2.5 + .18 * r) * spring];
      again = true;
    }
    const uctx = prepare(this.under, v.w, v.h, dpr);
    const bands = this.bandsDrawn();
    const paint = this.theme.style !== "original" && this.opts.mode === "area" && this.streams > .01 ? this.streams : 0;
    if (paint) {
      this.water ??= new Streams(this.host, () => !!this.raf);
      this.water.draw({ now, bands, years: this.warp.rowY, alpha: paint, cut: this.cutNow, dim: this.dimNow, flow: this.opts.flow }, v, this.theme, dpr);
    } else this.water?.stop();
    drawUnderlay(uctx, v, this.theme, bands, {
      mask: this.opts.mask, showTopics, dim: this.dimNow, neutral: this.opts.mode !== "area", zoom, cut: this.cutNow,
      yearCounts: this.meta.yearCounts, streams: this.streams, axes, dpr,
    });

    this.renderer.resize(v.w, v.h, dpr);
    this.renderer.draw(items, {
      paint, bounce,
      w: v.w, h: v.h, dpr, boost, paperBoost, lod,
      lensMax: [this.lensCfg.cites?.max ?? 1, this.lensCfg.now?.max ?? 1], highlights: !sh,
      // sorted by citations, a paper's links arrive as one bundle from the left: draw it lighter
      highlightAlpha: this.rowsOn ? 0.55 : 1,
      // the links of a chosen paper, and of a hovered one, are drawn out like pen strokes, every link at the same speed
      waves: [chosen, peek],
      mask: this.opts.mask, mode: this.opts.mode,
      // in the lenses sorted by citations every link runs toward the same few giants: draw them fainter
      edges: this.opts.edges, edgeAlpha: (this.theme.name === "dark" ? 0.1 : 0.11) * this.theme.link.alpha * (this.opts.mode === "area" ? 1 : 0.6) * (this.rowsOn ? 0.6 : 1),
      // in the area colouring a link takes its paper's colour, so flows between fields show
      edgeTint: this.opts.mode === "area" ? 0.72 : 0,
      // from afar one link per paper (to its most cited reference) is all the map can
      // carry; zoomed in, where few papers are on screen, their second and third show too
      linksPerPaper: Math.min(3, Math.max(1, 1 + (lod - 4.5) * 0.8)),
      dim: this.dimNow, now: this.meta.lastYear + 1,
      kx: v.kx, ky: v.ky * v.dir, wox: (0 - v.cx) * v.kx, woy: (0 - v.cy) * v.ky * v.dir,
      turn: v.turn,
      warp: this.warp.on ? { transform: this.warp, own: this.lens === "field" } : null,
    });

    const octx = prepare(this.over, v.w, v.h, dpr);
    const sel = this.selected;
    const lp = (p: { pid: number; wx: number; wy: number; cites: number; title: string }, rank: number): LabelPoint => ({
      pid: p.pid, sx: v.sx(p.wx), sy: v.sy(p.wy), cites: p.cites, title: p.title, slot: 0, rank, // wx: where it is drawn
    });
    const onField = this.streams > 0.5;
    const cur = this.cursor;
    const labelsAnimating = drawOverlay(octx, v, this.theme, onField ? bands : null, {
      lens: { axes, top: this.axisTop, cursorX: cur && !cur.onAxis && !this.reveal && !sh ? cur.x : null, fog: sh ? null : this.fog() },
      candidates: cands,
      painted: onField && this.theme.style !== "original" && this.opts.mode === "area",
      hover: hov ? lp({ ...hov, wx: this.fx(hov.wx, hov.wy) }, 0) : null,
      selected: sel ? lp({ ...sel, wx: this.selX() }, 2) : null,
      labels: this.opts.labels,
      names: this.opts.names,
      hoverAt: this.hoverAt,
      bounce: bounce?.[2] ?? 0,
      mask: this.opts.mask,
      showTopics,
      boost: paperBoost,
      now,
      state: this.labelState,
      dim: this.dimNow,
      obstacles: this.obstacles,
      tip: this.tip,
      cut: this.cutNow,
      zoom,
      axis: {
        cursor: this.reveal ? null : this.cursor,
        brush: this.brush ? { a: v.sy(this.brush.wy), b: this.brush.sy } : null,
        region: this.region,
        yearCounts: this.meta.yearCounts,
        lastYear: this.meta.lastYear,
      },
      markers: this.selected || sh ? [] : this.markers.map((m, i) => ({ n: i + 1, sx: v.sx(this.fx(m.wx, m.wy)), sy: v.sy(m.wy), cites: m.cites, wy: m.wy })).filter((m) => m.wy <= this.cutNow),
    });
    if (labelsAnimating) again = true;
    if (again || this.store.pending) {
      this.settled = false;
      this.invalidate();
    } else {
      // everything on screen has loaded: refresh the "what am I looking at" summary
      if (!this.settled) {
        this.settled = true;
        this.scheduleViewEvent();
      }
    }
  }

  // ---- "what am I looking at" -------------------------------------------------
  private scheduleViewEvent() {
    clearTimeout(this.viewTimer);
    if (!this.dead) this.viewTimer = window.setTimeout(() => this.emitView(), 140);
  }

  private emitView() {
    const v = this.view;
    const top: { t: Tile; i: number }[] = [];
    let shown = 0;
    const field = this.lens === "field";
    let unseen = 0; // papers of the drawn tiles without a dot: filtered out, too small to read, or in a level still fading in
    let deepest = 0;
    for (const it of this.drawList) {
      const t = it.tile;
      deepest = Math.max(deepest, t.level);
      const solid = it.alpha >= 0.5;
      let taken = 0;
      for (let i = 0; i < t.n; i++) {
        const sy = v.sy(t.y[i] / 4294967296);
        if (sy < 0 || sy > v.h) continue;
        // a field that is switched off has closed up: its papers are not in the view at all
        if (field && !((this.opts.mask >> this.areaSlot[t.area[i]]) & 1)) continue;
        const sx = v.sx(this.tx(t, i));
        if (sx < v.inset.l || sx > v.w - v.inset.r) continue;
        if (!solid || !this.visible(t, i) || this.masked(sx, sy)) {
          unseen++;
          continue;
        }
        shown++;
        if (taken < 40) {
          top.push({ t, i });
          taken++;
        }
      }
    }
    // Everything else in view lies in tiles beneath the deepest level drawn.
    // The index says how many papers each of those stands for; a tile partly
    // in view counts for the part of it that is.
    let hidden: number | null = null;
    const st = this.store;
    if (st.counted && !this.shift) {
      let deep = 0;
      const L = deepest + 1;
      if (L <= st.maxLevel) {
        const n = Math.pow(2, L);
        const xa = v.wx(v.inset.l);
        const xb = v.wx(v.w - v.inset.r);
        const ya = Math.min(v.wy(0), v.wy(v.h));
        const yb = Math.max(v.wy(0), v.wy(v.h));
        // tiles are cut where papers are stored; the view is in drawn positions
        const [sa, sb] = field ? this.warp.source(xa, xb, ya, yb) : [xa, xb];
        const x0 = Math.max(0, Math.floor(sa * n));
        const x1 = Math.min(n - 1, Math.floor(sb * n));
        const y0 = Math.max(0, Math.floor(ya * n));
        const y1 = Math.min(n - 1, Math.floor(yb * n));
        for (let tx = x0; tx <= x1; tx++) {
          for (let ty = y0; ty <= y1; ty++) {
            const under = st.papersUnder(L, tx, ty);
            if (!under) continue;
            const fy = Math.min(yb * n, ty + 1) - Math.max(ya * n, ty);
            // how much of the tile's width is in view, as drawn half way up it
            const da = this.fx(tx / n, (ty + 0.5) / n);
            const db = this.fx((tx + 1) / n, (ty + 0.5) / n);
            const fx = db - da > 1e-12 ? (Math.min(xb, db) - Math.max(xa, da)) / (db - da) : 0;
            if (fx > 0 && fy > 0) deep += under * fx * fy;
          }
        }
      }
      hidden = unseen + Math.round(deep);
    }
    top.sort((a, b) => b.t.cites[b.i] - a.t.cites[a.i]);
    const b = v.bounds();
    this.events.view({
      top: top.slice(0, 40).map((x) => this.makeHit(x.t, x.i)),
      yearLo: v.year(Math.max(0, b.y0)),
      yearHi: v.year(Math.min(1, b.y1)),
      shown,
      hidden,
      zoom: v.zoom(),
    });
  }
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
/**
 * One set of papers handing over to another while both travel (an arrangement
 * change), t from 0 to 1: the arriving set
 * comes in fully before the leaving one starts to go, so a paper that is in
 * both never looks fainter on the way; the halos, which add up, are shared
 * out so that their sum stays what one set gives.
 */
function handOver(t: number): [{ alpha: number; glow: number }, { alpha: number; glow: number }] {
  const come = Math.min(1, 2 * t);
  const out = Math.min(1, 2 - 2 * t);
  return [
    { alpha: out, glow: out > 0 ? (1 - t) / out : 0 },
    { alpha: come, glow: come > 0 ? t / come : 0 },
  ];
}


const ROWS_A = new Float32Array(CUT_N);
const ROWS_B = new Float32Array(CUT_N);
