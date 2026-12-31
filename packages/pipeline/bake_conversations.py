#!/usr/bin/env python3
"""Bake exported ChatGPT Markdown conversations into the bddicken/papers serve format.

Usage:
    python3 pipeline/bake_conversations.py /home/berzz/chatgptMem/Conversations
"""
from __future__ import annotations

import gzip
import json
import math
import re
import shutil
import sqlite3
import struct
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from scipy import sparse
from scipy.sparse.linalg import svds

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
from tileindex import write_index  # noqa: E402

TILE_MAGIC = 0x324C5450  # 'PTL2'
TILE_K = 512
MAX_LEVEL = 14
EDGES_PER_ITEM = 3
MAX_SIM_REFS = 8
MIN_SIM = 0.22

Y0, Y1 = 2023, 2027
T0 = 2034.0
LAST_YEAR = 2026

STOPWORDS = {
    "the", "and", "for", "that", "this", "with", "you", "your", "are", "was", "were",
    "have", "has", "had", "not", "but", "what", "when", "where", "who", "how", "why",
    "can", "could", "will", "would", "should", "may", "might", "from", "into", "about",
    "which", "there", "their", "them", "they", "then", "than", "also", "just", "more",
    "some", "any", "all", "one", "two", "three", "out", "use", "using", "used", "make",
    "like", "get", "got", "its", "it", "is", "in", "on", "at", "to", "of", "by", "as",
    "an", "or", "if", "be", "we", "our", "me", "my", "do", "does", "did", "no", "yes",
    "so", "up", "very", "here", "need", "want", "know", "think", "good", "well", "way",
    "each", "other", "such", "only", "new", "even", "now", "see", "let", "give", "sure",
    "okay", "yeah", "hey", "please", "help", "thanks", "thank", "can't", "don't", "it's",
    "that's", "i'm", "you're", "we're", "didn't", "doesn't", "won't", "isn't", "aren't",
    "wouldn't", "couldn't", "shouldn't", "let's", "whats", "dont", "cant", "im", "ive",
    "youve", "thats", "really", "actually", "literally", "basically", "stuff", "thing",
    "things", "something", "anything", "everything", "nothing", "going", "much", "many",
    "most", "best", "first", "last", "next", "same", "still", "back", "after", "before",
    "over", "under", "between", "through", "while", "because", "since", "both", "too",
    "off", "down", "own", "being", "been", "say", "said", "tell", "told", "ask", "asked",
    "answer", "question", "example", "following", "below", "above", "below", "user",
    "assistant", "model", "unknown", "created", "updated", "content", "text", "non",
    "could", "rendered", "ordinary", "type", "title", "node", "parent", "depth", "utc",
    "true", "false", "null", "none", "def", "return", "const", "var", "function", "class",
    "import", "export", "print", "self", "else", "elif", "try", "except", "for", "while",
    "if", "amp", "quot", "nbsp", "http", "https", "www", "com", "org", "net", "html",
    "will", "make", "made", "take", "keep", "look", "work", "time", "day", "part", "code",
    "frac", "cite", "turn0search0", "turn0search1", "entity", "div", "box", "cout", "cin",
    "int", "explain", "run", "chat", "feel", "don",
}

FM_RE = re.compile(r"^---\n(.*?)\n---\n", re.S)
KV_RE = re.compile(r'^([a-z_]+):\s*(.+)$', re.M)
MSG_SPLIT_RE = re.compile(r"^## (User|Assistant|Tool) — ([^\n]+)\n", re.M)
COMMENT_RE = re.compile(r"<!--.*?-->", re.S)
SUB_RE = re.compile(r"<sub>.*?</sub>", re.S)
QUOTE_MARKER_RE = re.compile(r"^>\s*\[(?:Non-text content|Content could not be rendered|Unsupported content).*?\]$", re.M)
CODE_FENCE_RE = re.compile(r"```.*?```", re.S)
TOKEN_RE = re.compile(r"[a-zA-Z][a-zA-Z0-9+#.-]{2,28}")


def log(msg: str, t0=[time.time()]):
    print(f"[{time.time() - t0[0]:6.1f}s] {msg}", flush=True)


def warp(t):
    t = np.asarray(t, dtype=np.float64)
    return (np.log(T0 - Y0) - np.log(T0 - t)) / (np.log(T0 - Y0) - np.log(T0 - Y1))


def parse_ts(s: str) -> datetime | None:
    if not s or s == "Unknown":
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S UTC", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d"):
        try:
            return datetime.strptime(s.strip(), fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def fractional_year(dt: datetime) -> float:
    start = datetime(dt.year, 1, 1, tzinfo=timezone.utc)
    end = datetime(dt.year + 1, 1, 1, tzinfo=timezone.utc)
    frac = (dt - start).total_seconds() / (end - start).total_seconds()
    return dt.year + min(max(frac, 0.0), 1.0 - 1e-6)


def parse_conversation(path: Path) -> dict | None:
    raw = path.read_text(encoding="utf-8", errors="replace")
    fm = {}
    body = raw
    m = FM_RE.match(raw)
    if m:
        body = raw[m.end():]
        for km in KV_RE.finditer(m.group(1)):
            k, v = km.group(1), km.group(2).strip()
            if v.startswith('"') and v.endswith('"'):
                try:
                    v = json.loads(v)
                except Exception:
                    v = v[1:-1]
            fm[k] = v

    title = str(fm.get("title") or path.stem).strip() or "Untitled"
    conv_id = str(fm.get("conversation_id") or path.stem).strip()
    model = str(fm.get("model") or "unknown").strip()
    created_dt = parse_ts(str(fm.get("created") or ""))
    updated_dt = parse_ts(str(fm.get("updated") or ""))
    if created_dt is None:
        return None

    clean = COMMENT_RE.sub("", body)
    clean = SUB_RE.sub("", clean)
    clean = QUOTE_MARKER_RE.sub("", clean)

    parts = MSG_SPLIT_RE.split(clean)
    # parts: [preamble, role1, ts1, text1, role2, ts2, text2, ...]
    user_texts = []
    assistant_texts = []
    n_msgs = 0
    for i in range(1, len(parts), 3):
        role = parts[i]
        msg_txt = parts[i + 2].strip() if i + 2 < len(parts) else ""
        if role in ("User", "Assistant"):
            n_msgs += 1
        if role == "User" and msg_txt:
            user_texts.append(msg_txt)
        elif role == "Assistant" and msg_txt:
            assistant_texts.append(msg_txt)

    full_text = " ".join(user_texts + assistant_texts)
    n_words = max(1, len(full_text.split()))
    first_prompt = re.sub(r"\s+", " ", user_texts[0])[:180].strip() if user_texts else ""

    # Weight title 4x, user prompts 2x, assistant summary text (without huge code blocks) 1x
    asst_prose = CODE_FENCE_RE.sub(" ", " ".join(assistant_texts[:4]))[:2500]
    user_prose = " ".join(user_texts[:10])[:2500]
    doc_text = f"{(title + ' ') * 4} {user_prose} {user_prose} {asst_prose}"

    return {
        "path": str(path),
        "filename": path.name,
        "conv_id": conv_id,
        "title": title,
        "model": model,
        "created_dt": created_dt,
        "updated_dt": updated_dt or created_dt,
        "year": int(created_dt.year),
        "date": created_dt.strftime("%Y-%m-%d"),
        "fy": fractional_year(created_dt),
        "n_msgs": n_msgs,
        "n_words": n_words,
        "first_prompt": first_prompt,
        "doc_text": doc_text,
    }


def tokenize(text: str) -> list[str]:
    out = []
    for tok in TOKEN_RE.findall(text.lower()):
        tok = tok.strip(".-")
        if len(tok) < 3 or tok in STOPWORDS or tok.isdigit():
            continue
        out.append(tok)
    return out


def build_tfidf(docs: list[str], min_df: int = 4, max_df_frac: float = 0.40, max_features: int = 12000):
    n = len(docs)
    tokenized = [tokenize(d) for d in docs]
    df = Counter()
    for toks in tokenized:
        df.update(set(toks))
    max_df = int(n * max_df_frac)
    kept = [(w, c) for w, c in df.items() if min_df <= c <= max_df]
    kept.sort(key=lambda x: -x[1])
    kept = kept[:max_features]
    vocab = {w: i for i, (w, _) in enumerate(kept)}
    inv_vocab = [w for w, _ in kept]
    idf = np.array([math.log((1 + n) / (1 + c)) + 1.0 for _, c in kept], dtype=np.float32)

    rows, cols, vals = [], [], []
    for r, toks in enumerate(tokenized):
        if not toks:
            continue
        tf = Counter(w for w in toks if w in vocab)
        if not tf:
            continue
        for w, c in tf.items():
            rows.append(r)
            cols.append(vocab[w])
            vals.append((1.0 + math.log(c)) * idf[vocab[w]])

    X = sparse.csr_matrix((np.array(vals, dtype=np.float32), (rows, cols)), shape=(n, len(vocab)))
    # L2 normalize rows
    norms = np.sqrt(X.multiply(X).sum(axis=1)).A1
    norms[norms == 0] = 1.0
    X = sparse.diags(1.0 / norms) @ X
    return X.tocsr(), inv_vocab


def kmeans_spherical(E: np.ndarray, k: int, seed: int = 42, iters: int = 40) -> tuple[np.ndarray, np.ndarray]:
    rng = np.random.default_rng(seed)
    n, d = E.shape
    # k-means++ initialization on unit sphere
    centers = np.empty((k, d), dtype=np.float32)
    idx0 = rng.integers(0, n)
    centers[0] = E[idx0]
    for c in range(1, k):
        sims = E @ centers[:c].T
        dists = np.maximum(0.0, 1.0 - sims.max(axis=1)) ** 2
        s = dists.sum()
        if s <= 1e-12:
            centers[c] = E[rng.integers(0, n)]
        else:
            centers[c] = E[rng.choice(n, p=dists / s)]

    labels = np.zeros(n, dtype=np.int32)
    for _ in range(iters):
        sims = E @ centers.T
        new_labels = sims.argmax(axis=1).astype(np.int32)
        if np.array_equal(new_labels, labels):
            break
        labels = new_labels
        for c in range(k):
            mask = labels == c
            if mask.any():
                m = E[mask].mean(axis=0)
                nm = np.linalg.norm(m)
                centers[c] = m / nm if nm > 1e-12 else m
            else:
                centers[c] = E[rng.integers(0, n)]
    return labels, centers


def top_keywords(X: sparse.csr_matrix, labels: np.ndarray, k: int, inv_vocab: list[str], top_n: int = 6) -> list[list[str]]:
    out = []
    for c in range(k):
        mask = np.flatnonzero(labels == c)
        if len(mask) == 0:
            out.append(["misc"])
            continue
        mean_vec = np.asarray(X[mask].mean(axis=0)).ravel()
        top_idx = mean_vec.argsort()[::-1][:top_n]
        out.append([inv_vocab[i] for i in top_idx if mean_vec[i] > 0])
    return out


def label_from_keywords(kws: list[str], n_words: int = 3) -> str:
    pretty = []
    acronyms = {
        "api", "sql", "css", "llm", "ai", "ml", "gpu", "cpu", "ssh", "git", "url", "pdf",
        "ram", "os", "dsa", "cpp", "c++", "js", "ts", "ui", "ux", "http", "html", "json",
        "aws", "gcp", "dns", "tcp", "udp", "vpn", "cli", "ide", "sdk", "jwt", "dbms", "cnn",
        "esp32", "iot", "cout", "cin", "int",
    }
    for w in kws[:n_words]:
        if w in acronyms:
            pretty.append(w.upper())
        else:
            pretty.append(w.capitalize())
    return " & ".join(pretty[:2]) if len(pretty) >= 2 else (pretty[0] if pretty else "General")


GROUP_NAME_MAP = {
    "api": "APIs & Backend",
    "frac": "Math & Theory",
    "people": "Life & Career",
    "box": "UI & Styling",
    "build": "Systems & Projects",
    "int": "C++ & DSA",
    "esp32": "Hardware & IoT",
    "run": "Linux & CLI",
}


def group_label_from_keywords(kws: list[str]) -> str:
    if kws and kws[0] in GROUP_NAME_MAP:
        return GROUP_NAME_MAP[kws[0]]
    return label_from_keywords(kws, 2)


def seriate(S: np.ndarray, seed: int = 0) -> list[int]:
    n = len(S)
    if n <= 2:
        return list(range(n))
    S = (S + S.T) / 2.0
    np.fill_diagonal(S, 0.0)
    d = S.sum(1) + 1e-12
    L = np.eye(n) - S / np.sqrt(d[:, None] * d[None, :])
    _, v = np.linalg.eigh(L)
    order = list(np.argsort(v[:, 1] / np.sqrt(d)))
    rng = np.random.default_rng(seed)

    def cost(o):
        pos = np.empty(n)
        pos[o] = np.arange(n)
        return float((S * np.abs(pos[:, None] - pos[None, :])).sum())

    best = cost(order)
    for _ in range(2000):
        i, j = rng.integers(0, n, size=2)
        if i == j:
            continue
        cand = order[:]
        cand[i], cand[j] = cand[j], cand[i]
        c = cost(cand)
        if c < best:
            order, best = cand, c
    return order


def assign_levels(xi: np.ndarray, yi: np.ndarray) -> np.ndarray:
    N = len(xi)
    level = np.full(N, 255, dtype=np.uint8)
    remaining = np.arange(N, dtype=np.int64)
    for L in range(MAX_LEVEL + 1):
        if len(remaining) == 0:
            break
        sh = np.uint64(32 - L)
        cx = (xi[remaining].astype(np.uint64) >> sh).astype(np.int64) if L else np.zeros(len(remaining), np.int64)
        cy = (yi[remaining].astype(np.uint64) >> sh).astype(np.int64) if L else np.zeros(len(remaining), np.int64)
        key = (cx << L) | cy
        o = np.argsort(key, kind="stable")
        ks = key[o]
        starts = np.flatnonzero(np.r_[True, ks[1:] != ks[:-1]])
        pos = np.arange(len(o)) - np.repeat(starts, np.diff(np.r_[starts, len(o)]))
        take = (pos < TILE_K) if L < MAX_LEVEL else np.ones(len(o), bool)
        level[remaining[o[take]]] = L
        remaining = np.sort(remaining[o[~take]])
    return level


def time_top(yw: np.ndarray, cites: np.ndarray, bins: int = 2048) -> list[int]:
    top = np.zeros(bins, dtype=np.int64)
    idx = np.clip((yw * bins).astype(np.int64), 0, bins - 1)
    np.maximum.at(top, idx, cites.astype(np.int64))
    return top.tolist()


def main():
    if len(sys.argv) < 2:
        print("Usage: python3 bake_conversations.py /path/to/Conversations [name]")
        sys.exit(1)
    conv_dir = Path(sys.argv[1]).expanduser()
    map_name = sys.argv[2] if len(sys.argv) > 2 else "chatgpt"
    serve = ROOT / "data" / "build" / map_name / "serve"

    log(f"Parsing markdown files from {conv_dir}")
    records = []
    for p in sorted(conv_dir.glob("*.md")):
        rec = parse_conversation(p)
        if rec:
            records.append(rec)

    # Sort descending by word count so pid 0 = longest/richest conversation
    records.sort(key=lambda r: (-r["n_words"], -r["n_msgs"], r["conv_id"]))
    N = len(records)
    log(f"Parsed {N:,} conversations (total words: {sum(r['n_words'] for r in records):,})")

    year = np.array([min(max(r["year"], Y0), Y1 - 1) for r in records], dtype=np.int64)
    fy = np.array([min(max(r["fy"], float(Y0) + 1e-4), float(Y1) - 1e-4) for r in records], dtype=np.float64)
    cites = np.array([r["n_words"] for r in records], dtype=np.uint32)

    # Build TF-IDF + SVD embeddings
    log("Building TF-IDF matrix")
    X, inv_vocab = build_tfidf([r["doc_text"] for r in records])
    log(f"TF-IDF shape: {X.shape}, nnz: {X.nnz:,}")

    k_svd = min(40, min(X.shape) - 2)
    log(f"Computing Truncated SVD ({k_svd} dims)")
    u, s, _ = svds(X, k=k_svd)
    E = (u * s).astype(np.float32)
    enorm = np.linalg.norm(E, axis=1, keepdims=True)
    enorm[enorm == 0] = 1.0
    E /= enorm

    # 8 topic groups matching the 8 Atlas color slots
    n_groups = 8
    log(f"Clustering into {n_groups} semantic groups")
    g_raw, _ = kmeans_spherical(E, n_groups, seed=42, iters=50)
    g_kws = top_keywords(X, g_raw, n_groups, inv_vocab, top_n=8)
    for gi in range(n_groups):
        cnt = int((g_raw == gi).sum())
        log(f"  Group {gi} ({cnt:4d}): {', '.join(g_kws[gi][:6])}")

    # Sub-cluster each group into 2 sub-areas => 16 areas for richer stream texture
    n_sub = 2
    area_raw = np.zeros(N, dtype=np.int32)
    area_to_group_raw = {}
    area_kws = {}
    aid = 0
    for gi in range(n_groups):
        idx = np.flatnonzero(g_raw == gi)
        if len(idx) >= 40:
            sub_lbl, _ = kmeans_spherical(E[idx], n_sub, seed=100 + gi, iters=30)
            skws = top_keywords(X[idx], sub_lbl, n_sub, inv_vocab, top_n=5)
            for si in range(n_sub):
                area_raw[idx[sub_lbl == si]] = aid
                area_to_group_raw[aid] = gi
                area_kws[aid] = skws[si]
                aid += 1
        else:
            area_raw[idx] = aid
            area_to_group_raw[aid] = gi
            area_kws[aid] = g_kws[gi][:5]
            aid += 1
    n_areas = aid

    # Build semantic link graph: each conversation links to top similar OLDER conversations
    log("Building semantic similarity link graph (older -> newer)")
    sim = E @ E.T
    np.fill_diagonal(sim, -1.0)
    # Time direction: src (newer) -> dst (older)
    src_list, dst_list = [], []
    # Also compute area-to-area affinity for ordering
    A_aff = np.zeros((n_groups, n_groups), dtype=np.float64)
    for i in range(N):
        older = fy < fy[i]
        row = np.where(older, sim[i], -1.0)
        cand = np.argpartition(row, -MAX_SIM_REFS)[-MAX_SIM_REFS:]
        cand = cand[row[cand] >= MIN_SIM]
        cand = cand[np.argsort(-row[cand])]
        for j in cand:
            src_list.append(i)
            dst_list.append(int(j))
            A_aff[g_raw[i], g_raw[j]] += float(row[j])

    src = np.array(src_list, dtype=np.uint32)
    dst = np.array(dst_list, dtype=np.uint32)
    # Sort + deduplicate
    keys = np.unique((src.astype(np.uint64) << np.uint64(32)) | dst.astype(np.uint64))
    src = (keys >> np.uint64(32)).astype(np.uint32)
    dst = (keys & np.uint64(0xFFFFFFFF)).astype(np.uint32)
    log(f"Similarity links: {len(src):,}")

    # Seriate groups left-to-right so linked groups sit adjacent
    g_order = seriate(A_aff, seed=7)
    g_remap = {old: new for new, old in enumerate(g_order)}
    group = np.array([g_remap[g] for g in g_raw], dtype=np.uint8)

    # Order areas inside each group
    ordered_areas = []
    for old_g in g_order:
        sub_as = [a for a in range(n_areas) if area_to_group_raw[a] == old_g]
        ordered_areas.extend(sub_as)
    a_remap = {old: new for new, old in enumerate(ordered_areas)}
    area = np.array([a_remap[a] for a in area_raw], dtype=np.uint8)

    # Build area/group metadata
    groups_meta = []
    for new_g, old_g in enumerate(g_order):
        kws = g_kws[old_g]
        nm = group_label_from_keywords(kws)
        groups_meta.append({
            "id": new_g,
            "key": f"g{new_g}",
            "name": nm,
            "slot": new_g,
        })

    areas_meta_base = []
    for new_a, old_a in enumerate(ordered_areas):
        new_g = g_remap[area_to_group_raw[old_a]]
        kws = area_kws[old_a]
        nm = label_from_keywords(kws, 2)
        areas_meta_base.append({
            "id": new_a,
            "key": f"a{new_a}",
            "name": nm,
            "short": nm.split(" & ")[0],
            "group": new_g,
            "slot": new_g,
            "rank": new_a,
            "papers": int((area == new_a).sum()),
        })

    # Place x: start from area slot + slight jitter from SVD1/SVD2, then barycenter smooth
    rng = np.random.default_rng(123)
    base_x = (area.astype(np.float64) + 0.5 + rng.uniform(-0.38, 0.38, N)) / n_areas

    # CSR for refs (src->dst) and cites (dst->src)
    refs_idx = np.zeros(N + 1, dtype=np.uint32)
    np.cumsum(np.bincount(src, minlength=N), out=refs_idx[1:])
    refs_dat = dst

    o_c = np.lexsort((src, dst))
    cites_src = src[o_c]
    cites_dst = dst[o_c]
    cites_idx = np.zeros(N + 1, dtype=np.uint32)
    np.cumsum(np.bincount(cites_dst, minlength=N), out=cites_idx[1:])
    cites_dat = cites_src

    # Barycenter sweep keeping conversations within their area band
    x_raw = base_x.copy()
    for _ in range(12):
        nx = x_raw.copy()
        for i in range(N):
            lo_r, hi_r = refs_idx[i], refs_idx[i + 1]
            lo_c, hi_c = cites_idx[i], cites_idx[i + 1]
            nbrs = np.concatenate([refs_dat[lo_r:hi_r], cites_dat[lo_c:hi_c]])
            if len(nbrs):
                m = float(x_raw[nbrs].mean())
                nx[i] = 0.65 * x_raw[i] + 0.35 * m
        # Clamp inside area's ordered interval so streams stay clean
        a_lo = area.astype(np.float64) / n_areas + 0.002
        a_hi = (area.astype(np.float64) + 1.0) / n_areas - 0.002
        x_raw = np.clip(nx, a_lo, a_hi)

    # Time-local CDF so every year spans full [0, 1] width and streams flow smoothly
    years_axis = list(range(Y0, Y1 + 1))  # [2023, 2024, 2025, 2026, 2027]
    area_lo = np.zeros((n_areas, len(years_axis)), dtype=np.float64)
    area_hi = np.zeros((n_areas, len(years_axis)), dtype=np.float64)
    for j, yr in enumerate(years_axis):
        # Smooth window centered at yr so 2027 boundary smoothly continues late 2026
        yr_center = min(float(yr), 2026.75)
        w = np.exp(-0.5 * ((fy - yr_center) / 0.55) ** 2)
        total_w = float(w.sum()) + 1e-12
        cum = 0.0
        for a in range(n_areas):
            aw = float(w[area == a].sum()) / total_w
            area_lo[a, j] = cum
            cum += aw
            area_hi[a, j] = cum
        area_hi[-1, j] = 1.0

    # Interpolate each conversation's x into its area's band [lo(fy), hi(fy)]
    x_norm = np.zeros(N, dtype=np.float64)
    for a in range(n_areas):
        mask = area == a
        if not mask.any():
            continue
        pos_in_band = (x_raw[mask] - (a / n_areas)) * n_areas
        pos_in_band = np.clip(pos_in_band, 0.03, 0.97)
        lo_t = np.interp(fy[mask], years_axis, area_lo[a])
        hi_t = np.interp(fy[mask], years_axis, area_hi[a])
        x_norm[mask] = lo_t + pos_in_band * (hi_t - lo_t)

    x_norm = np.clip(x_norm, 0.001, 0.999)
    yn = np.clip(warp(fy), 0.001, 0.999)

    # Slight vertical spread so exact same-day chats don't stack on a single pixel line
    yn = np.clip(yn + rng.uniform(-0.003, 0.003, N), 0.001, 0.999)

    xi = np.minimum(x_norm * 4294967296.0, 4294967295.0).astype(np.uint32)
    yi = np.minimum(yn * 4294967296.0, 4294967295.0).astype(np.uint32)

    # Build hist (years of linked follow-up activity, plus own year)
    half = np.zeros(N, dtype=np.uint8)
    recent = np.zeros(N, dtype=np.uint8)
    peak = np.zeros(N, dtype=np.uint8)
    hist_yr_list, hist_n_list = [], []
    hist_idx = np.zeros(N + 1, dtype=np.uint32)
    for i in range(N):
        y_cnt = Counter({int(year[i]): 1})
        lo_c, hi_c = cites_idx[i], cites_idx[i + 1]
        for q in cites_dat[lo_c:hi_c]:
            y_cnt[int(year[q])] += 1
        yrs_sorted = sorted(y_cnt.keys())
        ns_sorted = [y_cnt[y] for y in yrs_sorted]
        hist_yr_list.extend(yrs_sorted)
        hist_n_list.extend(ns_sorted)
        hist_idx[i + 1] = len(hist_yr_list)
        tot = sum(ns_sorted)
        rec_sum = sum(y_cnt[y] for y in yrs_sorted if y >= LAST_YEAR - 1)
        recent[i] = min(255, int(round(255 * rec_sum / max(1, tot))))
        # half-life in years
        acc = 0
        hl = 0
        for y, n_val in zip(yrs_sorted, ns_sorted):
            acc += n_val
            if acc * 2 >= tot:
                hl = max(0, y - int(year[i]))
                break
        half[i] = min(255, hl)
        pk_y = yrs_sorted[int(np.argmax(ns_sorted))]
        peak[i] = min(255, max(0, pk_y - int(year[i])))

    # Write serve directory atomically
    if serve.exists():
        shutil.rmtree(serve)
    serve.mkdir(parents=True, exist_ok=True)

    x_norm.astype(np.float64).tofile(serve / "x.f64")
    yn.astype(np.float64).tofile(serve / "y.f64")
    cites.astype(np.uint32).tofile(serve / "cites.u32")
    year.astype(np.uint16).tofile(serve / "year.u16")
    area.astype(np.uint8).tofile(serve / "area.u8")
    half.astype(np.uint8).tofile(serve / "half.u8")
    recent.astype(np.uint8).tofile(serve / "recent.u8")

    refs_idx.tofile(serve / "refs.idx")
    refs_dat.tofile(serve / "refs.dat")
    cites_idx.tofile(serve / "cites.idx")
    cites_dat.tofile(serve / "cites.dat")

    hist_idx.tofile(serve / "hist.idx")
    np.array(hist_yr_list, dtype=np.uint16).tofile(serve / "hist.yr")
    np.array(hist_n_list, dtype=np.uint32).tofile(serve / "hist.n")

    level = assign_levels(xi, yi)
    level.tofile(serve / "lvl.u8")
    maxL = int(level.max())
    log(f"Tile pyramid max level: {maxL}")

    # Write tiles
    tiles_dir = serve / "tiles"
    tiles_dir.mkdir(parents=True, exist_ok=True)
    yr8 = np.clip(year - 1900, 0, 255).astype(np.uint8)
    per_level = []
    for L in range(maxL + 1):
        p = np.flatnonzero(level == L)
        sh = np.uint64(32 - L)
        cx = (xi[p].astype(np.uint64) >> sh).astype(np.int64) if L else np.zeros(len(p), np.int64)
        cy = (yi[p].astype(np.uint64) >> sh).astype(np.int64) if L else np.zeros(len(p), np.int64)
        key = (cx << L) | cy
        o = np.argsort(key, kind="stable")
        per_level.append((p[o], key[o]))

    exists = [set(np.unique(k).tolist()) for _, k in per_level]
    write_index(serve / "tileindex.bin", [np.unique(k, return_counts=True) for _, k in per_level])

    n_tiles = 0
    for L, (p, key) in enumerate(per_level):
        starts = np.flatnonzero(np.r_[True, key[1:] != key[:-1]])
        ends = np.r_[starts[1:], len(p)]
        d = tiles_dir / str(L)
        d.mkdir(parents=True, exist_ok=True)
        for s_i, e_i in zip(starts, ends):
            tk = int(key[s_i])
            tp = p[s_i:e_i]
            cx, cy = tk >> L, tk & ((1 << L) - 1)
            mask = 0
            if L < maxL:
                nxt = exists[L + 1]
                for i in range(4):
                    ck = ((2 * cx + (i & 1)) << (L + 1)) | (2 * cy + (i >> 1))
                    if ck in nxt:
                        mask |= 1 << i
            n = len(tp)
            a = refs_idx[tp].astype(np.int64)
            cnt = np.minimum(refs_idx[tp + 1].astype(np.int64) - a, EDGES_PER_ITEM)
            esrc = np.repeat(np.arange(n, dtype=np.uint16), cnt)
            offs = np.arange(int(cnt.sum())) - np.repeat(np.cumsum(cnt) - cnt, cnt)
            tgt = refs_dat[np.repeat(a, cnt) + offs].astype(np.int64)
            ne = len(tgt)
            titles_js = [records[i]["title"] for i in tp]
            bylines_js = [f"{records[i]['model']} · {records[i]['n_msgs']} msgs" for i in tp]
            js = json.dumps({"t": titles_js, "a": bylines_js}, ensure_ascii=False, separators=(",", ":")).encode()
            parts = [
                struct.pack("<IHBBII", TILE_MAGIC, n, mask, L, ne, len(js)),
                xi[tp].tobytes(),
                yi[tp].tobytes(),
                tp.astype(np.uint32).tobytes(),
                cites[tp].astype(np.uint32).tobytes(),
                area[tp].tobytes(),
                half[tp].tobytes(),
                recent[tp].tobytes(),
                yr8[tp].tobytes(),
                xi[tgt].tobytes(),
                yi[tgt].tobytes(),
                esrc.tobytes(),
                b"\0" * ((-2 * ne) % 4),
                level[tgt].tobytes(),
                b"\0" * ((-ne) % 4),
                js,
            ]
            (d / f"{cx}_{cy}.bin").write_bytes(gzip.compress(b"".join(parts), compresslevel=6, mtime=0))
            n_tiles += 1

    log(f"Wrote {n_tiles:,} tiles")

    # bands.json
    areas_bands = []
    topics_bands = []
    for a_meta in areas_meta_base:
        a = a_meta["id"]
        lo = [round(float(v), 6) for v in area_lo[a]]
        hi = [round(float(v), 6) for v in area_hi[a]]
        areas_bands.append({**a_meta, "lo": lo, "hi": hi})
        topics_bands.append({"id": a, "name": a_meta["name"], "area": a, "lo": lo, "hi": hi, "papers": a_meta["papers"]})

    bands = {
        "label": "ChatGPT Memory",
        "years": years_axis,
        "groups": groups_meta,
        "areas": areas_bands,
        "topics": topics_bands,
    }
    (serve / "bands.json").write_text(json.dumps(bands, separators=(",", ":")))

    # meta.json
    meta = {
        "name": map_name,
        "label": "ChatGPT Memory",
        "short": "Chats",
        "papers": int(N),
        "edges": int(len(refs_dat)),
        "citations": int(cites.sum()),
        "y0": Y0,
        "y1": Y1,
        "t0": T0,
        "tileK": TILE_K,
        "maxLevel": maxL,
        "tiles": n_tiles,
        "lastYear": LAST_YEAR,
        "source": "Local ChatGPT Markdown export",
        "built": time.strftime("%Y-%m-%d %H:%M"),
        "groups": groups_meta,
        "areas": [{"id": a["id"], "key": a["key"], "name": a["name"], "group": a["group"]} for a in areas_meta_base],
        "yearCounts": np.bincount(np.clip(year - Y0, 0, Y1 - Y0), minlength=Y1 - Y0 + 1).tolist(),
        "timeTop": time_top(yn, cites),
    }
    (serve / "meta.json").write_text(json.dumps(meta, separators=(",", ":")))

    # papers.sqlite
    db_path = serve / "papers.sqlite"
    if db_path.exists():
        db_path.unlink()
    db = sqlite3.connect(db_path)
    db.executescript("""
      pragma page_size=8192; pragma journal_mode=off; pragma synchronous=off;
      create table papers(
        pid integer primary key, oa integer, doi text, title text, authors text, n_authors int,
        venue text, year int, date text, type text, topic int, area int, cites int,
        n_refs int, fwci real, year_listed int, adopted int, x real, y real, lvl int, half int, recent int, peak int);
      create table topics(topic integer primary key, name text, area int, subfield text);
    """)
    for i, r in enumerate(records):
        a = int(area[i])
        n_r = int(refs_idx[i + 1] - refs_idx[i])
        db.execute(
            "insert into papers values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                i,
                i + 1,
                None,
                r["title"],
                f"{r['model']}; {r['n_msgs']} msgs; {r['first_prompt'][:120]}",
                r["n_msgs"],
                r["model"],
                int(year[i]),
                r["date"],
                "conversation",
                a,
                a,
                int(cites[i]),
                n_r,
                None,
                None,
                0,
                float(x_norm[i]),
                float(yn[i]),
                int(level[i]),
                int(half[i]),
                int(recent[i]),
                int(peak[i]),
            ),
        )
    for a_meta in areas_meta_base:
        db.execute(
            "insert into topics values (?,?,?,?)",
            (a_meta["id"], a_meta["name"], a_meta["id"], groups_meta[a_meta["group"]]["name"]),
        )
    db.executescript("""
      create virtual table fts using fts5(title, authors, content='papers', content_rowid='pid',
        tokenize="unicode61 remove_diacritics 2", prefix='2 3 4', detail=column);
      insert into fts(rowid, title, authors) select pid, title, authors from papers;
      insert into fts(fts) values('optimize');
      create index papers_oa on papers(oa);
      analyze;
    """)
    db.commit()
    db.close()

    # Optional links.sqlite mapping oa -> local file:// URI so clicking opens the markdown note
    links_path = serve / "links.sqlite"
    if links_path.exists():
        links_path.unlink()
    ldb = sqlite3.connect(links_path)
    ldb.execute("create table links(oa integer primary key, url text, is_open int)")
    for i, r in enumerate(records):
        uri = Path(r["path"]).as_uri()
        ldb.execute("insert into links values (?,?,?)", (i + 1, uri, 1))
    ldb.commit()
    ldb.close()

    log(f"Done! Baked into {serve}")


if __name__ == "__main__":
    main()
