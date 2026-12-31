// App state, shared by the UI components and the map.
import { computed, signal } from "@preact/signals";
import type { Bands, Brief, Lineage, MapInfo, Meta, PaperDetail } from "./api";
import type { Hit, PapersMap } from "./map/map";
import type { LensId } from "./map/lens";
import { STYLE_IDS, type MapStyle } from "./map/styles";
import { type ColorMode, type ThemeName } from "./map/theme";

/** which map is asked for (null: the server's default); the page loads it when this changes */
export const mapName = signal<string | null>(new URLSearchParams(location.search).get("map"));
export const meta = signal<Meta | null>(null);
export const bands = signal<Bands | null>(null);
export const map = signal<PapersMap | null>(null);
export const fatal = signal<string | null>(null);
export const maps = signal<MapInfo[]>([]);

export const theme = signal<ThemeName>((document.documentElement.dataset.theme as ThemeName) ?? "dark");
const initialStyle = new URLSearchParams(location.hash.slice(1)).get("style") ?? "original";
export const mapStyle = signal<MapStyle>(STYLE_IDS.find((s) => s === initialStyle) ?? "original");
export const previewStyle = signal<MapStyle | null>(null);
export const activeStyle = computed(() => previewStyle.value ?? mapStyle.value);
export const flow = signal(!matchMedia("(prefers-reduced-motion: reduce)").matches);
export const mode = signal<ColorMode>("area");
/** how the map is arranged left to right: by field, or by one of the lenses */
export const lens = signal<LensId>("field");
export const mask = signal(255);
export const showEdges = signal(true);
export const showLabels = signal(true);
export const showNames = signal(true);

export const hover = signal<Hit | null>(null);
export const selectedPid = signal<number | null>(null);
export const openConvPid = signal<number | null>(null);
export const detail = signal<PaperDetail | null>(null);
export const detailLoading = signal(false);
export const discoverOpen = signal(false);
export const appView = signal<"map" | "ask">("map");
export const askTab = signal<"explore" | "history">("explore");
export const activeChatId = signal<string | null>(null);
export const drawerPid = signal<number | null>(null);
export const touched = signal(false);
/** the "last N years" preset in force, until the reader moves the map themselves */
export const range = signal<number | null>(null);
export const guide = signal<"closed" | "hover" | "focus" | "pinned">("closed");
/** bumped when the window is resized, for layout that depends on its size */
export const winTick = signal(0);
/** show the selected paper's lineage (ancestors and descendants) instead of its direct citations */
export const lineageMode = signal(false);
export const lineage = signal<{ pid: number; data: Lineage } | null>(null);
export const viewInfo = signal<{ top: Hit[]; yearLo: number; yearHi: number; shown: number; hidden: number | null; zoom: number } | null>(null);

/** area id -> colour slot (0..7) */
export const areaSlot = computed(() => {
  const m = meta.value;
  const out: number[] = [];
  if (!m) return out;
  const slotOf = new Map(m.groups.map((g) => [g.id, g.slot]));
  for (const a of m.areas) out[a.id] = slotOf.get(a.group) ?? 7;
  return out;
});
export const areaName = (id: number) => meta.value?.areas.find((a) => a.id === id)?.name ?? "";
export const slotColor = (slot: number) => `var(--s${slot + 1})`;
export const areaColor = (id: number) => slotColor(areaSlot.value[id] ?? 7);

export type Target = Pick<Brief, "pid" | "x" | "y" | "lvl">;
