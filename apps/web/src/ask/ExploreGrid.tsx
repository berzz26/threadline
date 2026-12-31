import { useEffect, useState } from "preact/hooks";
import { BASE } from "../api";
import { Icon } from "../ui/icons";
import { ConversationCard } from "./ConversationCard";
import type { CardItem } from "./types";

const KINDS = [
  { id: "top", label: "Longest" },
  { id: "hot", label: "Active" },
  { id: "classic", label: "Revisited" },
  { id: "enduring", label: "Long-lived" },
  { id: "flash", label: "One-off" },
] as const;

interface Props {
  onOpenCard: (card: CardItem) => void;
  onAttachCard: (card: CardItem) => void;
}

export function ExploreGrid({ onOpenCard, onAttachCard }: Props) {
  const [kind, setKind] = useState<string>("top");
  const [query, setQuery] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [items, setItems] = useState<CardItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(query.trim()), 180);
    return () => clearTimeout(t);
  }, [query]);

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ kind, limit: "24", offset: "0" });
    if (debouncedQ) params.set("q", debouncedQ);
    fetch(`${BASE}/api/cards?${params.toString()}`, { signal: ctl.signal })
      .then(async (r) => {
        const text = await r.text();
        let data: any = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {}
        if (!r.ok || !data) {
          throw new Error(data?.error ?? (r.status === 404 ? "Restart server (make run api) to enable /api/cards" : `HTTP ${r.status}`));
        }
        return data;
      })
      .then((d) => {
        setItems(Array.isArray(d.items) ? d.items : []);
        setHasMore(Boolean(d.has_more));
        setOffset(Array.isArray(d.items) ? d.items.length : 0);
        setLoading(false);
      })
      .catch((e) => {
        if ((e as Error).name === "AbortError") return;
        setError(String((e as Error).message ?? e));
        setLoading(false);
      });
    return () => ctl.abort();
  }, [kind, debouncedQ]);

  const loadMore = async () => {
    if (loading || !hasMore) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ kind, limit: "24", offset: String(offset) });
      if (debouncedQ) params.set("q", debouncedQ);
      const r = await fetch(`${BASE}/api/cards?${params.toString()}`);
      const d = await r.json();
      const next: CardItem[] = Array.isArray(d.items) ? d.items : [];
      setItems((prev) => [...prev, ...next]);
      setHasMore(Boolean(d.has_more));
      setOffset((o) => o + next.length);
    } catch {}
    setLoading(false);
  };

  return (
    <div class="ask-explore">
      <div class="ask-search-wrap">
        <Icon name="search" size={15} />
        <input
          type="text"
          value={query}
          placeholder="Search your conversations…"
          spellcheck={false}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
        {query && (
          <button type="button" class="icon-btn" aria-label="Clear search" onClick={() => setQuery("")}>
            <Icon name="close" size={13} />
          </button>
        )}
      </div>

      {!debouncedQ && (
        <div class="ask-kinds" role="tablist" aria-label="Explore filters">
          {KINDS.map((k) => (
            <button
              key={k.id}
              type="button"
              role="tab"
              aria-selected={kind === k.id}
              class={`ask-kind-chip${kind === k.id ? " on" : ""}`}
              onClick={() => setKind(k.id)}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}

      {error && <div class="ask-error-banner">{error}</div>}

      {!error && !loading && items.length === 0 && (
        <div class="ask-empty-state">No conversations match “{debouncedQ}”.</div>
      )}

      <div class={`ask-masonry${loading && items.length === 0 ? " is-loading" : ""}`}>
        {items.map((card) => (
          <ConversationCard
            key={card.pid}
            card={card}
            onOpen={onOpenCard}
            onAttach={onAttachCard}
          />
        ))}
      </div>

      {hasMore && (
        <div class="ask-more-wrap">
          <button type="button" class="ask-more-btn" disabled={loading} onClick={loadMore}>
            {loading ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </div>
  );
}
