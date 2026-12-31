import { useMemo, useState } from "preact/hooks";
import { Icon } from "../ui/icons";
import type { SavedChat } from "./types";

interface Props {
  chats: SavedChat[];
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
}

function fmtDate(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function HistoryTab({ chats, onSelect, onDelete }: Props) {
  const [q, setQ] = useState("");
  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return chats;
    return chats.filter(
      (c) =>
        c.title.toLowerCase().includes(term) ||
        c.turns.some((t) => t.text.toLowerCase().includes(term)),
    );
  }, [chats, q]);

  return (
    <div class="ask-history">
      <div class="ask-search-wrap">
        <Icon name="search" size={15} />
        <input
          type="text"
          value={q}
          placeholder="Filter saved recall chats…"
          spellcheck={false}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
        />
      </div>

      {filtered.length === 0 ? (
        <div class="ask-empty-state">
          {chats.length === 0
            ? "No saved chats yet. Ask a question below to start your first recall thread."
            : "No saved chats match your filter."}
        </div>
      ) : (
        <div class="ask-history-list">
          {filtered.map((chat) => {
            const sources = new Set<number>();
            for (const t of chat.turns) {
              for (const s of t.sources ?? []) sources.add(s.pid);
            }
            const userTurns = chat.turns.filter((t) => t.role === "user").length;
            return (
              <div key={chat.id} class="ask-history-row" onClick={() => onSelect(chat.id)}>
                <div class="ask-history-main">
                  <div class="ask-history-title">{chat.title}</div>
                  <div class="ask-history-meta">
                    <span>{fmtDate(chat.updatedAt)}</span>
                    <span>·</span>
                    <span>{userTurns} question{userTurns === 1 ? "" : "s"}</span>
                    <span>·</span>
                    <span>{sources.size} source{sources.size === 1 ? "" : "s"}</span>
                  </div>
                </div>
                <button
                  type="button"
                  class="icon-btn ask-history-del"
                  aria-label="Delete chat"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDelete(chat.id);
                  }}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
