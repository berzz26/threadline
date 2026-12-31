// The one face everything is set in, for the canvas layers (the same stack as
// the CSS token --font). Titles, labels and numbers differ in weight, size and
// case, never in family.
export const FONT = `"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif`;

/**
 * Canvas text is drawn with whatever is loaded at that moment, and nothing
 * asks for a web font until some text uses it: request the weights the map
 * draws with, and call back when they are in so it can redraw.
 */
export function loadMapFonts(done: () => void, extra: string[] = []) {
  if (typeof document === "undefined" || !document.fonts?.load) return;
  const faces = [`400 11px ${FONT}`, `500 11px ${FONT}`, `600 11px ${FONT}`, ...extra];
  Promise.all(faces.map((f) => document.fonts.load(f).catch(() => []))).then(done, done);
}
