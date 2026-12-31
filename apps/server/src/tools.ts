// Single tool engine shared by both the MCP server (HTTP + stdio) and the Gemini 2.5 Flash chatbot.
import { cleanMarkdownForLLM, type Corpus } from "./corpus";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  data: unknown;
  summary: string;
  pids: number[];
  readPids?: number[];
}

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "search_conversations",
    description: "Search the user's exported ChatGPT conversation archive using full-text search (title, model, and prompt snippets). Use this first to locate relevant past conversations.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or phrase to search for." },
        limit: { type: "integer", description: "Max results to return (1-30, default 10)." },
        topic: { type: "string", description: "Optional topic group name or id filter (from list_topics)." },
        year_from: { type: "integer", description: "Optional minimum year (e.g. 2024)." },
        year_to: { type: "integer", description: "Optional maximum year (e.g. 2026)." },
      },
      required: ["query"],
    },
  },
  {
    name: "get_conversation",
    description: "Read the cleaned Markdown transcript of a specific ChatGPT conversation by pid. Supports pagination (offset/max_chars) and role filtering so long chats fit cleanly in context.",
    inputSchema: {
      type: "object",
      properties: {
        pid: { type: "integer", description: "Conversation ID (pid) returned by search or browse." },
        offset: { type: "integer", description: "Character offset into the cleaned transcript (default 0)." },
        max_chars: { type: "integer", description: "Maximum characters to return (500-60000, default 16000)." },
        role: { type: "string", enum: ["all", "user", "assistant"], description: "Filter by message role (default 'all')." },
      },
      required: ["pid"],
    },
  },
  {
    name: "get_related_conversations",
    description: "Find semantically related conversations connected to a given pid in the conversation graph (earlier context, later follow-ups, or multi-hop context chain).",
    inputSchema: {
      type: "object",
      properties: {
        pid: { type: "integer", description: "Conversation ID (pid)." },
        direction: { type: "string", enum: ["earlier", "later", "both", "chain"], description: "Graph direction to traverse (default 'both')." },
        limit: { type: "integer", description: "Max related conversations to return (1-30, default 10)." },
      },
      required: ["pid"],
    },
  },
  {
    name: "list_topics",
    description: "List all topic groups and sub-areas in the conversation archive with conversation counts and year range.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "browse_conversations",
    description: "Browse curated lists of conversations: longest, active, revisited, long_lived, or one_off.",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["longest", "active", "revisited", "long_lived", "one_off"], description: "List kind (default 'longest')." },
        topic: { type: "string", description: "Optional topic group name or id." },
        year_from: { type: "integer", description: "Optional minimum year." },
        year_to: { type: "integer", description: "Optional maximum year." },
        limit: { type: "integer", description: "Max results (1-30, default 10)." },
      },
    },
  },
];

const KIND_MAP: Record<string, string> = {
  longest: "top",
  top: "top",
  active: "hot",
  hot: "hot",
  revisited: "classic",
  classic: "classic",
  long_lived: "enduring",
  enduring: "enduring",
  one_off: "flash",
  flash: "flash",
};

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function resolveGroupId(corpus: Corpus, topic: unknown): number | null {
  if (topic === undefined || topic === null || topic === "") return null;
  const s = String(topic).trim().toLowerCase();
  if (/^\d+$/.test(s)) {
    const id = Number(s);
    if (corpus.GROUP_NAME.has(id)) return id;
  }
  for (const [id, name] of corpus.GROUP_NAME) {
    if (name.toLowerCase() === s || name.toLowerCase().includes(s)) return id;
  }
  return null;
}

function formatBrief(corpus: Corpus, r: any) {
  const areaId = Number(r.area);
  const groupId = corpus.AREA_GROUP[areaId];
  return {
    pid: Number(r.pid),
    title: String(r.title),
    year: Number(r.year),
    words: Number(r.cites),
    messages: Number(r.n_authors ?? 0),
    model: String(r.venue ?? "unknown"),
    topic: corpus.GROUP_NAME.get(groupId) ?? "",
    area: corpus.AREA_NAME.get(areaId) ?? "",
    preview: String(r.byline ?? ""),
  };
}

export function executeTool(corpus: Corpus, name: string, rawArgs: Record<string, unknown> = {}): ToolResult {
  const args = rawArgs ?? {};

  if (name === "search_conversations") {
    const query = String(args.query ?? "").trim();
    if (!query) return { data: { error: "query is required" }, summary: "Missing query", pids: [] };
    const limit = clampInt(args.limit, 10, 1, 30);
    const groupId = resolveGroupId(corpus, args.topic);
    const yearFrom = args.year_from !== undefined ? clampInt(args.year_from, corpus.meta.y0, 1900, 2100) : null;
    const yearTo = args.year_to !== undefined ? clampInt(args.year_to, corpus.meta.lastYear, 1900, 2100) : null;

    let rows = corpus.search(query, 50);
    rows = rows.filter((r: any) => {
      if (groupId !== null && corpus.AREA_GROUP[r.area] !== groupId) return false;
      if (yearFrom !== null && r.year < yearFrom) return false;
      if (yearTo !== null && r.year > yearTo) return false;
      return true;
    });
    const sliced = rows.slice(0, limit);
    const items = sliced.map((r: any) => formatBrief(corpus, r));
    return {
      data: { query, total_matched: rows.length, results: items },
      summary: `${items.length} hit${items.length === 1 ? "" : "s"} for "${query}"`,
      pids: items.map((i) => i.pid),
    };
  }

  if (name === "get_conversation") {
    const pid = clampInt(args.pid, -1, -1, corpus.N);
    if (pid < 0 || pid >= corpus.N) {
      return { data: { error: `Invalid pid: ${String(args.pid)}` }, summary: `Invalid pid ${String(args.pid)}`, pids: [] };
    }
    const conv = corpus.readConversation(pid);
    if (!conv) {
      return { data: { error: `Conversation ${pid} not found on disk` }, summary: `Conversation #${pid} unavailable`, pids: [] };
    }
    const roleRaw = String(args.role ?? "all");
    const role: "all" | "user" | "assistant" = roleRaw === "user" || roleRaw === "assistant" ? roleRaw : "all";
    const cleaned = cleanMarkdownForLLM(conv.markdown, role);
    const offset = clampInt(args.offset, 0, 0, Math.max(0, cleaned.length));
    const maxChars = clampInt(args.max_chars, 16000, 500, 60000);
    const content = cleaned.slice(offset, offset + maxChars);
    const nextOffset = offset + content.length;
    const hasMore = nextOffset < cleaned.length;
    return {
      data: {
        pid: conv.pid,
        title: conv.title,
        date: conv.date,
        model: conv.model,
        topic: conv.groupName,
        area: conv.areaName,
        words: conv.words,
        messages: conv.messages,
        role,
        offset,
        total_chars: cleaned.length,
        has_more: hasMore,
        next_offset: hasMore ? nextOffset : null,
        content,
      },
      summary: `Read "${conv.title}" (${Math.round(content.length / 100) / 10}K chars${hasMore ? `, offset ${offset}` : ""})`,
      pids: [conv.pid],
      readPids: [conv.pid],
    };
  }

  if (name === "get_related_conversations") {
    const pid = clampInt(args.pid, -1, -1, corpus.N);
    if (pid < 0 || pid >= corpus.N) {
      return { data: { error: `Invalid pid: ${String(args.pid)}` }, summary: `Invalid pid ${String(args.pid)}`, pids: [] };
    }
    const dir = String(args.direction ?? "both");
    const limit = clampInt(args.limit, 10, 1, 30);

    if (dir === "chain") {
      const chain = corpus.lineage(pid);
      const items = chain.items.slice(0, limit).map((r: any) => formatBrief(corpus, r));
      return {
        data: { pid, direction: "chain", results: items },
        summary: `${items.length} context-chain links for #${pid}`,
        pids: [pid, ...items.map((i) => i.pid)],
      };
    }

    const earlier = dir === "earlier" || dir === "both" ? corpus.briefs(corpus.refs.u32(pid, 0, limit)).map((r: any) => ({ ...formatBrief(corpus, r), relation: "earlier" })) : [];
    const later = dir === "later" || dir === "both" ? corpus.briefs(corpus.cited.u32(pid, 0, limit)).map((r: any) => ({ ...formatBrief(corpus, r), relation: "later" })) : [];
    const results = [...earlier, ...later].slice(0, limit);
    return {
      data: {
        pid,
        direction: dir,
        total_earlier: corpus.refs.count(pid),
        total_later: corpus.cited.count(pid),
        results,
      },
      summary: `${results.length} related links for #${pid}`,
      pids: [pid, ...results.map((i) => i.pid)],
    };
  }

  if (name === "list_topics") {
    const counts = new Map<number, number>();
    for (let i = 0; i < corpus.N; i++) {
      const a = corpus.AREA[i];
      counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    const groups = corpus.meta.groups.map((g: any) => ({
      id: g.id,
      name: g.name,
      sub_areas: corpus.meta.areas
        .filter((a: any) => a.group === g.id)
        .map((a: any) => ({ id: a.id, name: a.name, conversations: counts.get(a.id) ?? 0 })),
    }));
    return {
      data: {
        total_conversations: corpus.N,
        total_links: corpus.meta.edges,
        years: [corpus.meta.y0, corpus.meta.lastYear],
        groups,
      },
      summary: `${groups.length} topics (${corpus.N.toLocaleString()} conversations)`,
      pids: [],
    };
  }

  if (name === "browse_conversations") {
    const kindKey = String(args.kind ?? "longest").toLowerCase();
    const mapped = KIND_MAP[kindKey] ?? "top";
    const groupId = resolveGroupId(corpus, args.topic);
    const from = args.year_from !== undefined ? clampInt(args.year_from, corpus.meta.y0, 1900, 2100) : corpus.meta.y0;
    const to = args.year_to !== undefined ? clampInt(args.year_to, corpus.meta.lastYear, 1900, 2100) : corpus.meta.lastYear;
    const limit = clampInt(args.limit, 10, 1, 30);
    const pids = corpus.list(mapped, groupId, from, to, limit);
    const items = corpus.briefs(pids).map((r: any) => formatBrief(corpus, r));
    return {
      data: { kind: kindKey, results: items },
      summary: `${items.length} "${kindKey}" conversations`,
      pids: items.map((i) => i.pid),
    };
  }

  return { data: { error: `Unknown tool: ${name}` }, summary: `Unknown tool ${name}`, pids: [] };
}
