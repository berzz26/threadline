import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { BASE } from "../api";
import * as S from "../state";
import { Icon } from "../ui/icons";
import { MessageBody } from "../ui/Markdown";

interface ParsedMessage {
  role: string;
  ts: string;
  body: string;
  model?: string;
}

const FM_RE = /^---\n[\s\S]*?\n---\n*/;
const MSG_SPLIT_RE = /^## (User|Assistant|Tool) — ([^\n]+)\n/gm;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const MODEL_RE = /<sub>\s*Model:\s*`([^`]+)`\s*<\/sub>/;

function parseConversation(raw: string): ParsedMessage[] {
  const withoutFm = raw.replace(FM_RE, "");
  const matches = [...withoutFm.matchAll(MSG_SPLIT_RE)];
  if (!matches.length) {
    const cleaned = withoutFm.replace(COMMENT_RE, "").trim();
    return cleaned ? [{ role: "Assistant", ts: "", body: cleaned }] : [];
  }
  const out: ParsedMessage[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? withoutFm.length) : withoutFm.length;
    let body = withoutFm.slice(start, end).replace(COMMENT_RE, "");
    const modelMatch = body.match(MODEL_RE);
    const model = modelMatch ? modelMatch[1] : undefined;
    body = body.replace(MODEL_RE, "").trim();
    if (!body) continue;
    out.push({ role: m[1], ts: m[2].trim(), body, model });
  }
  return out;
}

interface Props {
  pid: number;
  title?: string;
  area?: number;
  onClose: () => void;
  onAttach?: () => void;
}

export function TranscriptDrawer({ pid, title, area, onClose, onAttach }: Props) {
  const [raw, setRaw] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ctl = new AbortController();
    setRaw(null);
    setError(null);
    setCopied(false);
    scroller.current?.scrollTo(0, 0);
    fetch(`${BASE}/api/conv/${pid}`, { signal: ctl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then(setRaw)
      .catch((e) => {
        if ((e as Error).name !== "AbortError") setError(String((e as Error).message ?? e));
      });
    return () => ctl.abort();
  }, [pid]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const messages = useMemo(() => (raw ? parseConversation(raw) : []), [raw]);

  const copyAll = async () => {
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div class="ask-drawer-backdrop" onClick={onClose}>
      <aside
        class="ask-drawer"
        aria-label="Conversation transcript"
        onClick={(e) => e.stopPropagation()}
        style={area !== undefined ? { "--area": S.areaColor(area) } : undefined}
      >
        <div class="detail-scroll" ref={scroller}>
          <div class="detail-head conv-head">
            <span class="tag">
              {area !== undefined && <span class="swatch" style={{ background: S.areaColor(area) }} />}
              <span class="mini" style={{ color: "var(--ink)" }}>{title ?? `Conversation #${pid}`}</span>
            </span>
            <span style={{ display: "flex", gap: "3px", flex: "none" }}>
              {onAttach && (
                <button type="button" class="icon-btn" title="Attach as @ reference" onClick={onAttach}>
                  <span style={{ fontWeight: 600, fontSize: "12px" }}>@</span>
                </button>
              )}
              <button type="button" class="icon-btn" title={copied ? "Copied" : "Copy markdown"} disabled={!raw} onClick={copyAll}>
                <Icon name={copied ? "check" : "copy"} size={14} />
              </button>
              <a class="icon-btn" href={`${BASE}/api/conv/${pid}`} target="_blank" rel="noopener noreferrer" title="Raw .md">
                <Icon name="out" size={13} />
              </a>
              <button type="button" class="icon-btn close" aria-label="Close" onClick={onClose}>
                <Icon name="close" size={14} weight={1.6} />
              </button>
            </span>
          </div>

          {raw && <div class="conv-meta">{messages.length} turns</div>}
          {error && <div class="ask-error-banner">Could not load conversation: {error}</div>}
          {!raw && !error && (
            <div style={{ marginTop: "12px" }}>
              <div class="skeleton" style={{ width: "60%" }} />
              <div class="skeleton" style={{ height: "54px", width: "100%" }} />
              <div class="skeleton" style={{ width: "80%" }} />
              <div class="skeleton" style={{ height: "72px", width: "100%" }} />
            </div>
          )}

          {raw && (
            <div class="conv-thread">
              {messages.map((m, i) => (
                <article key={i} class={`conv-msg ${m.role === "User" ? "is-user" : "is-asst"}`}>
                  <div class="conv-msg-head">
                    <span class="conv-role">{m.role === "User" ? "You" : m.role}</span>
                    {m.model && <span class="conv-model">{m.model}</span>}
                  </div>
                  <MessageBody body={m.body} />
                </article>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
