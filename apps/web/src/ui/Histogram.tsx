// Citations received per year, for one paper. One series, so no legend: the
// section title names it. Bars are thin with a rounded data end; every value is
// also reachable through the table view.
import { useMemo, useState } from "preact/hooks";
import { fmt } from "../api";
import { Icon } from "./icons";

interface Props {
  years: number[];
  counts: number[];
  from: number; // publication year
  to: number; // last year in the data (partial)
}

function niceMax(v: number) {
  if (v <= 4) return 4;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 4, 5, 8, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

export function Histogram({ years, counts, from, to }: Props) {
  const [hot, setHot] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const data = useMemo(() => {
    const by = new Map(years.map((y, i) => [y, counts[i]]));
    // A few stray citations dated before the paper itself (mis-dated citing
    // records) should not stretch the axis: show at most one year of lead-in.
    const early = years.some((y, i) => y < from && counts[i] > 0);
    const start = early ? from - 1 : from;
    const out: { year: number; n: number }[] = [];
    for (let y = start; y <= to; y++) out.push({ year: y, n: by.get(y) ?? 0 });
    return out;
  }, [years, counts, from, to]);

  const W = 348;
  const H = 132;
  const padL = 34;
  const padB = 18;
  const padT = 14;
  const plotW = W - padL - 2;
  const plotH = H - padB - padT;
  const max = niceMax(Math.max(1, ...data.map((d) => d.n)));
  const slot = plotW / Math.max(1, data.length);
  const bw = Math.max(1, Math.min(24, slot - (slot > 5 ? 2 : slot > 2.5 ? 1 : 0)));
  const x = (i: number) => padL + i * slot + (slot - bw) / 2;
  const y = (n: number) => padT + plotH - (n / max) * plotH;
  const peak = data.reduce((b, d, i) => (d.n > data[b].n ? i : b), 0);
  const span = data.length;
  const tickEvery = span > 90 ? 20 : span > 45 ? 10 : span > 18 ? 5 : span > 8 ? 2 : 1;
  const r = Math.min(4, bw / 2);

  const bar = (i: number, n: number) => {
    const h = (n / max) * plotH;
    if (h <= 0) return "";
    const x0 = x(i);
    const y0 = y(n);
    const rr = Math.min(r, h);
    // rounded at the data end, square on the baseline
    return `M${x0},${y0 + h}V${y0 + rr}a${rr},${rr} 0 0 1 ${rr},${-rr}h${bw - 2 * rr}a${rr},${rr} 0 0 1 ${rr},${rr}V${y0 + h}Z`;
  };

  const total = data.reduce((s, d) => s + d.n, 0);
  if (!total) return <p class="insight">No citations recorded yet.</p>;

  return (
    <div>
      <div class="section-head">
        <h3>Citations per year</h3>
        <button class="icon-btn sm chart-toggle" aria-label={table ? "Show as a chart" : "Show as a table"} data-tip={table ? "Chart" : "Table"} data-tip-pos="top-end" onClick={() => setTable(!table)}>
          <Icon name={table ? "chart" : "table"} size={14} />
        </button>
      </div>
      {table ? (
        <div class="table-view">
          <table>
            <thead>
              <tr>
                <th>Year</th>
                <th>Related chats</th>
              </tr>
            </thead>
            <tbody>
              {data
                .slice()
                .reverse()
                .map((d) => (
                  <tr key={d.year}>
                    <td>{d.year === to ? `${d.year} (partial)` : d.year}</td>
                    <td>{fmt.int(d.n)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div class="chart" onPointerLeave={() => setHot(null)}>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Related conversations per year, ${data[0].year} to ${to}. Peak ${fmt.int(data[peak].n)} in ${data[peak].year}.`}>
            <defs>
              <linearGradient id="citation-bars" x1="0%" x2="0%" y1="0%" y2="100%">
                <stop offset="0%" stop-color="var(--bar)" />
                <stop offset="100%" stop-color="var(--bar-soft)" stop-opacity=".65" />
              </linearGradient>
            </defs>
            <g class="axis">
              {[0, 0.5, 1].map((f) => (
                <g key={f}>
                  <line class="gridline" x1={padL} x2={W} y1={y(max * f) + 0.5} y2={y(max * f) + 0.5} />
                  <text x={padL - 6} y={y(max * f) + 3.5} text-anchor="end">
                    {fmt.compact(Math.round(max * f))}
                  </text>
                </g>
              ))}
              {data.map((d, i) =>
                d.year % tickEvery === 0 && i * slot < plotW - 22 ? (
                  <text key={d.year} x={x(i) + bw / 2} y={H - 4} text-anchor="middle">
                    {d.year}
                  </text>
                ) : null,
              )}
            </g>
            {data.map((d, i) => (
              <path key={d.year} class={`bar${d.year === to ? " partial" : ""}${hot === i ? " hot" : ""}`} d={bar(i, d.n)} />
            ))}
            {/* one direct label: the peak */}
            {hot === null && data[peak].n > 0 && (
              <g class="note">
                <text x={Math.min(W - 24, Math.max(padL + 24, x(peak) + bw / 2))} y={Math.max(9, y(data[peak].n) - 5)} text-anchor="middle">
                  {fmt.compact(data[peak].n)} in {data[peak].year}
                </text>
              </g>
            )}
            {/* hit targets are the full column, not the painted bar */}
            {data.map((d, i) => (
              <rect key={d.year} x={padL + i * slot} y={padT} width={slot} height={plotH + 2} fill="transparent" onPointerEnter={() => setHot(i)} onPointerMove={() => setHot(i)} />
            ))}
          </svg>
          {hot !== null && (
            <div class="chart-tip" style={{ left: `${((x(hot) + bw / 2) / W) * 100}%`, top: `${(y(data[hot].n) / H) * 100}%` }}>
              <b>{fmt.int(data[hot].n)}</b> <span class="muted">in {data[hot].year}{data[hot].year === to ? ", so far" : ""}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
