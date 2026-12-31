// threadline HTTP server: serves the WebGL2 Atlas UI, map tile API,
// raw conversation endpoint, MCP Streamable HTTP (/mcp), and Gemini chat (/api/chat).
import { statSync } from "node:fs";
import { join, normalize } from "node:path";
import { handleChatRequest } from "./chat";
import { BUILD, LISTS, openCorpus, PORT, scanMaps, WEB, type Corpus } from "./corpus";
import { handleMcpHttpRequest } from "./mcp";

const available = scanMaps();
if (!available.size) {
  console.error(`No maps found under ${BUILD}. Run \`make bake\` first.`);
  process.exit(1);
}

const DEFAULT =
  process.env.PAPERS_MAP && available.has(process.env.PAPERS_MAP)
    ? process.env.PAPERS_MAP
    : available.has("chatgpt")
      ? "chatgpt"
      : [...available.keys()][0];

const open = new Map<string, { corpus: Promise<Corpus>; stamp: number; checked: number }>();
const stampOf = (dir: string) => {
  try {
    return statSync(join(dir, "meta.json")).mtimeMs;
  } catch {
    return 0;
  }
};

function getCorpus(name: string): Promise<Corpus> | null {
  let a = available.get(name);
  if (!a) {
    const fresh = scanMaps();
    fresh.forEach((v, k) => available.set(k, v));
    a = available.get(name);
    if (!a) return null;
  }
  const now = Date.now();
  let o = open.get(name);
  if (o && now - o.checked > 2000) {
    o.checked = now;
    const stamp = stampOf(a.dir);
    if (stamp && stamp !== o.stamp) {
      o.corpus.then((c) => setTimeout(() => c.close(), 30_000)).catch(() => {});
      const fresh = scanMaps();
      available.clear();
      fresh.forEach((v, k) => available.set(k, v));
      o = undefined;
    }
  }
  if (!o) {
    const dir = a.dir;
    const p = openCorpus(name, dir);
    p.catch(() => open.delete(name));
    o = { corpus: p, stamp: stampOf(dir), checked: now };
    open.set(name, o);
  }
  return o.corpus;
}

await getCorpus(DEFAULT);

const gz = (req: Request) => (req.headers.get("accept-encoding") ?? "").includes("gzip");
function json(req: Request, data: unknown, cache = "public, max-age=300") {
  const body = JSON.stringify(data);
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", "cache-control": cache };
  if (body.length > 1400 && gz(req)) {
    headers["content-encoding"] = "gzip";
    return new Response(Bun.gzipSync(Buffer.from(body), { level: 4 }), { headers });
  }
  return new Response(body, { headers });
}
const notFound = () => new Response("not found", { status: 404 });
const TILE = /^\/tiles\/(\d{1,2})\/(\d{1,6})_(\d{1,6})\.bin$/;
const MAPPED = /^\/m\/([a-z0-9_-]{1,40})(\/.*)$/;
const LENS = /^\/lens\/([a-z]{1,12})(\/tiles\/.*)$/;

const server = Bun.serve({
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    let path = url.pathname;

    if (path === "/api/maps") {
      const fresh = scanMaps();
      available.clear();
      fresh.forEach((v, k) => available.set(k, v));
      return json(req, {
        default: DEFAULT,
        maps: [...available]
          .map(([name, a]) => ({ name, label: a.label, short: a.short, papers: a.papers }))
          .sort((a, b) => Number(b.name === DEFAULT) - Number(a.name === DEFAULT) || a.label.localeCompare(b.label)),
      });
    }

    let name = DEFAULT;
    const mapped = MAPPED.exec(path);
    if (mapped) {
      name = mapped[1];
      path = mapped[2];
    }

    if (path === "/mcp") {
      const c = await getCorpus(name);
      if (!c) return new Response("map unavailable", { status: 503 });
      return handleMcpHttpRequest(c, req);
    }

    if (path === "/api/chat") {
      const c = await getCorpus(name);
      if (!c) return new Response("map unavailable", { status: 503 });
      return handleChatRequest(c, req);
    }

    if (path.startsWith("/tiles/") || path.startsWith("/api/") || path.startsWith("/lens/")) {
      let c: Corpus | null;
      try {
        c = await getCorpus(name);
      } catch {
        return new Response("this map is not available right now", { status: 503 });
      }
      if (!c) return notFound();
      let tileDir = join(c.DATA, "tiles");
      let tileIndex = c.tileIndex;
      const lensed = LENS.exec(path);
      if (lensed) {
        const l = c.lenses.get(lensed[1]);
        if (!l) return notFound();
        tileDir = join(c.DATA, "lens", lensed[1], "tiles");
        tileIndex = l.tileIndex;
        path = lensed[2];
      } else if (path.startsWith("/lens/")) return notFound();
      if (path === "/tiles/index.bin")
        return new Response(tileIndex, { headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=300" } });
      const tile = TILE.exec(path);
      if (tile) {
        const f = Bun.file(join(tileDir, tile[1], `${tile[2]}_${tile[3]}.bin`));
        if (!(await f.exists())) return notFound();
        return new Response(f, {
          headers: { "content-type": "application/octet-stream", "content-encoding": "gzip", "cache-control": "public, max-age=86400" },
        });
      }
      if (path.startsWith("/tiles/")) return notFound();
      if (path === "/api/fieldx" && req.method === "POST") {
        const body = await req.arrayBuffer();
        if (body.byteLength % 4 || body.byteLength > 4 * 200_000) return new Response("bad request", { status: 400 });
        const ids = new Uint32Array(body);
        const out = new Float32Array(ids.length);
        for (let i = 0; i < ids.length; i++) out[i] = ids[i] < c.N ? c.X[ids[i]] : 0;
        return new Response(out, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
      }
      const t = performance.now();
      const res = api(c, req, url, path);
      res.headers.set("server-timing", `app;dur=${(performance.now() - t).toFixed(1)}`);
      return res;
    }

    if (mapped) return notFound();
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, "");
    let f = Bun.file(join(WEB, rel === "/" ? "index.html" : rel));
    if (!(await f.exists())) f = Bun.file(join(WEB, "index.html"));
    if (!(await f.exists())) return new Response("web app not built: run `make build`", { status: 404 });
    const immutable = rel.startsWith("/assets/");
    return new Response(f, { headers: { "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache" } });
  },
});

function api(c: Corpus, req: Request, url: URL, path: string): Response {
  const { N, meta, refs, cited, hist, briefs, search, paper, lineage, list } = c;
  const lq = url.searchParams.get("lens");
  const lens = lq && c.lenses.has(lq) ? lq : null;
  if (path === "/api/meta") return json(req, meta);
  if (path === "/api/bands")
    return new Response(c.bandsGz, {
      headers: { "content-type": "application/json", "content-encoding": "gzip", "cache-control": "public, max-age=3600" },
    });
  if (path === "/api/search") {
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 12) || 12, 50);
    return json(req, { results: search(url.searchParams.get("q") ?? "", limit, lens) }, "public, max-age=60");
  }
  let m = /^\/api\/paper\/(\d+)$/.exec(path);
  if (m) {
    const pid = Number(m[1]);
    if (pid >= N) return notFound();
    const p = paper(pid, lens);
    return p ? json(req, p) : notFound();
  }
  m = /^\/api\/conv\/(\d+)$/.exec(path);
  if (m) {
    const pid = Number(m[1]);
    const target = c.resolveConversationPath(pid);
    if (!target) return notFound();
    return new Response(Bun.file(target), {
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "no-cache",
      },
    });
  }
  m = /^\/api\/paper\/(\d+)\/peek$/.exec(path);
  if (m) {
    const pid = Number(m[1]);
    if (pid >= N) return notFound();
    return json(req, { refs: c.points(refs.u32(pid, 0, 30), lens), cited: c.points(cited.u32(pid, 0, 60), lens) }, "public, max-age=3600");
  }
  m = /^\/api\/paper\/(\d+)\/lineage$/.exec(path);
  if (m) {
    const pid = Number(m[1]);
    if (pid >= N) return notFound();
    return json(req, lineage(pid, lens));
  }
  m = /^\/api\/paper\/(\d+)\/(refs|cited)$/.exec(path);
  if (m) {
    const pid = Number(m[1]);
    if (pid >= N) return notFound();
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) | 0);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 30) | 0));
    const csr = m[2] === "refs" ? refs : cited;
    return json(req, { total: csr.count(pid), offset, items: briefs(csr.u32(pid, offset, limit), lens) });
  }
  if (path === "/api/hist") {
    const ids = (url.searchParams.get("pids") ?? "")
      .split(",")
      .filter((x) => /^\d{1,9}$/.test(x))
      .map(Number)
      .filter((n) => n < N)
      .slice(0, 300);
    const out: Record<number, number[]> = {};
    for (const pid of ids) {
      const yr = hist.read(pid, 0, 2);
      const hn = hist.read(pid, 1, 4);
      const years = new Uint16Array(yr.buffer, yr.byteOffset, yr.length / 2);
      const counts = new Uint32Array(hn.buffer, hn.byteOffset, hn.length / 4);
      if (!years.length) {
        out[pid] = [];
        continue;
      }
      const first = years[0];
      const dense = new Array(years[years.length - 1] - first + 2).fill(0);
      dense[0] = first;
      for (let i = 0; i < years.length; i++) dense[years[i] - first + 1] = counts[i];
      out[pid] = dense;
    }
    return json(req, out, "public, max-age=3600");
  }
  if (path === "/api/lists") {
    const k = url.searchParams.get("kind") ?? "top";
    const kind = k in LISTS ? k : "top";
    const g = url.searchParams.get("group");
    const group = g !== null && /^\d{1,3}$/.test(g) && meta.groups.some((x: any) => x.id === Number(g)) ? Number(g) : null;
    const yr = (v: string | null, d: number) => (v !== null && /^\d{4}$/.test(v) ? Math.min(meta.lastYear, Math.max(meta.y0, Number(v))) : d);
    const from = yr(url.searchParams.get("from"), meta.y0);
    const to = yr(url.searchParams.get("to"), meta.lastYear);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 30) | 0));
    return json(req, { kinds: LISTS, kind, items: briefs(list(kind, group, from, to, limit), lens) });
  }
  if (path === "/api/cards") {
    const q = (url.searchParams.get("q") ?? "").trim();
    const k = url.searchParams.get("kind") ?? "top";
    const kind = k in LISTS ? k : "top";
    const g = url.searchParams.get("group");
    const group = g !== null && /^\d{1,3}$/.test(g) && meta.groups.some((x: any) => x.id === Number(g)) ? Number(g) : null;
    const yr = (v: string | null, d: number) => (v !== null && /^\d{4}$/.test(v) ? Math.min(meta.lastYear, Math.max(meta.y0, Number(v))) : d);
    const from = yr(url.searchParams.get("from"), meta.y0);
    const to = yr(url.searchParams.get("to"), meta.lastYear);
    const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) | 0);
    const limit = Math.min(60, Math.max(1, Number(url.searchParams.get("limit") ?? 24) | 0));

    let ids: number[];
    if (q) {
      const hits = search(q, 100, lens);
      ids = hits
        .filter((r: any) => (group === null || c.AREA_GROUP[r.area] === group) && r.year >= from && r.year <= to)
        .map((r: any) => Number(r.pid));
    } else {
      ids = list(kind, group, from, to, Math.min(400, offset + limit + 24));
    }
    const page = ids.slice(offset, offset + limit);
    return json(
      req,
      {
        kind,
        offset,
        total: ids.length,
        has_more: offset + page.length < ids.length,
        items: c.cards(page),
      },
      "public, max-age=60",
    );
  }
  if (path === "/api/papers") {
    const ids = (url.searchParams.get("pids") ?? "")
      .split(",")
      .filter((x) => /^\d{1,9}$/.test(x))
      .map(Number)
      .filter((n) => n < N)
      .slice(0, 200);
    return json(req, { items: briefs(ids, lens) });
  }
  return new Response(JSON.stringify({ error: "not found" }), {
    status: 404,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

console.log(`threadline serving ${[...available.keys()].join(", ")} (default: ${DEFAULT}) on http://localhost:${server.port}`);
console.log(`  MCP Streamable HTTP: http://localhost:${server.port}/mcp`);
console.log(`  Gemini Chat API:     http://localhost:${server.port}/api/chat`);
