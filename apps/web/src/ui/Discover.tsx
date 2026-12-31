// "Where do I start?" Curated lists of papers, by a few notions of importance.
import { useEffect, useState } from "preact/hooks";
import { select } from "../actions";
import { api, fmt, lists, type ListKind, type Lists } from "../api";
import * as S from "../state";
import { Icon } from "./icons";
import { Select } from "./Select";

type Kind = ListKind | "view";
const ORDER: Kind[] = ["top", "hot", "classic", "enduring", "flash", "view"];
/** short names for the lists; the longer description is the chip's tooltip */
const NAME: Record<Kind, string> = { top: "Most cited", hot: "Hot", classic: "Classics", enduring: "Slow burns", flash: "Fast burns", view: "In view" };

function note(kind: Kind, r: { cites: number; recent: number; half: number; year: number }, lastYear: number, hist?: number[]) {
  const recent = Math.round((r.recent / 255) * 100);
  if (kind === "flash" && hist && hist.length > 2) {
    // when it peaked says more than "within 3 years" on every row
    let peak = 1;
    for (let i = 2; i < hist.length; i++) if (hist[i] > hist[peak]) peak = i;
    return `peaked ${hist[0] + peak - 1} · ${recent}% of cites since ${lastYear - 2}`;
  }
  if (kind === "hot") return `${fmt.compact(Math.round((r.cites * r.recent) / 255))} since ${lastYear - 2}`;
  if (kind === "classic") return `${recent}% of cites since ${lastYear - 2}`;
  if (kind === "enduring") return `half its cites took ${r.half} years`;
  if (kind === "flash") return `half of its citations within ${r.half || 1} ${r.half <= 1 ? "year" : "years"}`;
  return `${fmt.compact(Math.round(r.cites / Math.max(1, lastYear + 1 - r.year)))} per year`;
}

export function Discover() {
  const [kind, setKind] = useState<Kind>("top");
  const [group, setGroup] = useState<number | null>(null);
  const [data, setData] = useState<Lists | null>(null);
  const [busy, setBusy] = useState(false);
  const [hists, setHists] = useState<Record<string, number[]>>({});
  const m = S.meta.value!;

  // pin the head of the list on the map, and fetch the citation histories for the sparklines
  useEffect(() => {
    const items = kind === "view" ? [] : data?.items ?? [];
    S.map.value?.setMarkers(items);
    let stale = false;
    if (items.length)
      api
        .hist(items.map((r) => r.pid))
        .then((h) => !stale && setHists(h))
        .catch(() => {});
    return () => {
      stale = true;
      S.map.value?.setMarkers([]);
    };
  }, [data, kind]);

  useEffect(() => {
    if (kind === "view") return;
    const c = new AbortController();
    setBusy(true);
    lists(kind, group, c.signal)
      .then((d) => {
        setData(d);
        setBusy(false);
      })
      .catch((e) => {
        if ((e as Error).name !== "AbortError") setBusy(false);
      });
    return () => c.abort();
  }, [kind, group, S.lens.value]);

  const groups = [...m.groups].sort((a, b) => a.slot - b.slot);
  return (
    <aside class="detail panel" aria-label="Discover papers">
      <div class="detail-scroll">
        <div class="detail-head">
          <h2 style={{ margin: 0 }}>Discover</h2>
          <button class="icon-btn close" aria-label="Close" data-tip="Close" data-tip-pos="bottom-end" onClick={() => (S.discoverOpen.value = false)}>
            <Icon name="close" size={14} weight={1.6} />
          </button>
        </div>
        <div class="kinds" role="tablist">
          {ORDER.map((k) => (
            <button
              key={k}
              role="tab"
              data-kind={k}
              aria-selected={k === kind}
              class={`chip${k === kind ? " on" : ""}`}
              title={k === "view" ? "The most cited papers on screen right now; it follows the map." : data?.kinds[k]?.blurb}
              onClick={() => setKind(k)}
            >
              {NAME[k]}
            </button>
          ))}
        </div>
        {kind === "view" && <InView lastYear={m.lastYear} />}
        {kind !== "view" && <>
        <Select
          label="Research area"
          value={group === null ? -1 : group}
          options={[{ value: -1, label: `All of ${m.label.toLowerCase()}` }, ...groups.map((g) => ({ value: g.id, label: g.name }))]}
          onChange={(v) => setGroup(v === -1 ? null : v)}
        />
        <div class="plist" style={{ opacity: busy ? 0.5 : 1, transition: "opacity .15s" }}>
          {data?.items.map((r, i) => (
            <button
              key={r.pid}
              class="pitem ranked"
              onClick={() => select(r.pid, { fly: true })}
              onPointerEnter={() => S.map.value?.setExternalHover(r)}
              onPointerLeave={() => S.map.value?.setExternalHover(null)}
            >
              <span class="rank">{i + 1}</span>
              <span class="t">{r.title}</span>
              <span class="c">{fmt.compact(r.cites)}</span>
              <span class="m">
                <span class="swatch" style={{ background: S.areaColor(r.area) }} /> {[r.byline, r.year].filter(Boolean).join(" · ")}
              </span>
              <span class="m note">
                <Spark hist={hists[r.pid]} from={r.year} to={m.lastYear} />
                {note(kind, r, m.lastYear, hists[r.pid])}
              </span>
            </button>
          ))}
          {data && data.items.length === 0 && <p class="insight">Nothing here.</p>}
        </div>
        </>}
      </div>
    </aside>
  );
}

/** The most cited papers on screen right now: the map, as a list. */
function InView({ lastYear }: { lastYear: number }) {
  const v = S.viewInfo.value;
  const [hists, setHists] = useState<Record<string, number[]>>({});
  const pids = v ? v.top.slice(0, 30).map((h) => h.pid) : [];
  const key = pids.join(",");
  useEffect(() => {
    // histories for the sparklines; rows keep the ones they already have while new ones load
    const missing = pids.filter((p) => !(p in hists));
    if (!missing.length) return;
    let stale = false;
    api
      .hist(missing)
      .then((h) => {
        if (stale) return;
        setHists((old) => {
          // when the cache has grown, keep only what the list is showing now
          const keep = Object.keys(old).length > 600 ? Object.fromEntries(pids.filter((p) => p in old).map((p) => [p, old[p]])) : old;
          return { ...keep, ...h };
        });
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [key]);
  if (!v) return null;
  return (
    <>
      <div class="plist">
        {v.top.slice(0, 30).map((h, i) => (
          <button
            key={h.pid}
            class="pitem ranked"
            onClick={() => select(h.pid)}
            onPointerEnter={() => S.map.value?.setExternalHover({ pid: h.pid, x: h.wx, y: h.wy, cites: h.cites, title: h.title, area: h.area })}
            onPointerLeave={() => S.map.value?.setExternalHover(null)}
          >
            <span class="rank">{i + 1}</span>
            <span class="t">{h.title}</span>
            <span class="c">{fmt.compact(h.cites)}</span>
            <span class="m">
              <span class="swatch" style={{ background: S.areaColor(h.area) }} /> {[h.byline, h.year].filter(Boolean).join(" · ")}
            </span>
            <span class="m note">
              <Spark hist={hists[h.pid]} from={h.year} to={lastYear} />
              {note("top", h, lastYear)}
            </span>
          </button>
        ))}
        {v.top.length === 0 && <p class="insight">No papers in view.</p>}
      </div>
    </>
  );
}

/** A paper's citations per year as a tiny area chart: the shape (spike, plateau, climb) is the point. */
export function Spark({ hist, from, to }: { hist?: number[]; from: number; to: number }) {
  const W = 64;
  const H = 16;
  if (!hist || hist.length < 2) return <svg class="spark" width={W} height={H} aria-hidden="true" />;
  const first = hist[0];
  const start = Math.min(from, to - 1);
  const n = to - start + 1;
  const v = (y: number) => (y >= first ? hist[y - first + 1] ?? 0 : 0); // hist[0] is the first year, not a count
  let max = 1;
  for (let y = start; y <= to; y++) max = Math.max(max, v(y));
  const pts: string[] = [];
  for (let y = start; y <= to; y++) pts.push(`${(((y - start) / Math.max(1, n - 1)) * W).toFixed(1)},${(H - 1 - (v(y) / max) * (H - 2)).toFixed(1)}`);
  return (
    <svg class="spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Citations per year since publication">
      <path d={`M0,${H}L${pts.join("L")}L${W},${H}Z`} fill="var(--bar)" fill-opacity="0.22" />
      <path d={`M${pts.join("L")}`} fill="none" stroke="var(--bar)" stroke-width="1.4" stroke-linejoin="round" />
    </svg>
  );
}
