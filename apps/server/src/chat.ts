// Gemini recall chatbot backend.
// Reuses the exact same 5 memory tools as the MCP server, supports @-pinned
// conversations, topic/year scoping, and live SSE trace streaming.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, type Corpus } from "./corpus";
import { executeTool, TOOL_DEFS } from "./tools";

export const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const MAX_TOOL_ROUNDS = 6;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_PINNED = 3;
const PINNED_MAX_CHARS = 6000;

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
}

export interface TraceStep {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  durationMs: number;
  summary: string;
  pids: number[];
}

export interface ChatSource {
  pid: number;
  title: string;
  year: number;
  date: string;
  area: number;
  areaName: string;
  groupName: string;
  cites: number; // word count in the map schema
  words: number;
  messages: number;
  model: string;
  snippet: string;
  x: number;
  y: number;
  lvl: number;
  byline: string;
  read: boolean; // true if full/partial transcript was actually read
}

interface ChatRequestBody {
  messages?: ChatMessage[];
  pinned_pids?: number[];
  topic?: string;
  year_from?: number;
  year_to?: number;
  stream?: boolean;
}

function getGeminiApiKey(): string | null {
  const fromEnv = process.env.GEMINI_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const envFile = join(ROOT, ".env");
  if (!existsSync(envFile)) return null;
  try {
    const content = readFileSync(envFile, "utf8");
    const m = content.match(/^GEMINI_API_KEY=(.+)$/m);
    if (!m) return null;
    return m[1].trim().replace(/^["']|["']$/g, "") || null;
  } catch {
    return null;
  }
}

const BASE_SYSTEM_INSTRUCTION = `You are threadline, a personal memory assistant grounded strictly in the user's exported ChatGPT conversation archive.
Your job is to help the user recall decisions, code, debugging fixes, ideas, and context from their past ChatGPT conversations.

Rules:
- Always call search_conversations, browse_conversations, or list_topics before answering factual questions about the user's past chats (unless pinned conversations already completely answer it).
- When you find promising conversations, call get_conversation to actually read the transcript before quoting decisions or code. Use offset pagination if has_more is true and more context is needed.
- Use get_related_conversations when the user wants connected history or follow-up threads.
- Ground every claim in retrieved tool output. Cite conversation titles clearly.
- If the archive does not contain relevant information, say so plainly instead of guessing.
- Keep answers concise, crisp, and practical.`;

const FUNCTION_DECLARATIONS = TOOL_DEFS.map((t) => ({
  name: t.name,
  description: t.description,
  parameters: t.inputSchema,
}));

function buildJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function buildSources(corpus: Corpus, readPids: Set<number>, touchedPids: Set<number>): ChatSource[] {
  const orderedPids = [...readPids, ...[...touchedPids].filter((p) => !readPids.has(p))].slice(0, 24);
  if (!orderedPids.length) return [];
  const cards = corpus.cards(orderedPids);
  return cards.map((c) => ({
    pid: c.pid,
    title: c.title,
    year: c.year,
    date: c.date,
    area: c.area,
    areaName: c.areaName,
    groupName: c.groupName,
    cites: c.words,
    words: c.words,
    messages: c.messages,
    model: c.model,
    snippet: c.snippet,
    x: c.x,
    y: c.y,
    lvl: c.lvl,
    byline: `${c.model} · ${c.messages} msgs`,
    read: readPids.has(c.pid),
  }));
}

function buildEdges(corpus: Corpus, sources: ChatSource[]): [number, number][] {
  if (sources.length < 2) return [];
  const pidSet = new Set(sources.map((s) => s.pid));
  const seen = new Set<string>();
  const edges: [number, number][] = [];
  for (const s of sources) {
    const refs = corpus.refs.u32(s.pid, 0, 64);
    for (let i = 0; i < refs.length; i++) {
      const target = refs[i];
      if (target === s.pid || !pidSet.has(target)) continue;
      const key = `${s.pid}:${target}`;
      if (!seen.has(key)) {
        seen.add(key);
        edges.push([s.pid, target]);
      }
    }
  }
  return edges;
}

async function runAgent(
  corpus: Corpus,
  apiKey: string,
  body: ChatRequestBody,
  onProgress: (step: TraceStep, sources: ChatSource[], edges: [number, number][]) => void,
  signal?: AbortSignal,
): Promise<{ answer: string; trace: TraceStep[]; sources: ChatSource[]; edges: [number, number][]; model: string }> {
  const incoming = Array.isArray(body.messages) ? body.messages.slice(-16) : [];
  const contents: any[] = incoming.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.text ?? "").slice(0, 8000) }],
  }));

  const scopeNotes: string[] = [];
  const topicFilter = typeof body.topic === "string" && body.topic.trim() ? body.topic.trim() : undefined;
  const yearFrom = Number.isFinite(Number(body.year_from)) ? Number(body.year_from) : undefined;
  const yearTo = Number.isFinite(Number(body.year_to)) ? Number(body.year_to) : undefined;
  if (topicFilter) scopeNotes.push(`Prefer and pass topic="${topicFilter}" when calling search_conversations or browse_conversations.`);
  if (yearFrom !== undefined) scopeNotes.push(`Prefer year_from=${yearFrom} when searching.`);
  if (yearTo !== undefined) scopeNotes.push(`Prefer year_to=${yearTo} when searching.`);
  const systemInstruction = scopeNotes.length
    ? `${BASE_SYSTEM_INSTRUCTION}\n\nActive filters:\n- ${scopeNotes.join("\n- ")}`
    : BASE_SYSTEM_INSTRUCTION;

  const trace: TraceStep[] = [];
  const touchedPids = new Set<number>();
  const readPids = new Set<number>();

  // Pre-read @-referenced (pinned) conversations before the first model call.
  const pinnedRaw = Array.isArray(body.pinned_pids) ? body.pinned_pids : [];
  const pinnedPids = [...new Set(pinnedRaw.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0 && n < corpus.N))].slice(0, MAX_PINNED);

  if (pinnedPids.length) {
    const pinnedBlocks: string[] = [];
    for (const pid of pinnedPids) {
      const t0 = performance.now();
      const args = { pid, offset: 0, max_chars: PINNED_MAX_CHARS };
      const result = executeTool(corpus, "get_conversation", args);
      const durationMs = Math.round((performance.now() - t0) * 10) / 10;
      for (const p of result.pids) touchedPids.add(p);
      for (const p of result.readPids ?? []) readPids.add(p);
      const step: TraceStep = {
        step: trace.length + 1,
        tool: "get_conversation",
        args: { ...args, pinned: true },
        durationMs,
        summary: `Pinned · ${result.summary}`,
        pids: result.pids,
      };
      trace.push(step);
      {
        const curSources = buildSources(corpus, readPids, touchedPids);
        const curEdges = buildEdges(corpus, curSources);
        onProgress(step, curSources, curEdges);
      }
      const d = result.data as any;
      if (d?.content) {
        pinnedBlocks.push(`### Referenced conversation: "${d.title}" (pid:${d.pid}, ${d.date})\n\n${d.content}`);
      }
    }
    if (pinnedBlocks.length) {
      // Attach pinned context to the latest user turn.
      for (let i = contents.length - 1; i >= 0; i--) {
        if (contents[i].role === "user") {
          contents[i].parts.unshift({
            text: `The user explicitly attached the following past conversations for reference:\n\n${pinnedBlocks.join("\n\n---\n\n")}\n\n---\n\nUser question:`,
          });
          break;
        }
      }
    }
  }

  let finalAnswer = "";

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const geminiRes = await fetch(GEMINI_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents,
        tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
        generationConfig: { temperature: 0.2 },
      }),
      signal,
    });

    if (!geminiRes.ok) {
      const errText = await geminiRes.text();
      throw new Error(`Gemini API error (${geminiRes.status}): ${errText.slice(0, 400)}`);
    }

    const data = (await geminiRes.json()) as any;
    const parts: any[] = data?.candidates?.[0]?.content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall);

    if (!calls.length) {
      finalAnswer = parts
        .filter((p) => typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim();
      break;
    }

    contents.push({ role: "model", parts });

    const responseParts: any[] = [];
    for (const part of calls) {
      const fnName = String(part.functionCall.name ?? "");
      const fnArgs = { ...(part.functionCall.args ?? {}) } as Record<string, unknown>;
      if (fnName === "search_conversations" || fnName === "browse_conversations") {
        if (topicFilter && fnArgs.topic === undefined) fnArgs.topic = topicFilter;
        if (yearFrom !== undefined && fnArgs.year_from === undefined) fnArgs.year_from = yearFrom;
        if (yearTo !== undefined && fnArgs.year_to === undefined) fnArgs.year_to = yearTo;
      }

      const t0 = performance.now();
      const result = executeTool(corpus, fnName, fnArgs);
      const durationMs = Math.round((performance.now() - t0) * 10) / 10;

      for (const pid of result.pids) touchedPids.add(pid);
      for (const pid of result.readPids ?? []) readPids.add(pid);

      const step: TraceStep = {
        step: trace.length + 1,
        tool: fnName,
        args: fnArgs,
        durationMs,
        summary: result.summary,
        pids: result.pids,
      };
      trace.push(step);
      {
        const curSources = buildSources(corpus, readPids, touchedPids);
        const curEdges = buildEdges(corpus, curSources);
        onProgress(step, curSources, curEdges);
      }

      responseParts.push({
        functionResponse: {
          name: fnName,
          response: result.data,
        },
      });
    }

    contents.push({ role: "user", parts: responseParts });
  }

  if (!finalAnswer) {
    finalAnswer = "I reached the maximum number of lookup steps without finalizing an answer. Try narrowing your question or check the traced conversations below.";
  }

  const sources = buildSources(corpus, readPids, touchedPids);
  const edges = buildEdges(corpus, sources);
  return { answer: finalAnswer, trace, sources, edges, model: GEMINI_MODEL };
}

export async function handleChatRequest(corpus: Corpus, req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return buildJsonResponse({ error: "Method Not Allowed" }, 405);
  }

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return buildJsonResponse({ error: "GEMINI_API_KEY is not set in .env or environment." }, 503);
  }

  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return buildJsonResponse({ error: "Request body too large" }, 413);
  }

  let body: ChatRequestBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return buildJsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const incoming = Array.isArray(body.messages) ? body.messages : [];
  if (!incoming.length || !incoming.some((m) => m.role === "user" && typeof m.text === "string" && m.text.trim())) {
    return buildJsonResponse({ error: "Provide at least one user message." }, 400);
  }

  if (body.stream) {
    const encoder = new TextEncoder();
    const abortController = new AbortController();
    req.signal.addEventListener("abort", () => abortController.abort(), { once: true });

    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        try {
          const out = await runAgent(
            corpus,
            apiKey,
            body,
            (step, curSources, curEdges) => {
              send("trace", step);
              send("sources", curSources);
              send("edges", curEdges);
            },
            abortController.signal,
          );
          send("answer", { text: out.answer, model: out.model });
          send("sources", out.sources);
          send("edges", out.edges);
          send("done", { model: out.model, steps: out.trace.length });
        } catch (err) {
          send("error", { error: String((err as Error).message ?? err) });
        } finally {
          controller.close();
        }
      },
      cancel() {
        abortController.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  try {
    const out = await runAgent(corpus, apiKey, body, () => {}, req.signal);
    return buildJsonResponse(out, 200);
  } catch (err) {
    const msg = String((err as Error).message ?? err);
    return buildJsonResponse({ error: msg }, msg.startsWith("Gemini API error") ? 502 : 500);
  }
}
