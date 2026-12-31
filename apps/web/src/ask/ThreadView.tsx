import { useState } from "preact/hooks";
import { showTraceOnMap } from "../actions";
import { Icon } from "../ui/icons";
import { MessageBody } from "../ui/Markdown";
import { ConversationCard } from "./ConversationCard";
import type { CardItem, ChatTurn, TraceStep } from "./types";

interface Props {
  turns: ChatTurn[];
  busy: boolean;
  liveTrace: TraceStep[];
  onOpenCard: (card: CardItem) => void;
  onAttachCard: (card: CardItem) => void;
}

function formatArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? `"${v}"` : String(v)}`)
    .join(", ");
}

function TraceList({ steps }: { steps: TraceStep[] }) {
  return (
    <ol class="trace-steps">
      {steps.map((st) => (
        <li key={st.step} class="trace-step">
          <span class="trace-tool">{st.tool}</span>
          {formatArgs(st.args) && <span class="trace-args">({formatArgs(st.args)})</span>}
          <span class="trace-meta">
            {st.summary} · {st.durationMs}ms
          </span>
        </li>
      ))}
    </ol>
  );
}

export function ThreadView({ turns, busy, liveTrace, onOpenCard, onAttachCard }: Props) {
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  return (
    <div class="ask-thread">
      {turns.map((turn, idx) => {
        if (turn.role === "user") {
          return (
            <div key={idx} class="ask-turn-user">
              {turn.pinned && turn.pinned.length > 0 && (
                <div class="ask-turn-pinned">
                  {turn.pinned.map((p) => (
                    <span key={p.pid} class="ask-ref-chip">
                      <span>@{p.title}</span>
                    </span>
                  ))}
                </div>
              )}
              <div>{turn.text}</div>
            </div>
          );
        }

        const trace = turn.trace ?? [];
        const sources = turn.sources ?? [];
        const isOpen = expanded[idx] ?? idx === turns.length - 1;

        return (
          <article key={idx} class={`ask-turn-asst${turn.error ? " is-error" : ""}`}>
            <div class="ask-turn-head">
              <span class="conv-role">threadline</span>
              {turn.model && <span class="conv-model">{turn.model}</span>}
            </div>

            {trace.length > 0 && (
              <div class="ask-turn-trace">
                <div class="ask-turn-trace-head">
                  <button
                    type="button"
                    class="trace-toggle"
                    onClick={() => setExpanded((prev) => ({ ...prev, [idx]: !isOpen }))}
                  >
                    <Icon name={isOpen ? "down" : "chart"} size={12} />
                    <span>
                      Trace · {trace.length} step{trace.length === 1 ? "" : "s"}
                    </span>
                  </button>
                  {sources.length > 0 && (
                    <button type="button" class="trace-map-btn" onClick={() => showTraceOnMap(sources)}>
                      Show on map →
                    </button>
                  )}
                </div>
                {isOpen && <TraceList steps={trace} />}
              </div>
            )}

            <MessageBody body={turn.text} />

            {sources.length > 0 && (
              <div class="ask-sources-wrap">
                <div class="ask-sources-head">
                  <span>{sources.length} source conversation{sources.length === 1 ? "" : "s"}</span>
                  <button type="button" class="trace-map-btn" onClick={() => showTraceOnMap(sources)}>
                    Show all on map
                  </button>
                </div>
                <div class="ask-sources-grid">
                  {sources.map((s) => (
                    <ConversationCard
                      key={s.pid}
                      card={s}
                      compact
                      badge={s.read ? "read" : "matched"}
                      onOpen={onOpenCard}
                      onAttach={onAttachCard}
                    />
                  ))}
                </div>
              </div>
            )}
          </article>
        );
      })}

      {busy && (
        <article class="ask-turn-asst">
          <div class="ask-turn-head">
            <span class="conv-role">threadline</span>
            <span class="conv-model">searching archive…</span>
          </div>
          {liveTrace.length > 0 && (
            <div class="ask-turn-trace">
              <div class="ask-turn-trace-head">
                <span class="trace-toggle">
                  <Icon name="chart" size={12} />
                  <span>Live trace · {liveTrace.length} step{liveTrace.length === 1 ? "" : "s"}</span>
                </span>
              </div>
              <TraceList steps={liveTrace} />
            </div>
          )}
          <div class="skeleton" style={{ width: "84%" }} />
          <div class="skeleton" style={{ width: "58%" }} />
        </article>
      )}
    </div>
  );
}
