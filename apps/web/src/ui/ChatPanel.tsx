import { useEffect, useRef, useState } from "preact/hooks";
import { select } from "../actions";
import { BASE } from "../api";
import * as S from "../state";
import { Icon } from "./icons";
import { MessageBody } from "./Markdown";

interface TraceStep {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  durationMs: number;
  summary: string;
  pids: number[];
}

interface ChatSource {
  pid: number;
  title: string;
  year: number;
  area: number;
  areaName: string;
  cites: number;
  x: number;
  y: number;
  lvl: number;
  byline: string;
  read: boolean;
}

interface Turn {
  role: "user" | "assistant";
  text: string;
  trace?: TraceStep[];
  sources?: ChatSource[];
  model?: string;
  error?: boolean;
}

const STARTERS = [
  "What did I decide about PebbleFS architecture?",
  "Summarize my ESP32 / DripSafe threads",
  "Find my older Linux or Docker debugging fixes",
];

function formatArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args);
  if (!entries.length) return "";
  return entries.map(([k, v]) => `${k}: ${typeof v === "string" ? `"${v}"` : String(v)}`).join(", ");
}

export function ChatPanel() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [openTraces, setOpenTraces] = useState<Record<number, boolean>>({});
  const scroller = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [turns, busy]);

  // Clear temporary map markers when closing the chat panel.
  useEffect(() => {
    return () => {
      S.map.value?.setMarkers([]);
    };
  }, []);

  const showTraceOnMap = (sources: ChatSource[]) => {
    const m = S.map.value;
    if (!m || !sources.length) return;
    m.setMarkers(sources.map((s) => ({ pid: s.pid, x: s.x, y: s.y, cites: s.cites, title: s.title })));
    m.showAll(sources.map((s) => ({ x: s.x, y: s.y })));
  };

  const openSource = (s: ChatSource) => {
    const m = S.map.value;
    if (m) m.setMarkers([{ pid: s.pid, x: s.x, y: s.y, cites: s.cites, title: s.title }]);
    select(s.pid, { fly: true });
    S.openConvPid.value = s.pid;
  };

  const send = async (promptText?: string) => {
    const text = (promptText ?? input).trim();
    if (!text || busy) return;
    const nextTurns: Turn[] = [...turns, { role: "user", text }];
    setTurns(nextTurns);
    setInput("");
    setBusy(true);

    try {
      const res = await fetch(`${BASE}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: nextTurns.filter((t) => !t.error).map((t) => ({ role: t.role, text: t.text })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setTurns([...nextTurns, { role: "assistant", text: data?.error ?? `HTTP ${res.status}`, error: true }]);
      } else {
        const assistantIdx = nextTurns.length;
        const sources: ChatSource[] = Array.isArray(data.sources) ? data.sources : [];
        const trace: TraceStep[] = Array.isArray(data.trace) ? data.trace : [];
        setTurns([
          ...nextTurns,
          { role: "assistant", text: String(data.answer ?? ""), trace, sources, model: data.model },
        ]);
        // Auto-expand trace for the latest response and pin sources on the map.
        setOpenTraces((prev) => ({ ...prev, [assistantIdx]: true }));
        if (sources.length) showTraceOnMap(sources);
      }
    } catch (err) {
      setTurns([...nextTurns, { role: "assistant", text: `Request failed: ${String((err as Error).message ?? err)}`, error: true }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside class="detail panel chat-panel" aria-label="Ask your conversation archive">
      <div class="detail-scroll chat-scroll" ref={scroller}>
        <div class="detail-head">
          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: "17px" }}>Ask</h2>
            <span class="chat-model-badge">gemini-3.5-flash-lite</span>
          </div>
          <span style={{ display: "flex", gap: "2px" }}>
            {turns.length > 0 && (
              <button
                class="icon-btn"
                aria-label="Clear chat"
                data-tip="New chat"
                data-tip-pos="bottom-end"
                onClick={() => {
                  setTurns([]);
                  setOpenTraces({});
                  S.map.value?.setMarkers([]);
                }}
              >
                <Icon name="reset" size={14} />
              </button>
            )}
            <button
              class="icon-btn close"
              aria-label="Close chat"
              data-tip="Close"
              data-tip-pos="bottom-end"
              onClick={() => {
                S.chatOpen.value = false;
                S.map.value?.setMarkers([]);
              }}
            >
              <Icon name="close" size={14} weight={1.6} />
            </button>
          </span>
        </div>

        {turns.length === 0 && (
          <div class="chat-empty">
            <p class="insight" style={{ marginTop: 0 }}>
              Ask anything across your past ChatGPT conversations. Gemini will search, read matching threads, and trace every source directly on the map.
            </p>
            <div class="chat-starters">
              {STARTERS.map((q) => (
                <button key={q} class="chat-starter" onClick={() => send(q)}>
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        <div class="conv-thread">
          {turns.map((turn, idx) => {
            const traceOpen = !!openTraces[idx];
            return (
              <article key={idx} class={`conv-msg ${turn.role === "user" ? "is-user" : "is-asst"}${turn.error ? " is-error" : ""}`}>
                <div class="conv-msg-head">
                  <span class="conv-role">{turn.role === "user" ? "You" : "threadline"}</span>
                  {turn.model && <span class="conv-model">{turn.model}</span>}
                </div>
                <MessageBody body={turn.text} />

                {turn.sources && turn.sources.length > 0 && (
                  <div class="trace-block">
                    <div class="trace-head">
                      <button
                        class="trace-toggle"
                        onClick={() => setOpenTraces((prev) => ({ ...prev, [idx]: !traceOpen }))}
                      >
                        <Icon name={traceOpen ? "down" : "chart"} size={12} />
                        <span>
                          Trace · {turn.trace?.length ?? 0} steps · {turn.sources.length} sources
                        </span>
                      </button>
                      <button
                        class="trace-map-btn"
                        onClick={() => showTraceOnMap(turn.sources!)}
                      >
                        Show on map
                      </button>
                    </div>

                    {traceOpen && turn.trace && turn.trace.length > 0 && (
                      <ol class="trace-steps">
                        {turn.trace.map((st) => (
                          <li key={st.step} class="trace-step">
                            <span class="trace-tool">{st.tool}</span>
                            {formatArgs(st.args) && <span class="trace-args">({formatArgs(st.args)})</span>}
                            <span class="trace-meta">
                              {st.summary} · {st.durationMs}ms
                            </span>
                          </li>
                        ))}
                      </ol>
                    )}

                    <div class="trace-sources">
                      {turn.sources.map((s) => (
                        <button
                          key={s.pid}
                          class="trace-source"
                          onClick={() => openSource(s)}
                          onPointerEnter={() =>
                            S.map.value?.setExternalHover({
                              pid: s.pid,
                              x: s.x,
                              y: s.y,
                              cites: s.cites,
                              title: s.title,
                              area: s.area,
                            })
                          }
                          onPointerLeave={() => S.map.value?.setExternalHover(null)}
                        >
                          <span class="swatch" style={{ background: S.areaColor(s.area) }} />
                          <span class="trace-source-title">{s.title}</span>
                          <span class="trace-source-tag">{s.read ? "read" : s.year}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </article>
            );
          })}

          {busy && (
            <div class="conv-msg is-asst">
              <div class="conv-msg-head">
                <span class="conv-role">threadline</span>
                <span class="conv-model">searching archive…</span>
              </div>
              <div class="skeleton" style={{ width: "80%" }} />
              <div class="skeleton" style={{ width: "55%" }} />
            </div>
          )}
        </div>
      </div>

      <form
        class="chat-composer"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <textarea
          ref={textarea}
          value={input}
          rows={1}
          placeholder="Ask about your past chats…"
          onInput={(e) => setInput((e.target as HTMLTextAreaElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button type="submit" class="conv-open-btn chat-send" disabled={busy || !input.trim()}>
          {busy ? "…" : "Ask"}
        </button>
      </form>
    </aside>
  );
}
