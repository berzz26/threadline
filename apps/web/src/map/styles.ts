// Keep the original key for links, independently of the name in the picker.
export const STYLES = {
  original: { label: "Atlas" },
  tide: { label: "Tide", halo: 0, links: 0.88 },
} as const;

export type MapStyle = keyof typeof STYLES;
export const STYLE_IDS = Object.keys(STYLES) as MapStyle[];
export const STYLE_OPTIONS = STYLE_IDS.map((value) => ({ value, label: STYLES[value].label }));
