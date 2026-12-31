// Stateless Model Context Protocol (MCP) JSON-RPC 2.0 handler.
// Supports both Streamable HTTP (POST /mcp) and stdio (mcp-stdio.ts).
import { cleanMarkdownForLLM, type Corpus } from "./corpus";
import { executeTool, TOOL_DEFS } from "./tools";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = { name: "threadLine", version: "1.0.0" };
const MAX_BODY_BYTES = 64 * 1024;
const RESOURCE_PREFIX = "threadline://conversations/";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** Validate an MCP JSON-RPC 2.0 request and return a response object (or null for notifications). */
export async function handleMcpMessage(corpus: Corpus, msg: JsonRpcRequest): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcError(msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
  }

  const id = msg.id !== undefined ? msg.id : null;
  const params = (msg.params ?? {}) as Record<string, unknown>;

  // Notifications have no id and expect no response body.
  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return null;
  }

  if (msg.method === "ping") {
    return rpcResult(id, {});
  }

  if (msg.method === "initialize") {
    return rpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false },
      },
      serverInfo: MCP_SERVER_INFO,
      instructions:
        "threadLine exposes the user's exported ChatGPT conversation archive. Use search_conversations or list_topics to discover relevant threads, get_conversation to read cleaned transcripts (paginated), and get_related_conversations to follow semantic context links.",
    });
  }

  if (msg.method === "tools/list") {
    return rpcResult(id, { tools: TOOL_DEFS });
  }

  if (msg.method === "tools/call") {
    const toolName = String(params.name ?? "");
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const exists = TOOL_DEFS.some((t) => t.name === toolName);
    if (!exists) return rpcError(id, -32602, `Unknown tool: ${toolName}`);
    try {
      const res = executeTool(corpus, toolName, args);
      return rpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
        isError: false,
      });
    } catch (err) {
      return rpcResult(id, {
        content: [{ type: "text", text: `Tool error: ${String((err as Error).message ?? err)}` }],
        isError: true,
      });
    }
  }

  if (msg.method === "resources/list") {
    const topPids = corpus.list("top", null, corpus.meta.y0, corpus.meta.lastYear, 50);
    const items = corpus.briefs(topPids);
    return rpcResult(id, {
      resources: items.map((r: any) => ({
        uri: `${RESOURCE_PREFIX}${r.pid}`,
        name: String(r.title),
        description: `${r.year} · ${r.cites} words · ${corpus.AREA_NAME.get(r.area) ?? ""}`,
        mimeType: "text/markdown",
      })),
    });
  }

  if (msg.method === "resources/read") {
    const uri = String(params.uri ?? "");
    if (!uri.startsWith(RESOURCE_PREFIX)) {
      return rpcError(id, -32602, `Unsupported resource URI: ${uri}`);
    }
    const pidStr = uri.slice(RESOURCE_PREFIX.length);
    if (!/^\d+$/.test(pidStr)) return rpcError(id, -32602, `Invalid conversation pid in URI: ${uri}`);
    const conv = corpus.readConversation(Number(pidStr));
    if (!conv) return rpcError(id, -32002, `Conversation ${pidStr} not found`);
    return rpcResult(id, {
      contents: [
        {
          uri,
          mimeType: "text/markdown",
          text: `# ${conv.title}\n\n- Date: ${conv.date}\n- Model: ${conv.model}\n- Topic: ${conv.groupName} / ${conv.areaName}\n\n${cleanMarkdownForLLM(conv.markdown)}`,
        },
      ],
    });
  }

  return rpcError(id, -32601, `Method not found: ${msg.method}`);
}

/** Reject unexpected browser Origin headers (DNS-rebinding protection). */
function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true; // Non-browser CLI / agent clients omit Origin.
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host.endsWith(".ts.net") ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) // Tailscale CGNAT range
    );
  } catch {
    return false;
  }
}

/** Handle Streamable HTTP requests at /mcp. */
export async function handleMcpHttpRequest(corpus: Corpus, req: Request): Promise<Response> {
  if (!isAllowedOrigin(req.headers.get("origin"))) {
    return new Response("Forbidden origin", { status: 403 });
  }

  const requiredToken = process.env.MCP_AUTH_TOKEN?.trim();
  if (requiredToken) {
    const auth = req.headers.get("authorization") ?? "";
    if (auth !== `Bearer ${requiredToken}`) {
      return new Response(JSON.stringify(rpcError(null, -32001, "Unauthorized")), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
  }

  if (req.method === "GET" || req.method === "DELETE") {
    return new Response("Method Not Allowed (stateless Streamable HTTP accepts POST)", {
      status: 405,
      headers: { allow: "POST" },
    });
  }

  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }

  const rawBody = await req.text();
  if (rawBody.length > MAX_BODY_BYTES) {
    return new Response(JSON.stringify(rpcError(null, -32600, "Request body too large")), {
      status: 413,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return new Response(JSON.stringify(rpcError(null, -32700, "Parse error")), {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  }

  const response = await handleMcpMessage(corpus, parsed as JsonRpcRequest);
  if (response === null) {
    return new Response(null, { status: 202 });
  }
  return new Response(JSON.stringify(response), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
