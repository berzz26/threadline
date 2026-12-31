// Shared corpus loader, FTS5 search, CSR graph reads, and safe Markdown reader
// used by the HTTP server, the MCP server (HTTP & stdio), and the Gemini chatbot.
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lensX, type LensId } from "@chatgpt-mem/shared";

export const ROOT = resolve(import.meta.dir, "../../..");
export const BUILD = process.env.PAPERS_BUILD ?? join(ROOT, "data/build");
export const WEB = process.env.WEB_DIST ?? join(ROOT, "apps/web/dist");
export const CONVERSATIONS_DIR = resolve(process.env.CONVERSATIONS_DIR ?? join(ROOT, "Conversations"));
export const PORT = Number(process.env.PORT ?? 4600);

/** Compressed-sparse-row file pair: `${name}.idx` (u32 offsets) + one or more data files. */
export class Csr {
  idx: Uint32Array;
  fds: number[];
  constructor(dir: string, idx: ArrayBuffer, files: string[]) {
    this.idx = new Uint32Array(idx);
    this.fds = files.map((f) => openSync(join(dir, f), "r"));
  }
  count(i: number) {
    return this.idx[i + 1] - this.idx[i];
  }
  /** rows [offset, offset+limit) of entry i from data file k, as raw little-endian bytes */
  read(i: number, k: number, bytesPer: number, offset = 0, limit = Infinity): Buffer {
    const start = this.idx[i] + offset;
    const n = Math.max(0, Math.min(this.idx[i + 1] - start, limit));
    const out = Buffer.allocUnsafe(n * bytesPer);
    if (n) readSync(this.fds[k], out, 0, out.length, start * bytesPer);
    return out;
  }
  u32(i: number, offset = 0, limit = Infinity) {
    const b = this.read(i, 0, 4, offset, limit);
    return new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  }
}

export const norm = (s: string) =>
  s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const LISTS: Record<string, { title: string; blurb: string }> = {
  top: { title: "Longest", blurb: "Your deepest, longest conversations by total word count." },
  hot: { title: "Active", blurb: "Conversations with the most recent related follow-ups." },
  enduring: { title: "Long-lived", blurb: "Threads whose context kept resurfacing across later years." },
  classic: { title: "Revisited", blurb: "Older conversations that still connect to recent threads." },
  flash: { title: "One-off", blurb: "Conversations mostly contained to the year they happened." },
};

const MAX_POINTS = 1500;
const LIST = 30;

const FM_RE = /^---\n[\s\S]*?\n---\n*/;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const SUB_RE = /<sub>.*?<\/sub>/gs;
const MSG_SPLIT_RE = /^## (User|Assistant|Tool) — ([^\n]+)\n/gm;

/** Strip YAML frontmatter and HTML comments so LLMs receive compact, clean transcript text. */
export function cleanMarkdownForLLM(raw: string, role: "all" | "user" | "assistant" = "all"): string {
  const withoutFm = raw.replace(FM_RE, "").replace(COMMENT_RE, "").replace(SUB_RE, "");
  if (role === "all") return withoutFm.replace(/\n{3,}/g, "\n\n").trim();

  const want = role === "user" ? "User" : "Assistant";
  const matches = [...withoutFm.matchAll(MSG_SPLIT_RE)];
  if (!matches.length) return withoutFm.trim();
  const kept: string[] = [];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    if (m[1] !== want) continue;
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? withoutFm.length) : withoutFm.length;
    const body = withoutFm.slice(start, end).trim();
    if (body) kept.push(`## ${m[1]} — ${m[2].trim()}\n\n${body}`);
  }
  return kept.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** One baked map: its arrays, graph files and database, and the queries over them. */
export async function openCorpus(name: string, DATA: string, quiet = false) {
  const t0 = performance.now();
  const buf = async (f: string) => await Bun.file(join(DATA, f)).arrayBuffer();
  const X = new Float64Array(await buf("x.f64"));
  const Y = new Float64Array(await buf("y.f64"));
  const CITES = new Uint32Array(await buf("cites.u32"));
  const YEAR = new Uint16Array(await buf("year.u16"));
  const AREA = new Uint8Array(await buf("area.u8"));
  const HALF = new Uint8Array(await buf("half.u8"));
  const RECENT = new Uint8Array(await buf("recent.u8"));
  const N = X.length;
  const meta = await Bun.file(join(DATA, "meta.json")).json();

  const lenses = new Map<string, { max: number; lvl: Uint8Array; tileIndex: ArrayBuffer }>();
  for (const [id, cfg] of Object.entries((meta.lenses ?? {}) as Record<string, { max: number }>)) {
    const dir = join(DATA, "lens", id);
    if (!existsSync(join(dir, "lvl.u8")) || !existsSync(join(dir, "tileindex.bin"))) {
      delete meta.lenses[id];
      continue;
    }
    lenses.set(id, { max: cfg.max, lvl: new Uint8Array(await buf(`lens/${id}/lvl.u8`)), tileIndex: await buf(`lens/${id}/tileindex.bin`) });
  }

  const place = (lens: string | null) => {
    const l = lens ? lenses.get(lens) : undefined;
    if (!l) return null;
    return {
      x: (p: number) => lensX(lens as LensId, l.max, meta.lastYear + 1, { pid: p, cites: CITES[p], half: HALF[p], recent: RECENT[p], year: YEAR[p] }),
      lvl: (p: number) => l.lvl[p],
    };
  };

  const refs = new Csr(DATA, await buf("refs.idx"), ["refs.dat"]);
  const cited = new Csr(DATA, await buf("cites.idx"), ["cites.dat"]);
  const hist = new Csr(DATA, await buf("hist.idx"), ["hist.yr", "hist.n"]);

  const db = new Database(join(DATA, "papers.sqlite"), { readonly: true });
  db.run("pragma cache_size=-200000; pragma mmap_size=4000000000;");

  const linkFile = join(DATA, "links.sqlite");
  let linkInode: number | undefined;
  let links: Database | null = null;
  function readingLocation(oa: number) {
    try {
      const inode = statSync(linkFile, { throwIfNoEntry: false })?.ino;
      if (inode !== linkInode) {
        links?.close();
        links = null;
        linkInode = inode;
        if (inode !== undefined) links = new Database(linkFile, { readonly: true });
      }
      return links?.query("select url, is_open from links where oa = ?").get(oa) ?? null;
    } catch (err) {
      if (!quiet) console.warn(`map "${name}": reading links unavailable`, err);
      links?.close();
      links = null;
      return null;
    }
  }

  const qPaper = db.query(
    `select p.pid, p.oa, p.doi, p.title, p.authors, p.n_authors, p.venue, p.year, p.date, p.type,
            p.topic, t.name as topic_name, p.area, p.cites, p.n_refs, p.fwci, p.year_listed, p.adopted, p.x, p.y, p.lvl,
            p.half, p.recent, p.peak
     from papers p left join topics t on t.topic = p.topic where p.pid = ?`,
  );
  const qFts = db.query("select rowid from fts where fts match ? limit ?");
  const qByDoi = db.query("select pid from papers where doi = ? limit 5");
  const qByOa = db.query("select pid from papers where oa = ? limit 1");

  const BRIEF = "pid, title, authors, n_authors, venue, year, cites, area, x, y, lvl";
  const CARD = "pid, title, authors, n_authors, venue, year, date, cites, area, x, y, lvl";
  function cards(pids: ArrayLike<number>) {
    if (!pids.length) return [];
    const ids = Array.from(pids, (p) => Number(p) | 0);
    const rows = db.query(`select ${CARD} from papers where pid in (${ids.join(",")})`).all() as any[];
    const by = new Map(rows.map((r) => [r.pid, r]));
    return ids
      .map((p) => by.get(p))
      .filter(Boolean)
      .map((r) => {
        const parts = r.authors ? String(r.authors).split("; ") : [];
        const snippet = parts.slice(2).join("; ").trim().slice(0, 180);
        const areaId = Number(r.area);
        const groupId = AREA_GROUP[areaId];
        return {
          pid: Number(r.pid),
          title: String(r.title),
          year: Number(r.year),
          date: r.date ? String(r.date) : String(r.year),
          words: Number(r.cites),
          messages: Number(r.n_authors ?? 0),
          model: String(r.venue ?? "unknown"),
          area: areaId,
          areaName: AREA_NAME.get(areaId) ?? "",
          groupName: GROUP_NAME.get(groupId) ?? "",
          snippet,
          x: Number(r.x),
          y: Number(r.y),
          lvl: Number(r.lvl),
        };
      });
  }
  function briefs(pids: ArrayLike<number>, lens: string | null = null) {
    if (!pids.length) return [];
    const list = Array.from(pids, (p) => Number(p) | 0);
    const rows = db.query(`select ${BRIEF} from papers where pid in (${list.join(",")})`).all() as any[];
    const by = new Map(rows.map((r) => [r.pid, r]));
    const at = place(lens);
    return list
      .map((p) => by.get(p))
      .filter(Boolean)
      .map((r) => {
        if (at) {
          r.x = at.x(r.pid);
          r.lvl = at.lvl(r.pid);
        }
        return shorten(r);
      });
  }

  function shorten(r: any) {
    r.half = HALF[r.pid];
    r.recent = RECENT[r.pid];
    const names = r.authors ? String(r.authors).split("; ") : [];
    r.byline = names.slice(0, 3).join(", ") + (r.n_authors > 3 ? ` +${r.n_authors - 3}` : "");
    delete r.authors;
    return r;
  }

  function search(raw: string, limit: number, lens: string | null = null) {
    const q = raw.trim();
    if (!q) return [];
    const doi = q.match(/\b(10\.\d{4,9}\/\S+)/i);
    if (doi) {
      const hit = qByDoi.all(doi[1].toLowerCase()) as any[];
      if (hit.length) return briefs(hit.map((h) => h.pid), lens);
    }
    const oa = q.match(/^(?:https?:\/\/openalex\.org\/)?W(\d+)$/i);
    if (oa) {
      const hit = qByOa.get(Number(oa[1])) as any;
      if (hit) return briefs([hit.pid], lens);
    }
    const words = norm(q).split(" ").filter(Boolean).slice(0, 12);
    if (!words.length) return [];
    const open = !/\s$/.test(raw);
    const terms = words.map((w, i) => (i === words.length - 1 && open && w.length >= 2 ? `"${w}"*` : `"${w}"`));
    let ids = (qFts.all(terms.join(" "), 80) as any[]).map((r) => r.rowid);
    if (!ids.length && words.length > 2) {
      for (let skip = words.length - 1; skip >= 0 && !ids.length; skip--) {
        ids = (qFts.all(terms.filter((_, i) => i !== skip).join(" "), 40) as any[]).map((r) => r.rowid);
      }
    }
    const rows = briefs(ids, lens);
    const nq = words.join(" ");
    const score = (r: any, i: number) => {
      const t = norm(r.title);
      let s = -i * 0.5;
      if (t === nq) s += 1000;
      else if (t.startsWith(nq)) s += 30;
      else if (t.includes(nq)) s += 12;
      return s;
    };
    return rows
      .map((r, i) => [score(r, i), r] as const)
      .sort((a, b) => b[0] - a[0])
      .slice(0, limit)
      .map((x) => x[1]);
  }

  function points(pids: Uint32Array, lens: string | null = null) {
    const at = place(lens);
    const n = pids.length;
    const o = { pid: new Array(n), x: new Array(n), y: new Array(n), c: new Array(n), a: new Array(n), h: new Array(n), r: new Array(n), t: new Array(n) };
    for (let i = 0; i < n; i++) {
      const p = pids[i];
      o.pid[i] = p;
      o.x[i] = at ? at.x(p) : X[p];
      o.y[i] = Y[p];
      o.c[i] = CITES[p];
      o.a[i] = AREA[p];
      o.h[i] = HALF[p];
      o.r[i] = RECENT[p];
      o.t[i] = YEAR[p];
    }
    return o;
  }

  function paper(pid: number, lens: string | null = null) {
    const p = qPaper.get(pid) as any;
    if (!p) return null;
    p.location = readingLocation(p.oa);
    const at = place(lens);
    if (at) {
      p.x = at.x(pid);
      p.lvl = at.lvl(pid);
    }
    p.authors = p.authors ? String(p.authors).split("; ") : [];
    const yr = hist.read(pid, 0, 2);
    const hn = hist.read(pid, 1, 4);
    const years = new Uint16Array(yr.buffer, yr.byteOffset, yr.length / 2);
    const counts = new Uint32Array(hn.buffer, hn.byteOffset, hn.length / 4);
    const r = refs.u32(pid, 0, MAX_POINTS);
    const c = cited.u32(pid, 0, MAX_POINTS);
    return {
      paper: p,
      hist: { year: Array.from(years), n: Array.from(counts) },
      refs: { total: refs.count(pid), points: points(r, lens), items: briefs(r.subarray(0, LIST), lens) },
      cited: { total: cited.count(pid), points: points(c, lens), items: briefs(c.subarray(0, LIST), lens) },
    };
  }

  function lineage(pid: number, lens: string | null = null) {
    const seen = new Set<number>([pid]);
    const edges: [number, number][] = [];
    const walk = (csr: Csr, depth: number, older: boolean) => {
      let frontier = [pid];
      for (let d = 0; d < depth && frontier.length; d++) {
        const fan = d === 0 ? 4 : 2;
        const next: number[] = [];
        for (const p of frontier) {
          let taken = 0;
          for (const q of csr.u32(p, 0, 16)) {
            if (taken >= fan) break;
            if (older ? YEAR[q] > YEAR[p] : YEAR[q] < YEAR[p]) continue;
            if (q === pid) continue;
            edges.push(older ? [p, q] : [q, p]);
            taken++;
            if (!seen.has(q)) {
              seen.add(q);
              next.push(q);
            }
          }
        }
        frontier = next;
      }
    };
    walk(refs, 4, true);
    walk(cited, 3, false);
    seen.delete(pid);
    const ids = Uint32Array.from([...seen].sort((a, b) => a - b));
    return { points: points(ids, lens), items: briefs(ids, lens), edges };
  }

  const AREA_GROUP = new Uint8Array(256);
  const GROUP_NAME = new Map<number, string>();
  const AREA_NAME = new Map<number, string>();
  for (const g of meta.groups) GROUP_NAME.set(g.id, g.name);
  for (const a of meta.areas) {
    AREA_GROUP[a.id] = a.group;
    AREA_NAME.set(a.id, a.name);
  }
  const listCache = new Map<string, number[]>();

  function list(kind: string, group: number | null, from: number, to: number, limit: number) {
    const key = `${kind}|${group}|${from}|${to}|${limit}`;
    let pids = listCache.get(key);
    if (!pids) {
      const last = meta.lastYear as number;
      const ok = (p: number) => (group === null || AREA_GROUP[AREA[p]] === group) && YEAR[p] >= from && YEAR[p] <= to;
      pids = [];
      if (kind === "hot") {
        const cand: [number, number][] = [];
        for (let p = 0; p < N && CITES[p] >= 150; p++) if (ok(p)) cand.push([(CITES[p] * RECENT[p]) / 255, p]);
        cand.sort((a, b) => b[0] - a[0]);
        pids = cand.slice(0, limit).map((c) => c[1]);
      } else {
        const test: Record<string, (p: number) => boolean> = {
          top: () => true,
          enduring: (p) => HALF[p] >= 1 && HALF[p] !== 255,
          classic: (p) => last - YEAR[p] >= 1 && RECENT[p] >= 80,
          flash: (p) => HALF[p] === 0 && last - YEAR[p] >= 1 && RECENT[p] <= 30 && CITES[p] >= 100,
        };
        const t = test[kind] ?? test.top;
        for (let p = 0; p < N && pids.length < limit && CITES[p] >= 20; p++) if (ok(p) && t(p)) pids.push(p);
      }
      if (listCache.size > 500) listCache.clear();
      listCache.set(key, pids);
    }
    return pids;
  }

  /** Safely resolve a conversation's markdown path inside CONVERSATIONS_DIR. */
  function resolveConversationPath(pid: number): string | null {
    if (!Number.isInteger(pid) || pid < 0 || pid >= N) return null;
    const loc = readingLocation(pid + 1) as { url?: string } | null;
    if (!loc?.url || !loc.url.startsWith("file://")) return null;
    const target = resolve(fileURLToPath(loc.url));
    if (!target.startsWith(CONVERSATIONS_DIR + "/")) return null;
    return existsSync(target) ? target : null;
  }

  function readConversation(pid: number) {
    const file = resolveConversationPath(pid);
    if (!file) return null;
    const row = qPaper.get(pid) as any;
    if (!row) return null;
    const areaId = Number(row.area);
    const groupId = AREA_GROUP[areaId];
    const markdown = readFileSync(file, "utf8");
    return {
      pid,
      title: String(row.title),
      date: row.date ?? String(row.year),
      year: Number(row.year),
      model: String(row.venue ?? "unknown"),
      words: Number(row.cites),
      messages: Number(row.n_authors),
      area: areaId,
      areaName: AREA_NAME.get(areaId) ?? "",
      groupName: GROUP_NAME.get(groupId) ?? "",
      x: X[pid],
      y: Y[pid],
      markdown,
    };
  }

  const bandsGz = Bun.gzipSync(new Uint8Array(await buf("bands.json")));
  const tileIndex = await buf("tileindex.bin");
  if (!quiet) console.log(`map "${name}": ${N.toLocaleString()} conversations, loaded in ${(performance.now() - t0).toFixed(0)} ms`);
  const close = () => {
    links?.close();
    db.close();
    for (const c of [refs, cited, hist]) for (const fd of c.fds) closeSync(fd);
  };
  return {
    name,
    DATA,
    N,
    X,
    Y,
    YEAR,
    AREA,
    AREA_GROUP,
    GROUP_NAME,
    AREA_NAME,
    meta,
    refs,
    cited,
    hist,
    briefs,
    cards,
    search,
    paper,
    lineage,
    list,
    bandsGz,
    tileIndex,
    lenses,
    place,
    points,
    readingLocation,
    resolveConversationPath,
    readConversation,
    close,
  };
}

export type Corpus = Awaited<ReturnType<typeof openCorpus>>;

export interface AvailableMap {
  dir: string;
  label: string;
  short: string;
  papers: number;
}

export function scanMaps(buildDir = BUILD): Map<string, AvailableMap> {
  const available = new Map<string, AvailableMap>();
  for (const name of existsSync(buildDir) ? readdirSync(buildDir) : []) {
    const dir = join(buildDir, name, "serve");
    if (!existsSync(join(dir, "papers.sqlite")) || !existsSync(join(dir, "meta.json"))) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
      if (m.label && m.t0) available.set(name, { dir, label: m.label, short: m.short ?? m.label, papers: m.papers });
    } catch {}
  }
  return available;
}
