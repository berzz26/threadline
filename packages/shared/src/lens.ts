// Arrangements of the map ("lenses"). Time is always the vertical axis; a lens
// decides what left-to-right means. "field" is the main map, laid out by the
// pipeline. The others are pure functions of numbers every paper carries, so
// the browser, the server and the shaders can all compute them: keep this file
// in step with pipeline/lenses.py and the GLSL in renderer.ts.

export type LensId = "field" | "cites" | "now" | "life";
export const LENS_IDS: LensId[] = ["field", "cites", "now", "life"];

/** What the pipeline recorded about a baked lens (meta.json "lenses"). */
export interface LensCfg {
  max: number;
  maxLevel: number;
  /** tiles fill from the right, and rows are drawn only as far left as they are complete */
  masked: boolean;
  /** the stretch of the width the opening view shows */
  home: [number, number];
}

export const LENS_L = 0.02;
export const LENS_R = 0.96;
export const LIFE_GUTTER = 0.035;
export const LIFE_START = 0.06;

/** Deterministic 0..1 per paper: spreads papers that share an integer value. */
export const jitter = (pid: number) => (Math.imul(pid, 0x9e3779b1) >>> 8) / 16777216;

export interface LensPaper {
  pid: number;
  cites: number;
  /** years to half of all citations; 255 = never cited */
  half: number;
  /** share of citations from the last three years, 0..255 */
  recent: number;
  year: number;
}

/**
 * World x of a paper in a lens (not "field": that one is stored). `now` is the
 * year after the data ends, so `now - year` is the paper's age counting its
 * first year.
 */
export function lensX(id: LensId, max: number, now: number, p: LensPaper) {
  const j = jitter(p.pid);
  let u = 0;
  if (id === "cites") u = Math.log10(p.cites + 1 + j) / max;
  else if (id === "now") u = Math.log10((p.cites * p.recent) / 255 + 1 + j) / max;
  else if (id === "life") {
    // tiles carry the year in one byte from 1900; use it the same way everywhere
    const life = Math.max(1, now - Math.min(2155, Math.max(1900, p.year)));
    u = p.half === 255 ? LIFE_GUTTER * j : LIFE_START + (1 - LIFE_START) * Math.min(1, (p.half + j) / life);
  }
  return Math.min(1 - 1e-12, Math.max(0, LENS_L + (LENS_R - LENS_L) * u));
}

/** The value a world x stands for: citations (cites, now), or a share of the paper's life, 0..1 (life). */
export function lensValue(id: LensId, max: number, x: number) {
  const u = (x - LENS_L) / (LENS_R - LENS_L);
  if (id === "life") return Math.min(1, Math.max(0, (u - LIFE_START) / (1 - LIFE_START)));
  return Math.pow(10, u * max) - 1;
}

/** World x of a value (the inverse of lensValue). */
export function lensAt(id: LensId, max: number, value: number) {
  const u = id === "life" ? LIFE_START + (1 - LIFE_START) * Math.min(1, Math.max(0, value)) : Math.log10(Math.max(value, 0) + 1) / max;
  return LENS_L + (LENS_R - LENS_L) * u;
}

/** Shader id of each lens (0 means: use the position stored in the tile). */
export const LENS_CODE: Record<LensId, number> = { field: 0, cites: 1, now: 2, life: 3 };
