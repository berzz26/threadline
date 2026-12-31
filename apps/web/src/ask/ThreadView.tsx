import { showTraceOnMap } from "../actions";
import { MessageBody } from "../ui/Markdown";
import { ConversationCard } from "./ConversationCard";
import { TraceAtlas } from "./TraceAtlas";
import type { CardItem, ChatTurn, TraceStep } from "./types";

interface Props {
  turns: ChatTurn[];
  busy: boolean;
  liveTrace: TraceStep[];
  liveSources: ChatTurn["sources"];
  liveEdges: [number, number][];
  onOpenCard: (card: CardItem) => void;
  onAttachCard: (card: CardItem) => void;
}

export function ThreadView({ turns, busy, liveTrace, liveSources, liveEdges, onOpenCard, onAttachCard }: Props) {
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
        const edges = turn.edges ?? [];

        return (
          <article key={idx} class={`ask-turn-asst${turn.error ? " is-error" : ""}`}>
            {!turn.error && (sources.length > 0 || trace.length > 0) && (
              <TraceAtlas
                sources={sources}
                edges={edges}
                trace={trace}
                onOpenCard={onOpenCard}
                onShowOnMap={sources.length > 0 ? () => showTraceOnMap(sources) : undefined}
              />
            )}

            <div class="ask-answer-body">
              <MessageBody body={turn.text} />
            </div>

            {sources.length > 0 && (
              <details class="ask-sources-details">
                <summary class="ask-sources-summary">
                  <span>{sources.length} source conversation{sources.length === 1 ? "" : "s"}</span>
                  {turn.model && <span class="ask-answer-model">{turn.model}</span>}
                </summary>
                <div class="ask-sources-grid">
                  {sources.map((s) => (
                    <ConversationCard
                      key={s.pid}
                      card={s}
                      compact
                      badge={s.read ? "read" : "linked"}
                      onOpen={onOpenCard}
                      onAttach={onAttachCard}
                    />
                  ))}
                </div>
              </details>
            )}
          </article>
        );
      })}

      {busy && (
        <article class="ask-turn-asst">
          <TraceAtlas
            sources={liveSources ?? []}
            edges={liveEdges}
            trace={liveTrace}
            live
            onOpenCard={onOpenCard}
          />
          <div class="ask-answer-body">
            <div class="skeleton" style={{ width: "86%", height: "14px" }} />
            <div class="skeleton" style={{ width: "68%", height: "14px" }} />
            <div class="skeleton" style={{ width: "48%", height: "14px" }} />
          </div>
        </article>
      )}
    </div>
  );
}
