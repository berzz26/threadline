import { fmt } from "../api";
import * as S from "../state";
import type { CardItem } from "./types";

interface Props {
  card: CardItem;
  badge?: string;
  compact?: boolean;
  onOpen: (card: CardItem) => void;
  onAttach?: (card: CardItem) => void;
}

export function ConversationCard({ card, badge, compact = false, onOpen, onAttach }: Props) {
  const color = S.areaColor(card.area);
  return (
    <article
      class={`ask-card${compact ? " is-compact" : ""}`}
      style={{ "--card-color": color }}
      onClick={(e) => {
        if (e.shiftKey && onAttach) {
          e.preventDefault();
          onAttach(card);
        } else {
          onOpen(card);
        }
      }}
      title={onAttach ? "Click to read · Shift+click to attach with @" : "Click to read transcript"}
    >
      <div class="ask-card-accent" />
      <div class="ask-card-top">
        <span class="ask-card-topic">
          <span class="swatch" style={{ background: color }} />
          <span>{card.areaName || card.groupName}</span>
        </span>
        {badge ? (
          <span class={`ask-card-badge${badge === "read" ? " is-read" : ""}`}>{badge}</span>
        ) : (
          <span class="ask-card-year">{card.year}</span>
        )}
      </div>
      <h3 class="ask-card-title">{card.title}</h3>
      {!compact && card.snippet && <p class="ask-card-snippet">{card.snippet}</p>}
      <div class="ask-card-foot">
        <span>{fmt.compact(card.words)} words</span>
        <span>·</span>
        <span>{card.messages} msgs</span>
        {onAttach && (
          <button
            type="button"
            class="ask-card-ref-btn"
            aria-label={`Attach ${card.title} as reference`}
            onClick={(e) => {
              e.stopPropagation();
              onAttach(card);
            }}
          >
            @
          </button>
        )}
      </div>
    </article>
  );
}
