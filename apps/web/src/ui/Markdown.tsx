import { useMemo } from "preact/hooks";

/** Render inline markdown (`code`, **bold**) as safe Preact nodes (never raw HTML). */
export function InlineText({ text }: { text: string }) {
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

/** Render fenced code blocks, headings, quotes, and paragraphs safely without dangerouslySetInnerHTML. */
export function MessageBody({ body }: { body: string }) {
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
