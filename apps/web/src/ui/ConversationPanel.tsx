import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import * as S from "../state";
import { Icon } from "./icons";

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

/** Render inline markdown (`code`, **bold**) as safe Preact nodes (never raw HTML). */
function InlineText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/g);
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          return <code key={i} class="conv-inline-code">{part.slice(1, -1)}</code>;
        }
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          return <strong key={i}>{part.slice(2, -2)}</strong>;
        }
        return part;
      })}
    </>
  );
}

/** Render fenced code blocks and paragraphs safely without dangerouslySetInnerHTML. */
function MessageBody({ body }: { body: string }) {
  const blocks = useMemo(() => {
    const re = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    const res: ({ type: "code"; lang: string; content: string } | { type: "text"; content: string })[] = [];
    let last = 0;
    for (const m of body.matchAll(re)) {
      const idx = m.index ?? 0;
      if (idx > last) {
        const txt = body.slice(last, idx).trim();
        if (txt) res.push({ type: "text", content: txt });
      }
      res.push({ type: "code", lang: m[1] || "", content: m[2].replace(/\n$/, "") });
      last = idx + m[0].length;
    }
    if (last < body.length) {
      const txt = body.slice(last).trim();
      if (txt) res.push({ type: "text", content: txt });
    }
    return res;
  }, [body]);

  return (
    <div class="conv-body">
      {blocks.map((b, i) => {
        if (b.type === "code") {
          return (
            <pre key={i} class="conv-code">
              {b.lang && <span class="conv-lang">{b.lang}</span>}
              <code>{b.content}</code>
            </pre>
          );
        }
        return b.content.split(/\n{2,}/).map((para, j) => {
          const trimmed = para.trim();
          if (!trimmed) return null;
          if (/^#{1,4}\s+/.test(trimmed)) {
            return (
              <h4 key={`${i}-${j}`} class="conv-heading">
                <InlineText text={trimmed.replace(/^#{1,4}\s+/, "")} />
              </h4>
            );
          }
          if (/^>\s*/.test(trimmed)) {
            return (
              <blockquote key={`${i}-${j}`} class="conv-quote">
                <InlineText text={trimmed.replace(/^>\s*/gm, "")} />
              </blockquote>
            );
          }
          return (
            <p key={`${i}-${j}`} class="conv-p">
              <InlineText text={trimmed} />
            </p>
          );
        });
      })}
    </div>
  );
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
