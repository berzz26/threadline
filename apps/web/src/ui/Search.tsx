import { useEffect, useRef, useState } from "preact/hooks";
import { select } from "../actions";
import { api, fmt, type Brief } from "../api";
import * as S from "../state";

/** The title with the typed words set in bold (as text nodes, never as HTML). */
function Marked({ text, query }: { text: string; query: string }) {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
  if (!words.length) return <>{text}</>;
  const esc = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const parts = text.split(new RegExp(`(${esc.join("|")})`, "giu"));
  return (
    <>
      {parts.map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}
    </>
  );
}

export function Search() {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Brief[] | null>(null);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const ctl = useRef<AbortController | null>(null);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName ?? "");
      if ((e.key === "/" && !typing) || (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey))) {
        e.preventDefault();
        input.current?.focus();
        input.current?.select();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  useEffect(() => {
    ctl.current?.abort();
    if (!q.trim()) {
      setResults(null);
      return;
    }
    const c = (ctl.current = new AbortController());
    const t = setTimeout(() => {
      api
        .search(q, c.signal)
        .then((r) => {
          setResults(r);
          setActive(0);
        })
        .catch(() => {});
    }, 70);
    return () => clearTimeout(t);
  }, [q, S.lens.value]);

  const go = (r: Brief) => {
    setOpen(false);
    input.current?.blur();
    select(r.pid, { fly: true });
  };
  const preview = (r: Brief | null) => S.map.value?.setExternalHover(r);

  return (
    <div class="search">
      <div class="search-box panel">
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
          <circle cx="7" cy="7" r="4.6" />
          <path d="M10.6 10.6L14 14" />
        </svg>
        <input
          ref={input}
          value={q}
          placeholder="Search"
          spellcheck={false}
          autocomplete="off"
          aria-label="Search conversations by title, prompt, or model"
          onInput={(e) => {
            setQ((e.target as HTMLInputElement).value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && results?.length) {
              e.preventDefault();
              const n = (active + 1) % results.length;
              setActive(n);
              preview(results[n]);
            } else if (e.key === "ArrowUp" && results?.length) {
              e.preventDefault();
              const n = (active - 1 + results.length) % results.length;
              setActive(n);
              preview(results[n]);
            } else if (e.key === "Enter" && results?.[active]) {
              go(results[active]);
            } else if (e.key === "Escape") {
              setOpen(false);
              input.current?.blur();
            }
          }}
        />
        {!q && <span class="kbd">/</span>}
      </div>
      {open && results && (
        <div class="results panel" onPointerLeave={() => preview(null)}>
          {results.length === 0 && <div class="empty">No match.</div>}
          {results.map((r, i) => (
            <div key={r.pid} class={`result${i === active ? " active" : ""}`} onPointerDown={(e) => { e.preventDefault(); go(r); }} onPointerEnter={() => { setActive(i); preview(r); }}>
              <span class="dot" style={{ background: S.areaColor(r.area) }} />
              <span class="t">
                <Marked text={r.title} query={q} />
              </span>
              <span class="c">{fmt.compact(r.cites)}</span>
              <span class="m">
                {[r.byline, r.year].filter(Boolean).join(" · ")}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
