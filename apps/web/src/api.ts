// Types and fetch helpers for the server API (server/index.ts).
import type { LensCfg, LensId } from "./map/lens";

export interface Meta {
  name: string;
  label: string;
  /** its one-word name in the menu of maps (pipeline/names.py) */
  short?: string;
  papers: number;
  edges: number;
  citations: number;
  y0: number;
  y1: number;
  t0: number;
  tileK: number;
  maxLevel: number;
  lastYear: number;
  source: string;
  built: string;
  groups: { id: number; key: string; name: string; slot: number }[];
  areas: { id: number; key: string; name: string; group: number }[];
  yearCounts: number[];
  /** citations of the most cited paper in each equal slice of world y, 0..1 (pipeline/timetop.py) */
  timeTop?: number[];
  /** other arrangements baked for this map (pipeline/lenses.py) */
  lenses?: Partial<Record<LensId, LensCfg>>;
}

export interface Band {
  id: number;
  name: string;
  lo: number[];
  hi: number[];
  papers: number;
}
export interface Bands {
  years: number[];
  groups: { id: number; key: string; name: string; slot: number }[];
  areas: (Band & { key: string; short: string; group: number; slot: number; rank: number })[];
  topics: (Band & { area: number })[];
}

export interface Brief {
  pid: number;
  title: string;
  byline: string;
  n_authors: number;
  venue: string | null;
  year: number;
  cites: number;
  area: number;
  x: number;
  y: number;
  lvl: number;
  half: number;
  recent: number;
}

export interface Points {
  pid: number[];
  x: number[];
  y: number[];
  c: number[];
  a: number[];
  h: number[];
  r: number[];
  t: number[];
}

export interface PaperDetail {
  paper: {
    pid: number;
    oa: number;
    doi: string | null;
    /** Best open copy or another source for the paper. Older maps can omit it. */
    location?: { url: string; is_open: 0 | 1 } | null;
    title: string;
    authors: string[];
    n_authors: number;
    venue: string | null;
    year: number;
    date: string | null;
    type: string;
    topic: number;
    topic_name: string | null;
    area: number;
    cites: number;
    n_refs: number;
    fwci: number | null;
    year_listed: number | null;
    adopted: number;
    x: number;
    y: number;
    lvl: number;
    half: number;
    recent: number;
    peak: number;
  };
  hist: { year: number[]; n: number[] };
  refs: { total: number; points: Points; items: Brief[] };
  cited: { total: number; points: Points; items: Brief[] };
}

export interface Lineage {
  points: Points;
  items: Brief[];
  /** [citing pid, cited pid] */
  edges: [number, number][];
}

/** Which map this page shows: ?map=<name>, or the server's default. */
const MAP = new URLSearchParams(location.search).get("map");
export let MAP_NAME = MAP && /^[a-z0-9_-]{1,40}$/.test(MAP) ? MAP : null;
/** URL prefix of the current map's API and tiles. */
export let BASE = MAP_NAME ? `/m/${MAP_NAME}` : "";
/** Point the API at another map (the page stays; see switchMap in actions.ts). */
export function setMapName(name: string) {
  MAP_NAME = name;
  BASE = `/m/${name}`;
}

/** Positions in every answer are those of the arrangement in force (see map/lens.ts). */
let lens: LensId = "field";
export const setApiLens = (id: LensId) => (lens = id);
const PLACELESS = /^\/api\/(maps|meta|bands|hist)\b/;

async function get<T>(url: string, signal?: AbortSignal): Promise<T> {
  if (lens !== "field" && !PLACELESS.test(url)) url += (url.includes("?") ? "&" : "?") + "lens=" + lens;
  const r = await fetch(url.startsWith("/api/maps") ? url : BASE + url, { signal });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

export interface MapInfo {
  name: string;
  label: string;
  /** its one-word name in the menu of maps (pipeline/names.py) */
  short?: string;
  papers: number;
}

/** The papers at the far ends of a hover sketch: position, citations, area, half-life, recent share, year. */
export interface PeekSet {
  x: number[];
  y: number[];
  c: number[];
  a: number[];
  h: number[];
  r: number[];
  t: number[];
}

/** Where papers sit in the field arrangement (world x), for a list of paper ids. */
async function fieldX(pids: Uint32Array): Promise<Float32Array> {
  const r = await fetch(BASE + "/api/fieldx", { method: "POST", body: pids.slice().buffer });
  if (!r.ok) throw new Error(`fieldx: ${r.status}`);
  return new Float32Array(await r.arrayBuffer());
}

export const api = {
  fieldX,
  maps: () => get<{ default: string; maps: MapInfo[] }>("/api/maps"),
  meta: () => get<Meta>("/api/meta"),
  bands: () => get<Bands>("/api/bands"),
  search: (q: string, signal?: AbortSignal) =>
    get<{ results: Brief[] }>(`/api/search?q=${encodeURIComponent(q)}&limit=10`, signal).then((r) => r.results),
  paper: (pid: number, signal?: AbortSignal) => get<PaperDetail>(`/api/paper/${pid}`, signal),
  lineage: (pid: number, signal?: AbortSignal) => get<Lineage>(`/api/paper/${pid}/lineage`, signal),
  peek: (pid: number) => get<{ refs: PeekSet; cited: PeekSet }>(`/api/paper/${pid}/peek`),
  /** citation histories: pid -> [firstYear, n, n, ...] */
  hist: (pids: number[]) => get<Record<string, number[]>>(`/api/hist?pids=${pids.join(",")}`),
  neighbors: (pid: number, dir: "refs" | "cited", offset: number, limit = 30) =>
    get<{ total: number; offset: number; items: Brief[] }>(`/api/paper/${pid}/${dir}?offset=${offset}&limit=${limit}`),
};

export type ListKind = "top" | "hot" | "enduring" | "classic" | "flash";
export interface Lists {
  kinds: Record<ListKind, { title: string; blurb: string }>;
  kind: ListKind;
  items: Brief[];
}
export const lists = (kind: ListKind, group: number | null, signal?: AbortSignal) =>
  get<Lists>(`/api/lists?kind=${kind}${group === null ? "" : `&group=${group}`}&limit=40`, signal);

export const fmt = {
  int: (n: number) => n.toLocaleString("en-US"),
  compact(n: number) {
    if (n < 1000) return String(n);
    if (n < 10_000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
    if (n < 1_000_000) return Math.round(n / 1000) + "K";
    return (n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, "") + "M";
  },
};
