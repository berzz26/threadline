import { useEffect, useRef, useState } from "preact/hooks";
import { api, type Brief } from "../api";
import * as S from "../state";
import { Icon } from "../ui/icons";

const SUGGESTIONS = [
  "What did I decide about PebbleFS?",
  "Summarize my ESP32 / DripSafe threads",
  "Find my older Linux or Docker fixes",
];

export interface PinnedRef {
  pid: number;
  title: string;
  area: number;
}

interface Props {
  showSuggestions: boolean;
  busy: boolean;
  pinned: PinnedRef[];
  topic: string;
  yearFrom: string;
  onRemovePinned: (pid: number) => void;
  onAddPinned: (ref: PinnedRef) => void;
  onTopicChange: (topic: string) => void;
  onYearChange: (year: string) => void;
  onSend: (text: string) => void;
  onStop: () => void;
}

export function Composer({
  showSuggestions,
  busy,
  pinned,
  topic,
  yearFrom,
  onRemovePinned,
  onAddPinned,
  onTopicChange,
  onYearChange,
  onSend,
  onStop,
}: Props) {
  const [text, setText] = useState("");
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionHits, setMentionHits] = useState<Brief[]>([]);
  const [mentionIdx, setMentionIdx] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const groups = S.meta.value?.groups ?? [];
  const y0 = S.meta.value?.y0 ?? 2023;
  const lastYear = S.meta.value?.lastYear ?? 2026;

  // Detect `@query` at the end of the current text for inline conversation references.
  useEffect(() => {
    const m = text.match(/(?:^|\s)@([^\s@]{0,30})$/);
    if (m) {
      setMentionQuery(m[1]);
    } else {
      setMentionQuery(null);
      setMentionHits([]);
    }
  }, [text]);

  useEffect(() => {
    if (mentionQuery === null) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      const q = mentionQuery.trim();
      if (!q) {
        api.search("the", ctl.signal).then((r) => { setMentionHits(r.slice(0, 6)); setMentionIdx(0); }).catch(() => {});
      } else {
        api.search(q, ctl.signal).then((r) => { setMentionHits(r.slice(0, 8)); setMentionIdx(0); }).catch(() => {});
      }
    }, 100);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [mentionQuery]);

  const pickMention = (b: Brief) => {
    onAddPinned({ pid: b.pid, title: b.title, area: b.area });
    setText((prev) => prev.replace(/(?:^|\s)@([^\s@]{0,30})$/, " ").trimStart());
    setMentionQuery(null);
    setMentionHits([]);
    textareaRef.current?.focus();
  };

  const submit = () => {
    const clean = text.trim();
    if (!clean || busy) return;
    onSend(clean);
    setText("");
    setMentionQuery(null);
  };

  const years: number[] = [];
  for (let y = lastYear; y >= y0; y--) years.push(y);

  return (
    <div class="ask-composer-dock">
      <div class="ask-composer-inner">
        {mentionQuery !== null && mentionHits.length > 0 && (
          <div class="ask-mention-pop" role="listbox" aria-label="Attach conversation">
            {mentionHits.map((h, i) => (
              <button
                key={h.pid}
                type="button"
                class={`ask-mention-item${i === mentionIdx ? " active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickMention(h);
                }}
              >
                <span class="swatch" style={{ background: S.areaColor(h.area) }} />
                <span class="ask-mention-title">{h.title}</span>
                <span class="ask-mention-meta">{h.year}</span>
              </button>
            ))}
          </div>
        )}

        {showSuggestions && (
          <div class="ask-suggestions">
            {SUGGESTIONS.map((s) => (
              <button key={s} type="button" class="ask-suggestion" onClick={() => onSend(s)}>
                <Icon name="links" size={12} />
                <span>{s}</span>
              </button>
            ))}
          </div>
        )}

        <div class="ask-composer">
          {pinned.length > 0 && (
            <div class="ask-refs-row">
              {pinned.map((p) => (
                <span key={p.pid} class="ask-ref-chip">
                  <span class="swatch" style={{ background: S.areaColor(p.area) }} />
                  <span class="ask-ref-chip-text">{p.title}</span>
                  <button type="button" aria-label={`Remove ${p.title}`} onClick={() => onRemovePinned(p.pid)}>
                    <Icon name="close" size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={text}
            rows={2}
            placeholder="Ask about your past chats or reference one using @…"
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            onKeyDown={(e) => {
              if (mentionQuery !== null && mentionHits.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMentionIdx((i) => (i + 1) % mentionHits.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setMentionIdx((i) => (i - 1 + mentionHits.length) % mentionHits.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  pickMention(mentionHits[mentionIdx]);
                  return;
                }
                if (e.key === "Escape") {
                  setMentionQuery(null);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />

          <div class="ask-composer-bar">
            <span class="ask-meta-chip">
              <Icon name="chat" size={12} />
              <span>gemini-3.5-flash-lite</span>
            </span>

            <select
              class="ask-meta-select"
              aria-label="Filter by topic"
              value={topic}
              onChange={(e) => onTopicChange((e.target as HTMLSelectElement).value)}
            >
              <option value="">All topics</option>
              {groups.map((g) => (
                <option key={g.id} value={g.name}>{g.name}</option>
              ))}
            </select>

            <select
              class="ask-meta-select"
              aria-label="Filter from year"
              value={yearFrom}
              onChange={(e) => onYearChange((e.target as HTMLSelectElement).value)}
            >
              <option value="">All years</option>
              {years.map((y) => (
                <option key={y} value={String(y)}>From {y}</option>
              ))}
            </select>

            <span class="ask-bar-spacer" />

            {pinned.length < 3 && (
              <button
                type="button"
                class="ask-meta-chip"
                style={{ cursor: "pointer" }}
                title="Type @ to attach a conversation"
                onClick={() => {
                  setText((prev) => (prev.endsWith(" ") || !prev ? prev + "@" : prev + " @"));
                  textareaRef.current?.focus();
                }}
              >
                <span>@ Refs ({pinned.length}/3)</span>
              </button>
            )}

            {busy ? (
              <button type="button" class="ask-send-btn" aria-label="Stop" onClick={onStop}>
                <Icon name="pause" size={13} />
              </button>
            ) : (
              <button type="button" class="ask-send-btn" aria-label="Send" disabled={!text.trim()} onClick={submit}>
                <Icon name="plus" size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
