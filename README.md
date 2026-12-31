# chatgpt-mem

Interactive WebGL2 Atlas map of exported ChatGPT conversations, adapted from [`bddicken/papers`](https://github.com/bddicken/papers).

## Monorepo Structure

```text
.
├── apps/
│   ├── server/          # @chatgpt-mem/server — Bun HTTP + SQLite (FTS5) + CSR graph server
│   └── web/             # @chatgpt-mem/web — Preact + Signals + Vite + WebGL2 Atlas UI
├── packages/
│   ├── shared/          # @chatgpt-mem/shared — Shared lens math & types
│   └── pipeline/        # Python export converter & TF-IDF/SVD/k-NN tile baker
└── data/                # Gitignored runtime & baked binary data (data/build/<map>/serve)
```

> Private data (`Conversations/`, `Conversations (Copy)/`, `data/`, `*.sqlite`, `*.zip`, `*.pdf`) is strictly `.gitignore`d and never committed.

## Quickstart

```bash
# Install workspace dependencies
bun install

# Bake your exported Markdown conversations into data/build/chatgpt/serve/
bun run bake

# Build the frontend
bun run build

# Start the server (http://localhost:4600)
PORT=4600 PAPERS_MAP=chatgpt bun run start
```
