// Things the UI can ask for, kept out of the components.
import { api, setApiLens, setMapName } from "./api";
import { LENS_IDS, type LensId } from "./map/lens";
import type { MapStyle } from "./map/styles";
import { themeOf, themeTokens, type ColorMode } from "./map/theme";
import * as S from "./state";

let pending: AbortController | null = null;

/** Select a paper: load its details, highlight its citations, optionally fly to it. */
export async function select(pid: number | null, opts: { fly?: boolean } = {}) {
  const m = S.map.value;
  if (pid !== null && pid === S.selectedPid.value) {
    // already selected (and maybe still loading): do not restart it
    if (opts.fly && S.detail.value?.paper.pid === pid) fly(S.detail.value.paper);
    return;
  }
  pending?.abort();
  if (pid === null) {
    S.selectedPid.value = null;
    S.openConvPid.value = null;
    S.detail.value = null;
    S.detailLoading.value = false;
    m?.setSelection(null);
    syncUrl();
    return;
  }
  if (S.openConvPid.value !== null) S.openConvPid.value = pid;
  S.selectedPid.value = pid;
  S.touched.value = true;
  S.detailLoading.value = true;
  pending = new AbortController();
  try {
    const d = await api.paper(pid, pending.signal);
    if (S.selectedPid.value !== pid) return;
    S.detail.value = d;
    S.detailLoading.value = false;
    m?.setSelection(d);
    if (S.lineageMode.value) showLinks(true);
    if (opts.fly) fly(d.paper);
    // picked on the map itself: if the panel that just opened covers it, slide it clear (and otherwise leave the map be)
    else if (!S.lineageMode.value) setTimeout(() => S.selectedPid.value === pid && m?.ensureVisible(d.paper.x, d.paper.y), 60);
    syncUrl();
  } catch (e) {
    if ((e as Error).name === "AbortError") return;
    S.detailLoading.value = false;
    S.selectedPid.value = null;
    S.detail.value = null;
    m?.setSelection(null);
  }
}

// A colour choice opens the corresponding arrangement. The top row can then
// change the horizontal axis independently, until the user returns to the field.
const MODE_LENS: Record<ColorMode, LensId> = {
  area: "field",
  halflife: "life",
  recent: "now",
  pace: "cites",
};

export function setColorMode(mode: ColorMode) {
  S.mode.value = mode;
  return setLens(MODE_LENS[mode]);
}

/**
 * Rearrange the map (see map/lens.ts). A selected paper and its links move
 * with everything else, so their places in the new arrangement are fetched first.
 */
export async function setLens(id: LensId) {
  const m = S.map.value;
  if (id === "field") S.mode.value = "area";
  if (!m || !m.hasLens(id) || (id === S.lens.value && id === m.currentLens)) return;
  S.lens.value = id;
  setApiLens(id);
  syncUrl();
  const pid = S.selectedPid.value;
  if (pid === null) return m.setLens(id);
  pending?.abort();
  pending = new AbortController();
  try {
    const d = await api.paper(pid, pending.signal);
    if (S.map.value !== m || S.lens.value !== id) return;
    if (S.selectedPid.value !== pid) return m.setLens(id);
    m.setLens(id, d.paper);
    S.detail.value = d;
    S.detailLoading.value = false;
    m.setSelection(d);
    if (S.lineageMode.value) showLinks(true, false);
  } catch {
    // Closing the panel cancels the paper fetch, but the arrangement still
    // belongs to the map. Only a newer choice or map should supersede it.
    if (S.map.value === m && S.lens.value === id) m.setLens(id);
  }
}

/** Switch the map between the selected paper's direct citations and its lineage. */
export async function showLinks(lineage: boolean, frame = true) {
  S.lineageMode.value = lineage;
  const d = S.detail.value;
  const m = S.map.value;
  if (!d || !m) return;
  if (!lineage) return m.setSelection(d);
  try {
    const l = await api.lineage(d.paper.pid);
    if (S.detail.value === d && S.lineageMode.value) {
      S.lineage.value = { pid: d.paper.pid, data: l };
      m.setSelection(d, l);
      if (frame) m.showAll([d.paper, ...l.items]);
    }
  } catch {
    // could not load it: fall back to the plain citations rather than a spinner that never ends
    if (S.detail.value === d) {
      S.lineageMode.value = false;
      m.setSelection(d);
    }
  }
}

/**
 * How much of the map the floating panel stands over, when one is open: px
 * from the right, or from the bottom where it is a sheet (a phone). The map
 * uses it to bring a paper clear of the panel. Follows .pane in styles.css,
 * and is worked out from the state rather than measured, because it is wanted
 * in the same tick that opens the panel.
 */
export function paneCover(w: number, h: number) {
  if (S.selectedPid.value === null && !S.discoverOpen.value) return { r: 0, b: 0 };
  if (window.innerWidth <= 760) return { r: 0, b: Math.round(h * 0.46) + 16 };
  return { r: Math.min(385, w - 24) + 24, b: 0 };
}

export function fly(p: { x: number; y: number; lvl: number }) {
  S.map.value?.flyTo(p.x, p.y, p.lvl);
}

// ---- shareable URL: #v=x,y,zoom,ratio&p=pid&c=mode&g=mask ----
let urlTimer = 0;
/**
 * Open another map in place: the page and the bar stay, the map and what
 * belongs to it (the area tabs, the lists, a chosen paper) are replaced.
 */
export function switchMap(name: string) {
  if (name === (S.mapName.value ?? S.meta.value?.name)) return;
  clearTimeout(urlTimer);
  setMapName(name);
  history.replaceState(null, "", `${location.pathname}?map=${name}`);
  S.mapName.value = name;
}

export function syncUrl() {
  clearTimeout(urlTimer);
  urlTimer = window.setTimeout(() => {
    const m = S.map.value;
    if (!m) return;
    const s = m.getState();
    const parts = [`v=${s.x.toFixed(6)},${s.y.toFixed(6)},${s.k.toPrecision(6)},${s.r.toPrecision(5)}`];
    if (S.selectedPid.value !== null) parts.push(`p=${S.selectedPid.value}`);
    // Keep the chosen style explicit so both Atlas and Tide links round-trip.
    if (S.lens.value !== "field") parts.push(`a=${S.lens.value}`);
    parts.push(`style=${S.mapStyle.value}`);
    if (S.mode.value !== "area") parts.push(`c=${S.mode.value}`);
    if (S.mask.value !== 255) parts.push(`g=${S.mask.value}`);
    if (!S.showEdges.value) parts.push("l=0");
    if (!S.showLabels.value) parts.push("t=0");
    if (!S.showNames.value) parts.push("n=0");
    if (S.appView.value === "ask") parts.push("view=ask");
    if (S.appView.value === "ask" && S.activeChatId.value) parts.push(`chat=${encodeURIComponent(S.activeChatId.value)}`);
    history.replaceState(null, "", location.pathname + location.search + "#" + parts.join("&"));
  }, 300);
}

export function readUrl() {
  const h = new URLSearchParams(location.hash.slice(1));
  const v = h.get("v")?.split(",").map(Number);
  const p = h.get("p");
  const int = (k: string) => (/^\d{1,6}$/.test(h.get(k) ?? "") ? Number(h.get(k)) : null);
  const c = h.get("c");
  const mode: ColorMode = c === "halflife" || c === "recent" || c === "pace" ? c : "area";
  const lens = LENS_IDS.find((l) => l === h.get("a")) ?? MODE_LENS[mode];
  return {
    // a camera that would not show anything is ignored rather than obeyed
    view:
      v && v.length === 4 && v.every(Number.isFinite) && v[0] > -0.5 && v[0] < 1.5 && v[1] > -0.5 && v[1] < 1.5 && v[2] > 0.01 && v[2] < 1e6 && v[3] >= 0.05 && v[3] <= 40
        ? { x: v[0], y: v[1], k: v[2], r: v[3] }
        : null,
    pid: p !== null && /^\d+$/.test(p) ? Number(p) : null,
    mode,
    lens: lens === "field" ? null : lens,
    mask: int("g"),
    edges: h.get("l") !== "0",
    labels: h.get("t") !== "0",
    names: h.get("n") !== "0",
    screen: h.get("view") === "ask" ? ("ask" as const) : ("map" as const),
    chat: h.get("chat") || null,
  };
}

export function showTraceOnMap(sources: { pid: number; x: number; y: number; cites: number; title: string }[]) {
  S.appView.value = "map";
  S.discoverOpen.value = false;
  syncUrl();
  const m = S.map.value;
  if (!m || !sources.length) return;
  m.setMarkers(sources.map((s) => ({ pid: s.pid, x: s.x, y: s.y, cites: s.cites, title: s.title })));
  setTimeout(() => {
    m.showAll(sources.map((s) => ({ x: s.x, y: s.y })));
  }, 60);
}

/**
 * The interface follows the map: its panel colours, title face and corner
 * radius are derived from the map's theme and set as CSS custom properties
 * (styles.css carries the same values for the first paint).
 */
export function applyTokens() {
  const root = document.documentElement;
  const theme = themeOf(S.theme.value, S.activeStyle.value);
  root.dataset.style = theme.style;
  for (const [k, v] of Object.entries(themeTokens(theme))) root.style.setProperty(k, v);
  S.map.value?.setTheme(theme);
}

export function previewStyle(style: MapStyle | null) {
  S.previewStyle.value = style;
}

export function setStyle(style: MapStyle) {
  S.mapStyle.value = style;
  if (style === "tide") void setColorMode("area");
  syncUrl();
}

export function setTheme(t: "dark" | "light") {
  S.theme.value = t;
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem("papers.theme", t);
  } catch {}
}
