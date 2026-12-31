import { useMemo } from "preact/hooks";

/** Render inline markdown (`code`, **bold**, *italic*) as safe Preact nodes (never raw HTML). */
export function InlineText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|(?<!\*)\*[^*\n]+\*(?!\*))/g);
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
          return <code key={i} class="conv-inline-code">{part.slice(1, -1)}</code>;
        }
        if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
          return <strong key={i}><InlineText text={part.slice(2, -2)} /></strong>;
        }
        if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
          return <em key={i}><InlineText text={part.slice(1, -1)} /></em>;
        }
        return part;
      })}
    </>
  );
}

type Block =
  | { type: "code"; lang: string; content: string }
  | { type: "heading"; level: number; text: string }
  | { type: "quote"; lines: string[] }
  | { type: "hr" }
  | { type: "ul"; items: ListItem[] }
  | { type: "ol"; items: ListItem[] }
  | { type: "p"; text: string };

interface ListItem {
  text: string;
  sub?: { type: "ul" | "ol"; items: string[] };
}

/** Expand inline star-separated Gemini outputs like `1. Foo * Bar: x * Baz: y` cleanly onto lines. */
function normalizeInlineBullets(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      // Only break when a line contains multiple ` * ` bullet separators outside bold/code.
      if (/^```/.test(line.trim())) return line;
      if (!/\s\*\s+(?=[A-Z*`"'(])/.test(line)) return line;
      // Preserve `**bold**` by splitting strictly on whitespace + single `*` + whitespace.
      const segments = line.split(/\s+\*\s+(?=\*\*|[A-Z`"'(])/);
      if (segments.length <= 1) return line;
      return [segments[0], ...segments.slice(1).map((s) => `  - ${s.trim()}`)].join("\n");
    })
    .join("\n");
}

function parseBlocks(raw: string): Block[] {
  const blocks: Block[] = [];
  const codeRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;

  const parseProse = (prose: string) => {
    const lines = normalizeInlineBullets(prose).split("\n");
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        i++;
        continue;
      }

      if (/^([-*_]){3,}$/.test(trimmed)) {
        blocks.push({ type: "hr" });
        i++;
        continue;
      }

      const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        blocks.push({ type: "heading", level: hm[1].length, text: hm[2] });
        i++;
        continue;
      }

      if (/^>\s*/.test(trimmed)) {
        const qLines: string[] = [];
        while (i < lines.length && /^>\s*/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s*/, ""));
          i++;
        }
        blocks.push({ type: "quote", lines: qLines });
        continue;
      }

      // Ordered list (with optional indented sub-bullets)
      if (/^\d+[.)]\s+/.test(trimmed)) {
        const items: ListItem[] = [];
        while (i < lines.length) {
          const cur = lines[i];
          const ct = cur.trim();
          if (!ct) {
            // peek next non-empty line to decide whether list continues
            let k = i + 1;
            while (k < lines.length && !lines[k].trim()) k++;
            if (k < lines.length && (/^\d+[.)]\s+/.test(lines[k].trim()) || /^ {2,}[-*•]\s+/.test(lines[k]))) {
              i = k;
              continue;
            }
            break;
          }
          const om = ct.match(/^\d+[.)]\s+(.+)$/);
          if (om) {
            items.push({ text: om[1] });
            i++;
            continue;
          }
          const subMatch = cur.match(/^\s+[-*•]\s+(.+)$/) ?? (items.length && /^[-*•]\s+(.+)$/.test(ct) ? ct.match(/^[-*•]\s+(.+)$/) : null);
          if (subMatch && items.length) {
            const parent = items[items.length - 1];
            if (!parent.sub) parent.sub = { type: "ul", items: [] };
            parent.sub.items.push(subMatch[1]);
            i++;
            continue;
          }
          break;
        }
        blocks.push({ type: "ol", items });
        continue;
      }

      // Unordered list (with optional indented sub-bullets)
      if (/^[-*•]\s+/.test(trimmed)) {
        const items: ListItem[] = [];
        while (i < lines.length) {
          const cur = lines[i];
          const ct = cur.trim();
          if (!ct) {
            let k = i + 1;
            while (k < lines.length && !lines[k].trim()) k++;
            if (k < lines.length && /^[-*•]\s+/.test(lines[k].trim())) {
              i = k;
              continue;
            }
            break;
          }
          const indent = cur.match(/^(\s*)/)?.[1].length ?? 0;
          const um = ct.match(/^[-*•]\s+(.+)$/);
          if (um && indent >= 2 && items.length) {
            const parent = items[items.length - 1];
            if (!parent.sub) parent.sub = { type: "ul", items: [] };
            parent.sub.items.push(um[1]);
            i++;
            continue;
          }
          if (um) {
            items.push({ text: um[1] });
            i++;
            continue;
          }
          break;
        }
        blocks.push({ type: "ul", items });
        continue;
      }

      // Regular paragraph
      const pLines: string[] = [];
      while (i < lines.length) {
        const ct = lines[i].trim();
        if (!ct || /^(#{1,4}\s+|>\s*|[-*•]\s+|\d+[.)]\s+|([-*_]){3,}$)/.test(ct)) break;
        pLines.push(ct);
        i++;
      }
      if (pLines.length) blocks.push({ type: "p", text: pLines.join(" ") });
    }
  };

  for (const m of raw.matchAll(codeRe)) {
    const idx = m.index ?? 0;
    if (idx > last) parseProse(raw.slice(last, idx));
    blocks.push({ type: "code", lang: m[1] || "", content: m[2].replace(/\n$/, "") });
    last = idx + m[0].length;
  }
  if (last < raw.length) parseProse(raw.slice(last));
  return blocks;
}

/** Render markdown blocks cleanly and safely without dangerouslySetInnerHTML. */
export function MessageBody({ body }: { body: string }) {
  const blocks = useMemo(() => parseBlocks(body), [body]);

  return (
    <div class="md-prose">
      {blocks.map((b, i) => {
        switch (b.type) {
          case "code":
            return (
              <pre key={i} class="conv-code">
                {b.lang && <span class="conv-lang">{b.lang}</span>}
                <code>{b.content}</code>
              </pre>
            );
          case "heading":
            return (
              <h4 key={i} class="md-heading">
                <InlineText text={b.text} />
              </h4>
            );
          case "quote":
            return (
              <blockquote key={i} class="conv-quote">
                {b.lines.map((l, j) => (
                  <p key={j}><InlineText text={l} /></p>
                ))}
              </blockquote>
            );
          case "hr":
            return <hr key={i} class="md-hr" />;
          case "ul":
            return (
              <ul key={i} class="md-ul">
                {b.items.map((item, j) => (
                  <li key={j}>
                    <InlineText text={item.text} />
                    {item.sub && (
                      <ul class="md-ul md-sub">
                        {item.sub.items.map((s, k) => (
                          <li key={k}><InlineText text={s} /></li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={i} class="md-ol">
                {b.items.map((item, j) => (
                  <li key={j}>
                    <InlineText text={item.text} />
                    {item.sub && (
                      <ul class="md-ul md-sub">
                        {item.sub.items.map((s, k) => (
                          <li key={k}><InlineText text={s} /></li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ol>
            );
          case "p":
            return (
              <p key={i} class="md-p">
                <InlineText text={b.text} />
              </p>
            );
        }
      })}
    </div>
  );
}
