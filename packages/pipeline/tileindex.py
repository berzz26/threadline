"""
The tile index: which tiles exist, and how many papers each one stands for.

The client reads it once (so it never has to probe for a tile) and uses the
counts to say how many papers of the view have no dot yet: a tile holds the
most cited papers of its square, and everything else in that square lies in
the tiles beneath it.

tileindex.bin, little endian:

  u32 magic 'PTI2' | u32 levels
  per level:  u32 n | u32 key[n] (sorted; key = x * 2^level + y) | u32 under[n]

under[i] is the number of papers in that tile and in every tile beneath it.
(The first version, 'PTIX', had no counts.)

bake.py writes it for every set of tiles. Run this file to rewrite the index
of tiles baked before the counts existed, from the tiles themselves:

  python pipeline/tileindex.py --name cs
"""
import argparse
import json
import struct
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
MAGIC = 0x32495450       # 'PTI2'
MAGIC_V1 = 0x58495450    # 'PTIX'
TILE_MAGIC = 0x324C5450  # 'PTL2'


def write_index(path, levels):
    """levels: per level, (keys, own): the tiles' keys and how many papers each holds itself."""
    keys = [np.asarray(k, dtype=np.int64) for k, _ in levels]
    under = [np.asarray(c, dtype=np.int64).copy() for _, c in levels]
    for L in range(len(levels)):
        o = np.argsort(keys[L], kind="stable")
        keys[L], under[L] = keys[L][o], under[L][o]
    # add every level to the one above it, deepest first
    for L in range(len(levels) - 1, 0, -1):
        cx, cy = keys[L] >> L, keys[L] & ((1 << L) - 1)
        parent = ((cx >> 1) << (L - 1)) | (cy >> 1)
        at = np.searchsorted(keys[L - 1], parent)
        assert (at < len(keys[L - 1])).all() and (keys[L - 1][at] == parent).all(), "a tile without its parent"
        np.add.at(under[L - 1], at, under[L])
    tmp = Path(str(path) + ".tmp")
    with open(tmp, "wb") as f:
        f.write(struct.pack("<II", MAGIC, len(levels)))
        for k, u in zip(keys, under):
            f.write(struct.pack("<I", len(k)))
            f.write(k.astype(np.uint32).tobytes())
            f.write(u.astype(np.uint32).tobytes())
    tmp.replace(path)
    return int(under[0].sum()) if len(under) else 0


def read_keys(path):
    """the keys of each level, from an index of either version"""
    buf = Path(path).read_bytes()
    magic, levels = struct.unpack_from("<II", buf, 0)
    assert magic in (MAGIC, MAGIC_V1), hex(magic)
    out, o = [], 8
    for _ in range(levels):
        (n,) = struct.unpack_from("<I", buf, o)
        o += 4
        out.append(np.frombuffer(buf, dtype=np.uint32, count=n, offset=o).astype(np.int64))
        o += n * 4 * (2 if magic == MAGIC else 1)
    return out


def tile_count(path):
    """how many papers a tile file holds: the u16 after its magic"""
    with open(path, "rb") as f:
        head = zlib.decompressobj(31).decompress(f.read(512), 8)
    magic, count = struct.unpack_from("<IH", head, 0)
    assert magic == TILE_MAGIC, (path, hex(magic))
    return count


def upgrade(directory):
    """rewrite <directory>/tileindex.bin with counts read from <directory>/tiles"""
    keys = read_keys(directory / "tileindex.bin")
    levels = []
    with ThreadPoolExecutor(16) as pool:
        for L, ks in enumerate(keys):
            paths = [directory / "tiles" / str(L) / f"{int(k) >> L}_{int(k) & ((1 << L) - 1)}.bin" for k in ks]
            levels.append((ks, np.fromiter(pool.map(tile_count, paths), dtype=np.int64, count=len(paths))))
    return write_index(directory / "tileindex.bin", levels), sum(len(k) for k in keys)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", default="cs")
    args = ap.parse_args()
    serve = ROOT / "data" / "build" / args.name / "serve"
    meta = json.loads((serve / "meta.json").read_text())
    for d in [serve] + sorted(p for p in (serve / "lens").glob("*") if (p / "tileindex.bin").exists()):
        total, tiles = upgrade(d)
        assert total == meta["papers"], f"{d}: the tiles hold {total} papers, the map has {meta['papers']}"
        print(f"{args.name} {d.relative_to(serve) if d != serve else 'field'}: {tiles:,} tiles, {total:,} papers")
    # meta.json changing is what tells a running server to load the map afresh
    (serve / "meta.json").touch()


if __name__ == "__main__":
    main()
