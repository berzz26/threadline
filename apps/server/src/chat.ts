// Gemini 2.5 Flash recall chatbot backend.
// Reuses the exact same 5 memory tools as the MCP server and returns an exact visual trace.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, type Corpus } from "./corpus";
import { executeTool, TOOL_DEFS } from "./tools";

export const GEMINI_MODEL = process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const MAX_TOOL_ROUNDS = 6;
const MAX_BODY_BYTES = 128 * 1024;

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
  area: number;
  areaName: string;
  cites: number; // word count in the map schema
  x: number;
  y: number;
  lvl: number;
  byline: string;
  read: boolean; // true if full/partial transcript was actually read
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

const SYSTEM_INSTRUCTION = `You are threadline, a personal memory assistant grounded strictly in the user's exported ChatGPT conversation archive.
Your job is to help the user recall decisions, code, debugging fixes, ideas, and context from their past ChatGPT conversations.

Rules:
- Always call search_conversations, browse_conversations, or list_topics before answering factual questions about the user's past chats.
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

export async function handleChatRequest(corpus: Corpus, req: Request): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }

  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return new Response(
      JSON.stringify({ error: "GEMINI_API_KEY is not set in .env or environment." }),
      { status: 503, headers: { "content-type": "application/json; charset=utf-8" } },
    );
  }

  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return new Response(JSON.stringify({ error: "Request body too large" }), {
      status: 413,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  let body: { messages?: ChatMessage[] };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const incoming = Array.isArray(body.messages) ? body.messages.slice(-16) : [];
  if (!incoming.length || !incoming.some((m) => m.role === "user" && typeof m.text === "string" && m.text.trim())) {
    return new Response(JSON.stringify({ error: "Provide at least one user message." }), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const contents: any[] = incoming.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.text ?? "").slice(0, 8000) }],
  }));

  const trace: TraceStep[] = [];
  const touchedPids = new Set<number>();
  const readPids = new Set<number>();
  let finalAnswer = "";

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const geminiRes = await fetch(GEMINI_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
          contents,
          tools: [{ functionDeclarations: FUNCTION_DECLARATIONS }],
          generationConfig: {
            temperature: 0.2,
          },
        }),
      });

      if (!geminiRes.ok) {
        const errText = await geminiRes.text();
        return new Response(
          JSON.stringify({ error: `Gemini API error (${geminiRes.status}): ${errText.slice(0, 400)}` }),
          { status: 502, headers: { "content-type": "application/json; charset=utf-8" } },
        );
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

      // Append model's function-call turn verbatim (preserves thoughtSignature if present).
      contents.push({ role: "model", parts });

      const responseParts: any[] = [];
      for (const part of calls) {
        const fnName = String(part.functionCall.name ?? "");
        const fnArgs = (part.functionCall.args ?? {}) as Record<string, unknown>;
        const t0 = performance.now();
        const result = executeTool(corpus, fnName, fnArgs);
        const durationMs = Math.round((performance.now() - t0) * 10) / 10;

        for (const pid of result.pids) touchedPids.add(pid);
        for (const pid of result.readPids ?? []) readPids.add(pid);

        trace.push({
          step: trace.length + 1,
          tool: fnName,
          args: fnArgs,
          durationMs,
          summary: result.summary,
          pids: result.pids,
        });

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

    // Prioritize conversations that were actually read, then other matched/related ones.
    const orderedPids = [...readPids, ...[...touchedPids].filter((p) => !readPids.has(p))].slice(0, 24);
    const briefRows = corpus.briefs(orderedPids);
    const sources: ChatSource[] = briefRows.map((r: any) => ({
      pid: r.pid,
      title: r.title,
      year: r.year,
      area: r.area,
      areaName: corpus.AREA_NAME.get(r.area) ?? "",
      cites: r.cites,
      x: r.x,
      y: r.y,
      lvl: r.lvl,
      byline: r.byline,
      read: readPids.has(r.pid),
    }));

    return new Response(
      JSON.stringify({ answer: finalAnswer, trace, sources, model: GEMINI_MODEL }),
      { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } },
    );
  } catch (err) {
    return new Response(
      JSON.stringify({ error: `Chat failed: ${String((err as Error).message ?? err)}` }),
      { status: 500, headers: { "content-type": "application/json; charset=utf-8" } },
    );
  }
}
