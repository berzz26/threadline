# threadLine

**A visual WebGL2 map, recall chatbot, and local MCP server for your exported conversations history.**

<p align="center">
  <img width="580" height="326" alt="threadline-launch-30s" src="https://github.com/user-attachments/assets/a4cb7f77-aceb-45b2-8074-e76347b39586" />
</p>

Turn years of dead ChatGPT Markdown/JSON exports into a fast, searchable, local-first memory layer — explore them visually like a stream atlas, ask questions with exact visual traces on the map, and plug the entire archive into **Gemini, Claude, Cursor, or any MCP-compatible AI client**.

---

## The Problem

When you switch from ChatGPT to another AI assistant (like Gemini or Claude), you don't just switch models — you lose **years of context**:

- Architecture decisions you already reasoned through
- Obscure Linux, Docker, and compiler bugs you already solved
- Hardware pinouts, project notes, and half-finished ideas
- Connected threads spanning months where one chat built on another

OpenAI's export gives you a static zip file that sits untouched on disk. Keyword-grepping thousands of `.md` files is slow, and pasting giant transcripts into a new chat burns context.

**threadLine** fixes that without sending your archive to a third-party SaaS:

1. **See your memory** — every conversation is placed by time and semantic topic stream, sized by depth (word count), and linked to related earlier/later chats.
2. **Ask with proof** — a full-screen **Ask** workspace powered by **Gemini (`gemini-3.5-flash-lite`)** with an Explore card grid, `@` conversation references, saved history, live SSE tool tracing, and one-click **Show on map** pinning.
3. **Reuse across models** — a stateless **MCP server** (both Streamable HTTP and `stdio`) exposes the exact same search, read, and graph tools to Gemini CLI, Claude Desktop, Cursor, and remote agents.

---

## Features

- **WebGL2 Stream Atlas UI** — smooth pan/zoom over thousands of conversations, **Atlas** and **Tide** styles (`[` / `]`), dark/light mode, topic filtering, time-range presets (`All` / `3y` / `2y` / `1y`), and arrangement lenses (`topic`, `words`, `recent`, `revisited`).
- **In-Page Conversation Reader** — click **Open conversation** to read the full formatted transcript (User/Assistant cards, code blocks, copy markdown) in a matching left-hand glass panel.
- **Full-Screen Ask Workspace (`Ask`)** — dedicated recall screen with a sidebar of saved chats (`localStorage`), **Explore / History** tabs, masonry conversation cards, `@` conversation references, live SSE step-by-step **Trace** timeline, right-hand transcript drawer, and **Show on map** pinning.
- **Dual-Transport MCP Server** — zero-dependency JSON-RPC 2.0 server exposing **5 tools** and **conversation resources** over both `POST /mcp` (Streamable HTTP) and `stdio`.
- **Fast & Local-First** — SQLite **FTS5** full-text search, memory-mapped CSR similarity graphs, gzipped `PTL2` quadtree tiles, and no external database required.

---

## Architecture

```mermaid
flowchart LR
  MD["Conversations/*.md (local, gitignored)"] --> PIPE["packages/pipeline (Python TF-IDF / SVD / k-NN)"]
  PIPE --> DATA["data/build/chatgpt/serve/ (SQLite FTS5 + CSR graph + tiles)"]
  DATA --> CORPUS["apps/server/src/corpus.ts"]
  CORPUS --> TOOLS["apps/server/src/tools.ts (5 shared memory tools)"]
  TOOLS --> MCP["apps/server/src/mcp.ts (POST /mcp + stdio)"]
  TOOLS --> CHAT["apps/server/src/chat.ts (POST /api/chat -> gemini-2.5-flash)"]
  CHAT --> WEB["apps/web (Preact + WebGL2 Atlas + Reader + ChatPanel)"]
  MCP --> AGENTS["Gemini / Claude / Cursor / Remote Agents"]
```

### Monorepo Layout

```text
.
├── apps/
│   ├── server/          # @chatgpt-mem/server — Bun HTTP, FTS5, CSR graph, /mcp, /api/chat
│   └── web/             # @chatgpt-mem/web — Preact + Signals + Vite + WebGL2 Atlas UI
├── packages/
│   ├── shared/          # @chatgpt-mem/shared — Shared lens math & types
│   └── pipeline/        # Python export converter (convert.py) & TF-IDF/SVD/k-NN baker
├── data/                # Gitignored runtime & baked binary data (data/build/<map>/serve)
└── Makefile             # Unified run/build/bake shortcuts
```

---

## Quickstart

### Prerequisites
- [Bun](https://bun.sh/) (v1.2+)
- Python 3.10+ with `numpy` and `scipy`
- Your exported ChatGPT conversations (`conversations-*.json` from ChatGPT → Settings → Data Controls → Export)

### 1. Convert your export to Markdown
```bash
python3 packages/pipeline/convert.py /path/to/chatgpt-export ./Conversations
```

### 2. Configure environment (optional, for the built-in chatbot)
```bash
cp .env.example .env
# Add your GEMINI_API_KEY inside .env
# Optionally set MCP_AUTH_TOKEN to require Bearer auth on POST /mcp
```

### 3. Install, bake, build, and run
```bash
make install     # Install Bun workspace dependencies
make bake        # Cluster, link, and bake Conversations/ into data/build/chatgpt/serve/
make build       # Typecheck and build apps/web into apps/web/dist/
make run api     # Start server on http://localhost:4600 (also serves /mcp and /api/chat)
```

Other shortcuts:
```bash
make run web     # Frontend dev server with Vite HMR
make run mcp     # Standalone MCP server over stdio
make typecheck   # Typecheck frontend
```

---

## Connecting AI Models via MCP

**threadLine** supports both standard MCP transports using the exact same tool engine.

### Option A: Streamable HTTP (`POST /mcp`)
When `make run api` is running, MCP is live at:
- Local: `http://localhost:4600/mcp`
- Tailscale: `http://<your-tailscale-ip>:4600/mcp`

`Origin` validation blocks unexpected browser origins (DNS-rebinding protection). Set `MCP_AUTH_TOKEN` in `.env` if you want Bearer authentication (`Authorization: Bearer <token>`).

### Option B: Local `stdio`
Add this to your MCP client config (Gemini CLI, Claude Desktop, Cursor, Antigravity, etc.):

```json
{
  "mcpServers": {
    "threadLine": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/chatgptMem/apps/server/src/mcp-stdio.ts"],
      "env": {
        "PAPERS_MAP": "chatgpt"
      }
    }
  }
}
```

### Available MCP Tools

| Tool | Description |
| :--- | :--- |
| `search_conversations` | Full-text search (SQLite FTS5) with optional `topic`, `year_from`, `year_to`, `limit`. |
| `get_conversation` | Read cleaned Markdown transcript by `pid` with pagination (`offset`, `max_chars`) and `role` filter. |
| `get_related_conversations` | Traverse the semantic similarity graph (`earlier`, `later`, `both`, or multi-hop `chain`). |
| `list_topics` | List all 8 topic groups and 16 sub-areas with counts and archive date range. |
| `browse_conversations` | Browse curated sets: `longest`, `active`, `revisited`, `long_lived`, or `one_off`. |

### Resources
- `threadline://conversations/{pid}` — returns the cleaned Markdown transcript for a conversation.

---

## Privacy & Data Separation

All personal files and generated indexes are strictly excluded via `.gitignore`:
- `Conversations/`, `Conversations (Copy)/`, `*.zip`, `*.pdf`
- `data/` (baked tiles, CSR graphs, `papers.sqlite`, `links.sqlite`)
- `.env` (`GEMINI_API_KEY`, `MCP_AUTH_TOKEN`)

Your `GEMINI_API_KEY` is read strictly on the server and never sent to the browser.

---

## Credits

The WebGL2 stream-atlas frontend, shaders, and tile architecture are adapted from [`bddicken/papers`](https://github.com/bddicken/papers).
