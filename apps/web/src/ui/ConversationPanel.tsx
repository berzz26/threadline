import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import * as S from "../state";
import { Icon } from "./icons";
import { MessageBody } from "./Markdown";

interface ParsedMessage {
  role: "User" | "Assistant" | "Tool" | string;
  ts: string;
  body: string;
  model?: string;
}

const FM_RE = /^---\n[\s\S]*?\n---\n*/;
const MSG_SPLIT_RE = /^## (User|Assistant|Tool) — ([^\n]+)\n/gm;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const MODEL_RE = /<sub>\s*Model:\s*`([^`]+)`\s*<\/sub>/;

function parseConversationMarkdown(raw: string): ParsedMessage[] {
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

export function ConversationPanel() {
  const pid = S.openConvPid.value;
  const [raw, setRaw] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const detail = S.detail.value;
  const title = detail?.paper.pid === pid ? detail.paper.title : `Conversation #${pid}`;
  const area = detail?.paper.pid === pid ? detail.paper.area : null;
  const dateStr = detail?.paper.pid === pid ? detail.paper.date ?? String(detail.paper.year) : "";

  useEffect(() => {
    if (pid === null) return;
    const ctl = new AbortController();
    setRaw(null);
    setError(null);
    setCopied(false);
    scroller.current?.scrollTo(0, 0);
    fetch(`/api/conv/${pid}`, { signal: ctl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then((txt) => setRaw(txt))
      .catch((e) => {
        if ((e as Error).name !== "AbortError") setError(String((e as Error).message ?? e));
      });
    return () => ctl.abort();
  }, [pid]);

  const messages = useMemo(() => (raw ? parseConversationMarkdown(raw) : []), [raw]);

  if (pid === null) return null;

  const copyAll = async () => {
    if (!raw) return;
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {}
  };

  return (
    <div class="pane-left">
      <aside
        class="detail panel conv-panel"
        aria-label="Conversation transcript"
        style={area !== null ? { "--area": S.areaColor(area) } : undefined}
      >
        <div class="detail-scroll" ref={scroller}>
          <div class="detail-head conv-head">
            <span class="tag">
              {area !== null && <span class="swatch" style={{ background: S.areaColor(area) }} />}
              <span class="mini" style={{ color: "var(--ink)" }}>{title}</span>
            </span>
            <span style={{ display: "flex", gap: "2px", flex: "none" }}>
              <button
                class="icon-btn"
                aria-label="Copy markdown"
                data-tip={copied ? "Copied" : "Copy markdown"}
                data-tip-pos="bottom-end"
                disabled={!raw}
                onClick={copyAll}
              >
                <Icon name={copied ? "check" : "copy"} size={14} />
              </button>
              <a
                class="icon-btn"
                href={`/api/conv/${pid}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label="Open raw markdown"
                data-tip="Raw .md"
                data-tip-pos="bottom-end"
              >
                <Icon name="out" size={13} />
              </a>
              <button
                class="icon-btn close"
                aria-label="Close conversation"
                data-tip="Close"
                data-tip-pos="bottom-end"
                onClick={() => (S.openConvPid.value = null)}
              >
                <Icon name="close" size={14} weight={1.6} />
              </button>
            </span>
          </div>

          {dateStr && <div class="conv-meta">{dateStr} · {messages.length} turns</div>}

          {error && <p class="insight">Could not load conversation: {error}</p>}
          {!raw && !error && (
            <div style={{ marginTop: "12px" }}>
              <div class="skeleton" style={{ width: "60%" }} />
              <div class="skeleton" style={{ height: "48px", width: "100%" }} />
              <div class="skeleton" style={{ width: "80%" }} />
              <div class="skeleton" style={{ height: "72px", width: "100%" }} />
            </div>
          )}

          {raw && (
            <div class="conv-thread">
              {messages.map((m, idx) => (
                <article key={idx} class={`conv-msg ${m.role === "User" ? "is-user" : "is-asst"}`}>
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
