// Standalone MCP stdio transport for local AI clients (Gemini CLI, Claude Desktop, Cursor, etc.).
// Diagnostics go strictly to stderr so stdout remains pure newline-delimited JSON-RPC.
import { openCorpus, scanMaps } from "./corpus";
import { handleMcpMessage } from "./mcp";

const available = scanMaps();
if (!available.size) {
  console.error("threadLine MCP: no baked maps found under data/build/. Run `make bake` first.");
  process.exit(1);
}

const mapName = process.env.PAPERS_MAP && available.has(process.env.PAPERS_MAP)
  ? process.env.PAPERS_MAP
  : available.has("chatgpt")
    ? "chatgpt"
    : [...available.keys()][0];

const target = available.get(mapName)!;
const corpus = await openCorpus(mapName, target.dir, true);
console.error(`threadLine MCP stdio ready (${corpus.N.toLocaleString()} conversations from "${mapName}")`);

async function processLine(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
    return;
  }
  const reply = await handleMcpMessage(corpus, parsed as any);
  if (reply !== null) {
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
}

// Use Bun's native Web Stream reader over stdin (avoids node:readline EPERM on piped fd 0).
const decoder = new TextDecoder();
const reader = Bun.stdin.stream().getReader();
let buffer = "";

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let nl = buffer.indexOf("\n");
  while (nl !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    await processLine(line);
    nl = buffer.indexOf("\n");
  }
}
buffer += decoder.decode();
if (buffer.trim()) await processLine(buffer);

corpus.close();
