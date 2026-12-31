// The interface speaks in icons wherever a picture is clearer than a word;
// every icon button also carries a tooltip (data-tip) and an aria-label.
import type { JSX } from "preact";

const PATHS: Record<string, JSX.Element> = {
  // colour modes
  area: (
    <>
      <circle cx="5" cy="5.6" r="2.6" />
      <circle cx="11.6" cy="6.6" r="1.9" />
      <circle cx="7.8" cy="12" r="2.1" />
    </>
  ),
  halflife: <path d="M1.8 13c1.3 0 1.7-9.6 3.1-9.6S6.5 9.900 8.300 11.300c1.500 1.100 3.700 1.500 5.900 1.600" />,
  recent: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.600V8l2.300 1.500" />
    </>
  ),
  pace: (
    <>
      <path d="M3 12.200a6 6 0 1 1 10 0" />
      <path d="M8 9.200l2.700-3.400" />
    </>
  ),
  // arrangements: by field, by citations, by recent citations, by lifespan
  field: <path d="M3.300 2.500c0 3.600 1.900 4.600 1.900 11M8.200 2.500c0 4-1.300 6.400-.4 11M12.700 2.500c0 3.600-1.600 6.200.2 11" />,
  cites: <path d="M2.500 4h3.500M2.500 8h7M2.500 12h11" />,
  now: <path d="M1.500 8.500h2.800l1.900-5 3.200 9.500 1.900-4.500h3.200" />,
  life: <path d="M4 2.500h8M4 13.500h8M4.800 2.500c0 4 6.400 3.500 6.400 11M11.200 2.500c0 4-6.400 3.500-6.400 11" />,
  // what is drawn
  links: (
    <>
      <circle cx="4" cy="12.200" r="1.700" />
      <circle cx="12" cy="3.800" r="1.700" />
      <path d="M4 10.500C4 6 12 10 12 5.500" />
    </>
  ),
  titles: <path d="M3.500 5.200V3.500h9v1.700M8 3.500v9M6.300 12.500h3.400" />,
  // field names: the edges of a stream, and the name standing upright in it
  names: <path d="M2.800 2.500c0 4 1.400 6 .6 11M13.200 2.500c0 4-1.400 6-.6 11M6.300 11.500l1.700-6.800 1.700 6.800M6.900 9.200h2.200" />,
  reset: <path d="M3.200 8a4.800 4.800 0 1 0 1.500-3.500M3 2.800v2.900h2.900" />,
  // map styles
  original: <path d="M1.5 4.2 6 2l4 2 4.5-2v9.8L10 14l-4-2-4.5 2zM6 2v10m4-8v10" />,
  tide: <path d="M1.5 4.5Q4.75 2 8 4.5t6.5 0M1.5 8Q4.75 5.5 8 8t6.5 0M1.5 11.5Q4.75 9 8 11.5t6.5 0" />,
  // general
  pause: <path d="M5.5 3.7v8.6M10.5 3.7v8.6" stroke-width="2.25" />,
  play: <path d="M4.8 3.1 12.4 8l-7.6 4.9Z" fill="currentColor" stroke-width="1.1" />,
  down: <path d="M3.500 6l4.500 4.500L12.500 6" />,
  close: <path d="M3.500 3.500l9 9M12.500 3.500l-9 9" />,
  check: <path d="M3.200 8.400l3.100 3.100 6.500-7" />,
  search: (
    <>
      <circle cx="7" cy="7" r="4.600" />
      <path d="M10.600 10.600L14 14" />
    </>
  ),
  discover: (
    <>
      <circle cx="8" cy="8" r="6.200" />
      <path d="M10.600 5.400L9.200 9.200 5.400 10.600 6.800 6.800z" />
    </>
  ),
  sun: (
    <>
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.500v1.600M8 12.900v1.600M1.500 8h1.600M12.900 8h1.600M3.400 3.400l1.100 1.100M11.500 11.500l1.100 1.100M3.400 12.600l1.100-1.100M11.500 4.500l1.100-1.100" />
    </>
  ),
  moon: <path d="M13.500 9.600A5.800 5.800 0 0 1 6.400 2.500a5.800 5.800 0 1 0 7.100 7.100z" />,
  info: (
    <>
      <circle cx="8" cy="8" r="6.200" />
      <path d="M8 7.300v3.600M8 5.100v.1" />
    </>
  ),
  flip: <path d="M5 13V3M5 3L2.500 5.500M5 3l2.500 2.500M11 3v10M11 13l-2.500-2.500M11 13l2.500-2.500" />,
  plus: <path d="M8 3v10M3 8h10" />,
  minus: <path d="M3 8h10" />,
  fit: <path d="M2.500 6V2.500H6M10 2.500h3.500V6M13.500 10v3.500H10M6 13.500H2.500V10" />,
  centre: (
    <>
      <circle cx="8" cy="8" r="2.200" />
      <path d="M8 1.500v2.600M8 11.900v2.600M1.500 8h2.600M11.900 8h2.600" />
    </>
  ),
  table: <path d="M2.500 3.500h11v9h-11zM2.500 6.500h11M6.500 6.500v6" />,
  chart: <path d="M3.500 13V8.500M8 13V3M12.500 13V6.500" />,
  out: <path d="M6.500 3.500h-3v9h9v-3M9.500 3.500h3v3M12.500 3.500L7.500 8.500" />,
  copy: <path d="M5.500 5.500h7v8h-7zM3.500 10.500V3.500h7" />,
  chat: <path d="M2.5 3.5h11v7.5H6.5L3 13.5v-2.5H2.5z" />,
};

export function Icon({ name, size = 16, weight = 1.5 }: { name: keyof typeof PATHS | string; size?: number; weight?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width={weight} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}
