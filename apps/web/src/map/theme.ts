// The theme sets the ground, type, and numeric scales. The map style
// controls how the same research-area colours are painted.
import { FONT } from "./fonts";
import { STYLES, type MapStyle } from "./styles";

export type ThemeName = "dark" | "light";
/** How the text on the map is set. */
export interface TypeSpec {
  /** paper titles: [the top three, the rest] */
  title: [string, string];
  titleSize: [number, number];
  stream: string;
  streamSpacing: number;
  topic: string;
  topicSpacing: number;
}

export interface Theme {
  name: ThemeName;
  style: MapStyle;
  surface: string; // the ground the map is drawn on, the same stock as the bar above it; also the ring between overlapping dots
  panel: string;
  ink: string;
  ink2: string;
  ink3: string;
  grid: string;
  axis: string;
  slots: readonly string[]; // 8 categorical hues
  /** seven stops, low -> high, for each mode where colour is a number */
  ramps: Record<Exclude<ColorMode, "area">, string[]>;
  muted: string; // dots with no value in a sequential mode
  /** 1: light adds up where marks overlap (a dark surface); 0: marks are ink on paper */
  glow: number;
  /** how much light comes off papers that are in use (0 = none) */
  halo: number;
  /** citation links: share of additive light (ambient, highlighted), and their strength */
  link: { add: number; addHi: number; alpha: number };
  type: TypeSpec;
  /** the interface around the map: the corner radius of panels */
  ui: { radius: number };
}

const BLUE = ["#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac", "#0e3d7e"];

/** Two hues meeting at a neutral: seven stops from `a` through `mid` to `b`. */
function diverging(a: string, mid: string, b: string) {
  const mix = (x: string, y: string, t: number) => {
    const p = rgb(x);
    const q = rgb(y);
    return "#" + p.map((v, i) => Math.round((v + (q[i] - v) * t) * 255).toString(16).padStart(2, "0")).join("");
  };
  return [a, mix(a, mid, 1 / 3), mix(a, mid, 2 / 3), mid, mix(mid, b, 1 / 3), mix(mid, b, 2 / 3), b];
}

// One palette for the legend, papers, citation lines and streams, in slot order.
const AREA_SLOTS = ["#536fd6", "#1dac96", "#ee754e", "#d95287", "#29aedb", "#f1ae42", "#8dbb53", "#9469db"] as const;

type Base = Pick<Theme, "name" | "style" | "ramps" | "glow">;
const DARK: Base = {
  name: "dark",
  style: "original",
  ramps: {
    // polarity around the typical paper: warm = burst, neutral = typical, cool = long life
    halflife: diverging("#ee6660", "#5e5e5e", "#6aabf1"),
    // one hue each; on a dark surface "little" recedes toward the dark, but stops
    // at a step that is still clearly a dot against the background
    recent: ["#1757ac", "#1b64be", "#257de0", "#338ced", "#6aabf1", "#9dc8f7", "#cce3fd"],
    pace: ["#8a3c16", "#ab4a1b", "#c9561d", "#e76624", "#f08a55", "#f6ae8a", "#fbd3be"],
  },
  glow: 1,
};
const LIGHT: Base = {
  name: "light",
  style: "original",
  ramps: {
    halflife: diverging("#dd4544", "#c2bdb1", "#1b64be"),
    recent: BLUE,
    pace: ["#fbd3be", "#f6ae8a", "#f08a55", "#f47230", "#c9561d", "#a34518", "#7a3413"],
  },
  glow: 0,
};

const TYPE: TypeSpec = {
  title: [`600 14.5px ${FONT}`, `500 12.5px ${FONT}`],
  titleSize: [14.5, 12.5],
  stream: `600 11px ${FONT}`,
  streamSpacing: 2.2,
  topic: `500 10.5px ${FONT}`,
  topicSpacing: 1.4,
};

/** [surface, panel, ink, ink2, ink3, grid, axis, muted] */
type Inks = [string, string, string, string, string, string, string, string];
const mk = (base: Base, c: Inks, rest: Pick<Theme, "halo" | "link" | "ui">): Theme => ({
  ...base,
  slots: AREA_SLOTS,
  surface: c[0], panel: c[1], ink: c[2], ink2: c[3], ink3: c[4], grid: c[5], axis: c[6], muted: c[7],
  type: TYPE,
  ...rest,
});

const UI = { radius: 14 };

const THEMES: Record<ThemeName, Theme> = {
  // neutral greys: the dark theme takes no tint of its own, so the only colour on it is data
  dark: mk(DARK, ["#181818", "#181818", "#eeeeee", "#a0a0a0", "#6b6b6b", "#202020", "#474747", "#383838"], {
    halo: 1, link: { add: 0.18, addHi: 0.5, alpha: 1 }, ui: UI,
  }),
  light: mk(LIGHT, ["#fafafa", "#fafafa", "#1c1c1c", "#656565", "#939393", "#e1e1e1", "#bebebe", "#d2d2d2"], {
    halo: 0, link: { add: 0, addHi: 0, alpha: 1 }, ui: UI,
  }),
};

export function themeOf(name: ThemeName, style: MapStyle = "original"): Theme {
  const base = THEMES[name];
  if (style === "original") return base;
  const art = STYLES[style];
  return {
    ...base, style,
    halo: art.halo * base.halo, link: { ...base.link, alpha: art.links },
  };
}

/** The interface tokens (see styles.css) that follow from a theme, as CSS custom properties. */
export function themeTokens(th: Theme): Record<string, string> {
  const dark = th.name === "dark";
  return {
    ...Object.fromEntries(th.slots.map((color, i) => [`--s${i + 1}`, color])),
    "--panel": rgba(th.panel, dark ? 0.86 : 0.9),
    "--panel-solid": th.panel,
    "--ink": th.ink,
    "--ink-2": th.ink2,
    "--ink-3": th.ink3,
    "--grid": th.grid,
    "--raise": rgba(th.ink, dark ? 0.07 : 0.055),
    "--raise-2": rgba(th.ink, dark ? 0.12 : 0.1),
    "--line": rgba(th.ink, dark ? 0.12 : 0.13),
    "--line-2": rgba(th.ink, dark ? 0.2 : 0.22),
    "--shadow": dark ? "0 10px 40px rgba(0,0,0,0.55), 0 2px 8px rgba(0,0,0,0.35)" : `0 10px 40px ${rgba(th.ink, 0.13)}, 0 2px 8px ${rgba(th.ink, 0.08)}`,
    "--radius": th.ui.radius + "px",
  };
}

export function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgba(hex: string, a: number) {
  const [r, g, b] = rgb(hex);
  return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
}

export type ColorMode = "area" | "halflife" | "recent" | "pace";

/** How each colour mode reads a paper; shared by the legend and the tooltips. */
export const MODES: Record<ColorMode, { label: string; hint: string; lo: string; mid: string; hi: string }> = {
  area: { label: "Colour: research area", hint: "Colour shows which part of the field a paper belongs to.", lo: "", mid: "", hi: "" },
  halflife: {
    label: "Colour: burst or long life",
    hint: "Where in a paper's life its citations came. Warm: most arrived early, then it faded. Grey: typical. Cool: they kept arriving late into its life.",
    lo: "burst",
    mid: "",
    hi: "long life",
  },
  recent: {
    label: "Colour: still cited today",
    hint: "Share of a paper's citations that arrived in the last three years. A bright dot far down the map is an old paper still in active use.",
    lo: "0%",
    mid: "cited in the last 3 years",
    hi: "60%",
  },
  pace: {
    label: "Colour: citations per year",
    hint: "Average citations per year since publication, so recent papers can be compared with old ones.",
    lo: "3",
    mid: "citations a year",
    hi: "3K",
  },
};
