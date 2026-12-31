import { useEffect, useRef, useState } from "preact/hooks";
import { fly, select, showLinks } from "../actions";
import { api, fmt, type Brief, type PaperDetail } from "../api";
import { paperLinks } from "../paperLinks";
import * as S from "../state";
import { Histogram } from "./Histogram";
import { Icon } from "./icons";

/** A few words on the shape of a paper's citation curve. */
function insight(d: PaperDetail, lastYear: number) {
  const p = d.paper;
  const age = lastYear - p.year;
  const recent = Math.round((p.recent / 255) * 100);
  const yrs = (n: number) => `${n || 1} ${n <= 1 ? "year" : "years"}`;
  if (p.cites < 10 || p.half === 255) return null;
  if (age >= 8 && recent >= 40)
    return (
      <>
        <b>Still rising</b> · {recent}% of its citations in the last 3 years
      </>
    );
  if (p.peak !== 255 && p.peak >= 15 && age >= 20)
    return (
      <>
        <b>Slow burn</b> · busiest {p.peak} years after publication
      </>
    );
  if (age >= 12 && p.half <= 4)
    return (
      <>
        <b>Fast burn</b> · half its citations within {yrs(p.half)}
      </>
    );
  if (age >= 15 && recent >= 20)
    return (
      <>
        <b>Enduring</b> · {recent}% of its citations in the last 3 years
      </>
    );
  return <>Half its citations within {yrs(p.half)}</>;
}

function PaperRow({ r }: { r: Brief }) {
  return (
    <button
      class="pitem"
      onClick={() => select(r.pid, { fly: true })}
      onPointerEnter={() => S.map.value?.setExternalHover(r)}
      onPointerLeave={() => S.map.value?.setExternalHover(null)}
    >
      <span class="swatch" style={{ background: S.areaColor(r.area) }} />
      <span class="t">{r.title}</span>
      <span class="c">{fmt.compact(r.cites)}</span>
      <span class="m">{[r.byline, r.year].filter(Boolean).join(" · ")}</span>
    </button>
  );
}

/** What it cites, what cites it, and its lineage: one set of tabs drives both the list and the map. */
function Links({ d }: { d: PaperDetail }) {
  const [dir, setDir] = useState<"cited" | "refs">(d.cited.total ? "cited" : "refs");
  const [extra, setExtra] = useState<Record<string, Brief[]>>({});
  const [busy, setBusy] = useState(false);
  const current = useRef(d.paper.pid);
  current.current = d.paper.pid;
  useEffect(() => {
    setExtra({});
    setBusy(false);
    setDir(d.cited.total ? "cited" : "refs");
  }, [d.paper.pid]);
  // rows fetched in another arrangement carry positions that no longer hold
  useEffect(() => setExtra({}), [S.lens.value]);
  const lineage = S.lineageMode.value;
  const tab = lineage ? "lineage" : dir;
  const pick = (t: "cited" | "refs" | "lineage") => {
    if (t === "lineage") return void showLinks(true);
    setDir(t);
    if (lineage) showLinks(false);
  };
  const base = dir === "cited" ? d.cited : d.refs;
  const items = [...base.items, ...(extra[dir] ?? [])];
  const more = async () => {
    const pid = d.paper.pid;
    setBusy(true);
    try {
      const r = await api.neighbors(pid, dir, items.length, 40);
      // the reader may have moved on to another paper while this was loading
      if (current.current === pid) setExtra((e) => ({ ...e, [dir]: [...(e[dir] ?? []), ...r.items] }));
    } finally {
      if (current.current === pid) setBusy(false);
    }
  };
  const onMap = d.cited.total > 0 && d.cited.total < d.paper.cites * 0.9 ? `${fmt.int(d.cited.total)} of its ${fmt.int(d.paper.cites)} citations are from papers on this map` : undefined;
  return (
    <div class="section">
      <div class="tabs" role="tablist">
        <button class={`tab${tab === "cited" ? " on" : ""}`} role="tab" data-tab="cited" aria-selected={tab === "cited"} title={onMap} onClick={() => pick("cited")}>
          Followed by<b>{fmt.compact(d.cited.total)}</b>
        </button>
        <button class={`tab${tab === "refs" ? " on" : ""}`} role="tab" data-tab="refs" aria-selected={tab === "refs"} onClick={() => pick("refs")}>
          Related earlier<b>{fmt.compact(d.refs.total)}</b>
        </button>
        <button
          class={`tab${tab === "lineage" ? " on" : ""}`}
          role="tab"
          data-tab="lineage"
          aria-selected={tab === "lineage"}
          title="The most cited work it builds on, four generations back, and the most cited work that builds on it"
          onClick={() => pick("lineage")}
        >
          Lineage
        </button>
      </div>
      {lineage ? (
        <LineageList d={d} />
      ) : (
        <>
          {items.length === 0 ? (
            <p class="insight">None on this map.</p>
          ) : (
            <div class="plist">
              {items.map((r) => (
                <PaperRow key={r.pid} r={r} />
              ))}
            </div>
          )}
          {items.length < base.total && (
            <button class="more" disabled={busy} onClick={more}>
              {busy ? "…" : `${fmt.int(base.total - items.length)} more`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** The lineage as two short reading lists: what it builds on, and what it led to. */
function LineageList({ d }: { d: PaperDetail }) {
  const l = S.lineage.value;
  if (!l || l.pid !== d.paper.pid)
    return (
      <div>
        <div class="skeleton" style={{ width: "70%" }} />
        <div class="skeleton" style={{ width: "55%" }} />
      </div>
    );
  const older = l.data.items.filter((r) => r.y < d.paper.y).sort((a, b) => b.year - a.year || b.cites - a.cites);
  const newer = l.data.items.filter((r) => r.y >= d.paper.y).sort((a, b) => a.year - b.year || b.cites - a.cites);
  const group = (title: string, items: Brief[], empty: string) => (
    <div class="lineage-group">
      <div class="section-head">
        <h3>{title}</h3>
        <span class="muted" style={{ fontSize: "12px" }}>{items.length || ""}</span>
      </div>
      {items.length ? (
        <div class="plist">
          {items.map((r) => (
            <PaperRow key={r.pid} r={r} />
          ))}
        </div>
      ) : (
        <p class="insight">{empty}</p>
      )}
    </div>
  );
  return (
    <>
      {group("Led to", newer, "Nothing on this map yet.")}
      {group("Builds on", older, "None on this map.")}
    </>
  );
}

export function Detail() {
  const d = S.detail.value;
  if (S.selectedPid.value === null) return null;
  if (!d || d.paper.pid !== S.selectedPid.value) {
    return (
      <aside class="detail panel" aria-busy="true">
        <div class="detail-scroll">
          <div class="skeleton" style={{ width: "40%" }} />
          <div class="skeleton" style={{ height: "22px", width: "92%" }} />
          <div class="skeleton" style={{ height: "22px", width: "70%" }} />
          <div class="skeleton" style={{ width: "60%" }} />
        </div>
      </aside>
    );
  }
  return <DetailBody d={d} />;
}

/** The panel for a loaded paper (a component of its own so its hooks always run). */
function DetailBody({ d }: { d: PaperDetail }) {
  const m = S.meta.value!;
  const p = d.paper;
  const [scrolled, setScrolled] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // a new paper starts at the top
    scroller.current?.scrollTo(0, 0);
    setScrolled(false);
  }, [p.pid]);
  const shown = p.authors.slice(0, 8);
  return (
    <aside class="detail panel" aria-label="Conversation details" style={{ "--area": S.areaColor(p.area) }}>
      <div class="detail-scroll" ref={scroller} onScroll={(e) => setScrolled((e.target as HTMLElement).scrollTop > 110)}>
        <div class="detail-head">
          {scrolled ? (
            <span class="tag">
              <span class="swatch" style={{ background: S.areaColor(p.area) }} />
              <span class="mini" style={{ color: "var(--ink)" }}>{p.title}</span>
            </span>
          ) : (
            <span class="tag" title={p.topic_name ?? ""}>
              <span class="swatch" style={{ background: S.areaColor(p.area) }} />
              <span>
                {S.areaName(p.area)}
                {p.topic_name ? ` · ${p.topic_name}` : ""}
              </span>
            </span>
          )}
          <span style={{ display: "flex", gap: "2px" }}>
            <button class="icon-btn" aria-label="Centre on the map" data-tip="Find on map" data-tip-pos="bottom-end" onClick={() => fly(p)}>
              <Icon name="centre" size={15} />
            </button>
            <button class="icon-btn close" aria-label="Close" data-tip="Close" data-tip-pos="bottom-end" onClick={() => select(null)}>
              <Icon name="close" size={14} weight={1.6} />
            </button>
          </span>
        </div>
        <h2>{p.title}</h2>
        <div class="authors">
          {shown.slice(2).join(" ")}
        </div>
        <div class="venue">{[p.venue, p.date ?? p.year].filter(Boolean).join(" · ")}</div>

        <div class="links" role="group" aria-label="Paper links">
          {paperLinks(p).map(({ href, label, title }) => (
            <a key={href} href={href} title={title} target="_blank" rel="noopener noreferrer">
              {label} <span aria-hidden="true">↗</span>
            </a>
          ))}
        </div>

        <div class="tiles">
          <div class="stat">
            <div class="v">{fmt.compact(p.cites)}</div>
            <div class="l">words</div>
          </div>
          <div class="stat">
            <div class="v">{fmt.int(p.n_authors)}</div>
            <div class="l">messages</div>
          </div>
          <div class="stat">
            <div class="v">{p.year}</div>
            <div class="l">year</div>
          </div>
        </div>

        <div class="section">
          <Histogram years={d.hist.year} counts={d.hist.n} from={p.year} to={m.lastYear} />
          {insight(d, m.lastYear) && <p class="insight">{insight(d, m.lastYear)}</p>}
        </div>

        <Links d={d} />
        {p.year_listed && (
          <p class="note-box">
            Listed as {p.year_listed}, but cited since {p.year + 1}: placed in {p.year}, most likely its first edition.
          </p>
        )}
        {p.adopted ? <p class="note-box">From outside {m.label.toLowerCase()}; here because the field cites it so often.</p> : null}
      </div>
    </aside>
  );
}
