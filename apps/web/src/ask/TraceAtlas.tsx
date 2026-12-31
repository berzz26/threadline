import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fmt } from "../api";
import { FONT } from "../map/fonts";
import { rgb, themeOf } from "../map/theme";
import * as S from "../state";
import { Icon } from "../ui/icons";
import type { CardItem, ChatSource, TraceStep } from "./types";

interface Props {
  sources: ChatSource[];
  edges: [number, number][];
  trace: TraceStep[];
  live?: boolean;
  onOpenCard: (card: CardItem) => void;
  onShowOnMap?: () => void;
}

interface PlacedNode {
  source: ChatSource;
  x: number;
  y: number;
  r: number;
  color: string;
  rgb: [number, number, number];
  order: number;
}

interface CurveEdge {
  a: PlacedNode;
  b: PlacedNode;
  pts: { x: number; y: number; dist: number }[];
  length: number;
  delay: number;
  color: string;
  real: boolean;
}

const PAD_L = 56;
const PAD_R = 28;
const PAD_T = 28;
const PAD_B = 26;
const HEIGHT = 252;
const WAVE_SPEED = 420; // px/s, calm and silky like Map Atlas pen-stroke wave

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0 || 1)));
  return t * t * (3 - 2 * t);
}

/** Sample the exact Map Atlas vertical S-curve cubic Bezier (renderer.ts:350-353). */
function sampleSCurve(p0: { x: number; y: number }, p3: { x: number; y: number }, steps = 32) {
  const dy = (p3.y - p0.y) * 0.5;
  const c1x = p0.x;
  const c1y = p0.y + dy;
  const c2x = p3.x;
  const c2y = p3.y - dy;
  const pts: { x: number; y: number; dist: number }[] = [];
  let acc = 0;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const s = 1 - t;
    const x = s * s * s * p0.x + 3 * s * s * t * c1x + 3 * s * t * t * c2x + t * t * t * p3.x;
    const y = s * s * s * p0.y + 3 * s * s * t * c1y + 3 * s * t * t * c2y + t * t * t * p3.y;
    if (i > 0) {
      const prev = pts[i - 1];
      acc += Math.hypot(x - prev.x, y - prev.y);
    }
    pts.push({ x, y, dist: acc });
  }
  return { pts, length: Math.max(acc, 1) };
}

function shortenTitle(title: string, max = 30): string {
  return title.length <= max ? title : title.slice(0, max - 1).trimEnd() + "…";
}

function formatArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? `"${v}"` : String(v)}`)
    .join(", ");
}

export function TraceAtlas({ sources, edges, trace, live = false, onOpenCard, onShowOnMap }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(680);
  const [hovered, setHovered] = useState<PlacedNode | null>(null);
  const [replayKey, setReplayKey] = useState(0);
  const [showDetails, setShowDetails] = useState(false);
  const nodeBirthRef = useRef<Map<number, number>>(new Map());
  const edgeBirthRef = useRef<Map<string, number>>(new Map());
  const lastReplayRef = useRef(0);
  const seenSourcesKey = sources.map((s) => s.pid).join(",");

  const theme = themeOf(S.theme.value, S.activeStyle.value);
  const dark = theme.name === "dark";
  const areaSlot = S.areaSlot.value;

  // Responsive canvas width
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => setWidth(Math.max(280, Math.floor(el.clientWidth)));
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Project real map (x, y) coordinates cleanly into the snippet viewport.
  const layout = useMemo(() => {
    if (!sources.length) return { nodes: [] as PlacedNode[], curves: [] as CurveEdge[], yearTicks: [] as { year: number; y: number }[], totalDuration: 1200 };

    const xs = sources.map((s) => s.x);
    const ys = sources.map((s) => s.y);
    let minX = Math.min(...xs);
    let maxX = Math.max(...xs);
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);

    if (maxX - minX < 0.08) {
      const mid = (minX + maxX) * 0.5;
      minX = mid - 0.06;
      maxX = mid + 0.06;
    }
    if (maxY - minY < 0.08) {
      const mid = (minY + maxY) * 0.5;
      minY = mid - 0.08;
      maxY = mid + 0.08;
    }

    const innerW = Math.max(120, width - PAD_L - PAD_R);
    const innerH = Math.max(100, HEIGHT - PAD_T - PAD_B);
    const maxWords = Math.max(...sources.map((s) => s.words || 100), 100);

    // Build order index from trace steps so threads animate in the exact order retrieved.
    const orderMap = new Map<number, number>();
    let seq = 0;
    for (const st of trace) {
      for (const pid of st.pids) {
        if (!orderMap.has(pid)) orderMap.set(pid, seq++);
      }
    }

    const nodes: PlacedNode[] = sources.map((s, idx) => {
      const nx = (s.x - minX) / (maxX - minX);
      // Higher y on the world map = newer (top of canvas).
      const ny = 1 - (s.y - minY) / (maxY - minY);
      const slot = areaSlot[s.area] ?? 7;
      const hex = theme.slots[slot] ?? theme.ink;
      const wScale = Math.pow((s.words || 100) / maxWords, 0.35);
      const r = s.read ? 6.5 + wScale * 6.5 : 3.2 + wScale * 3.8;
      return {
        source: s,
        x: PAD_L + nx * innerW,
        y: PAD_T + ny * innerH,
        r,
        color: hex,
        rgb: rgb(hex),
        order: orderMap.get(s.pid) ?? 100 + idx,
      };
    });

    // Gentle iterative relaxation so overlapping bubbles stay legible without losing map geometry.
    for (let iter = 0; iter < 14; iter++) {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i];
          const b = nodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy) || 0.01;
          const minSep = a.r + b.r + 5;
          if (dist < minSep) {
            const push = (minSep - dist) * 0.45;
            const ux = dx / dist;
            const uy = dy / dist;
            a.x -= ux * push;
            a.y -= uy * push;
            b.x += ux * push;
            b.y += uy * push;
          }
        }
      }
      for (const n of nodes) {
        n.x = Math.max(PAD_L + n.r + 4, Math.min(width - PAD_R - n.r - 4, n.x));
        n.y = Math.max(PAD_T + n.r + 4, Math.min(HEIGHT - PAD_B - n.r - 4, n.y));
      }
    }

    const byPid = new Map(nodes.map((n) => [n.source.pid, n]));
    const curves: CurveEdge[] = [];
    const pairSeen = new Set<string>();

    // 1. Real semantic graph edges returned by the server.
    for (const [srcPid, dstPid] of edges) {
      const a = byPid.get(srcPid);
      const b = byPid.get(dstPid);
      if (!a || !b) continue;
      const key = `${Math.min(srcPid, dstPid)}:${Math.max(srcPid, dstPid)}`;
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      const { pts, length } = sampleSCurve(a, b);
      const delay = Math.min(a.order, b.order) * 75;
      curves.push({ a, b, pts, length, delay, color: a.source.read ? a.color : b.color, real: true });
    }

    // 2. Gentle retrieval thread connecting the primary `read` nodes in sequence so
    //    even disconnected sources visibly form one smooth glowing thread.
    const readNodes = nodes.filter((n) => n.source.read).sort((p, q) => p.order - q.order);
    const anchors = readNodes.length >= 2 ? readNodes : [...nodes].sort((p, q) => p.order - q.order).slice(0, 6);
    for (let i = 0; i < anchors.length - 1; i++) {
      const a = anchors[i];
      const b = anchors[i + 1];
      const key = `${Math.min(a.source.pid, b.source.pid)}:${Math.max(a.source.pid, b.source.pid)}`;
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      const { pts, length } = sampleSCurve(a, b);
      curves.push({ a, b, pts, length, delay: i * 160, color: b.color, real: false });
    }

    // If some matched nodes still have zero links, attach softly to the nearest read node.
    if (anchors.length) {
      const linked = new Set<number>();
      for (const c of curves) {
        linked.add(c.a.source.pid);
        linked.add(c.b.source.pid);
      }
      for (const n of nodes) {
        if (linked.has(n.source.pid)) continue;
        let nearest = anchors[0];
        let bestD = Infinity;
        for (const a of anchors) {
          const d = Math.hypot(a.x - n.x, a.y - n.y);
          if (d < bestD) {
            bestD = d;
            nearest = a;
          }
        }
        const { pts, length } = sampleSCurve(nearest, n);
        curves.push({ a: nearest, b: n, pts, length, delay: 180 + (n.order % 8) * 60, color: n.color, real: false });
      }
    }

    // Year ticks along the left axis
    const minYr = Math.min(...sources.map((s) => s.year));
    const maxYr = Math.max(...sources.map((s) => s.year));
    const yearTicks: { year: number; y: number }[] = [];
    if (minYr === maxYr) {
      yearTicks.push({ year: maxYr, y: HEIGHT * 0.5 });
    } else {
      for (let yr = minYr; yr <= maxYr; yr++) {
        const avg = nodes.filter((n) => n.source.year === yr);
        if (avg.length) {
          yearTicks.push({ year: yr, y: avg.reduce((s, n) => s + n.y, 0) / avg.length });
        }
      }
    }

    const maxFinish = curves.reduce((m, c) => Math.max(m, c.delay + (c.length / WAVE_SPEED) * 1000 + 260), 900);
    return { nodes, curves, yearTicks, totalDuration: maxFinish };
  }, [sources, edges, trace, width, areaSlot, theme]);

  // Animated 60fps canvas renderer matching Map Atlas pen-stroke Bezier + glowing tip.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(HEIGHT * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const nowInit = performance.now();
    // On replay, wipe birth timestamps so the full choreography plays again.
    if (replayKey !== lastReplayRef.current) {
      lastReplayRef.current = replayKey;
      nodeBirthRef.current.clear();
      edgeBirthRef.current.clear();
    }
    const nodeBirth = nodeBirthRef.current;
    const edgeBirth = edgeBirthRef.current;
    for (const n of layout.nodes) {
      if (!nodeBirth.has(n.source.pid)) {
        // Live mode: pop in immediately as discovered. Static/replay: stagger smoothly.
        nodeBirth.set(n.source.pid, live ? nowInit : nowInit + Math.min(n.order * 65, 700));
      }
    }
    for (const c of layout.curves) {
      const ek = `${Math.min(c.a.source.pid, c.b.source.pid)}:${Math.max(c.a.source.pid, c.b.source.pid)}`;
      if (!edgeBirth.has(ek)) {
        edgeBirth.set(ek, live ? nowInit + 60 : nowInit + c.delay);
      }
    }
    let raf = 0;

    const hoveredPid = hovered?.source.pid ?? null;
    const connected = new Set<number>();
    if (hoveredPid !== null) {
      connected.add(hoveredPid);
      for (const c of layout.curves) {
        if (c.a.source.pid === hoveredPid) connected.add(c.b.source.pid);
        if (c.b.source.pid === hoveredPid) connected.add(c.a.source.pid);
      }
    }

    const drawFrame = (now: number) => {
      // Ground
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = theme.surface;
      ctx.fillRect(0, 0, width, HEIGHT);

      // Subtle atmospheric stream washes behind each topic cluster
      for (const n of layout.nodes) {
        if (!n.source.read) continue;
        const grad = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, 92);
        const [r, g, b] = n.rgb;
        grad.addColorStop(0, `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${dark ? 0.14 : 0.08})`);
        grad.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = grad;
        ctx.fillRect(n.x - 92, n.y - 92, 184, 184);
      }

      // Faint horizontal time rules & year ticks (Atlas style)
      ctx.font = `500 10.5px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "right";
      for (const tick of layout.yearTicks) {
        ctx.strokeStyle = dark ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.06)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(PAD_L - 8, Math.round(tick.y) + 0.5);
        ctx.lineTo(width - 10, Math.round(tick.y) + 0.5);
        ctx.stroke();

        ctx.fillStyle = theme.ink3;
        ctx.fillText(String(tick.year), PAD_L - 14, tick.y);
      }

      // Curved threads with exact Map Atlas pen-stroke easing + bright glowing lead tip
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (dark) ctx.globalCompositeOperation = "lighter";

      for (const c of layout.curves) {
        const ek = `${Math.min(c.a.source.pid, c.b.source.pid)}:${Math.max(c.a.source.pid, c.b.source.pid)}`;
        const bornAt = edgeBirth.get(ek) ?? now;
        const localMs = reduced ? 1e6 : now - bornAt;
        if (localMs <= 0) continue;
        const wave = (localMs / 1000) * WAVE_SPEED;
        const u = Math.min(wave / c.length, 1);
        // Exact easing from renderer.ts: L * (1.2*u - 0.2*u^4)
        const front = wave < c.length ? c.length * (1.2 * u - 0.2 * u * u * u * u) : c.length + 0.4 * (wave - c.length);

        const isHoverEdge = hoveredPid !== null && (c.a.source.pid === hoveredPid || c.b.source.pid === hoveredPid);
        const dimFactor = hoveredPid === null ? 1 : isHoverEdge ? 1.35 : 0.22;
        const baseAlpha = (c.real ? (dark ? 0.48 : 0.42) : (dark ? 0.28 : 0.22)) * dimFactor;
        const [r, g, b] = rgb(c.color);
        const cr = Math.round(r * 255);
        const cg = Math.round(g * 255);
        const cb = Math.round(b * 255);

        // Draw segmented stroke so the bright glowing lead tip matches the shader smoothly
        const baseW = (c.real ? 1.55 : 1.05) * (isHoverEdge ? 1.35 : 1);
        for (let i = 1; i < c.pts.length; i++) {
          const p0 = c.pts[i - 1];
          const p1 = c.pts[i];
          if (p0.dist > front) break;
          const tailFade = 1 - smoothstep(front - 10, front, p1.dist);
          if (tailFade <= 0.01) continue;
          const lead = smoothstep(front - 110, front - 10, p1.dist);
          const boost = 1 + 2.4 * lead * lead;
          const alpha = Math.min(1, baseAlpha * tailFade * boost);
          const swell = 0.7 + 0.5 * (i / c.pts.length);

          ctx.strokeStyle = `rgba(${Math.min(255, Math.round(cr + (255 - cr) * lead * 0.45))},${Math.min(255, Math.round(cg + (255 - cg) * lead * 0.45))},${Math.min(255, Math.round(cb + (255 - cb) * lead * 0.45))},${alpha})`;
          ctx.lineWidth = baseW * swell * (1 + 0.55 * lead);
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
      }

      ctx.globalCompositeOperation = "source-over";

      // Draw bubbles (Atlas style: surface gap ring, halo on read bubbles, hollow ring on matched)
      const labelBoxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
      for (const n of layout.nodes) {
        const bornAt = nodeBirth.get(n.source.pid) ?? now;
        const appear = reduced ? 1 : smoothstep(0, 1, (now - bornAt) / 280);
        if (appear <= 0.01) continue;

        const isHover = hoveredPid === n.source.pid;
        const isConn = hoveredPid === null || connected.has(n.source.pid);
        const alpha = (isConn ? 1 : 0.28) * appear;
        const r = n.r * (0.75 + 0.25 * appear) * (isHover ? 1.18 : 1);
        const [cr, cg, cb] = n.rgb;
        const rgbStr = `${Math.round(cr * 255)},${Math.round(cg * 255)},${Math.round(cb * 255)}`;

        if (n.source.read && dark) {
          const halo = ctx.createRadialGradient(n.x, n.y, r * 0.6, n.x, n.y, r + 16);
          halo.addColorStop(0, `rgba(${rgbStr},${0.36 * alpha})`);
          halo.addColorStop(1, "rgba(0,0,0,0)");
          ctx.fillStyle = halo;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 16, 0, Math.PI * 2);
          ctx.fill();
        }

        // Surface gap ring
        ctx.fillStyle = theme.surface;
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 1.4, 0, Math.PI * 2);
        ctx.fill();

        if (n.source.read) {
          ctx.fillStyle = `rgba(${rgbStr},${alpha})`;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
          ctx.fill();
        } else {
          // Hollow matched bubble
          ctx.fillStyle = `rgba(${rgbStr},${0.16 * alpha})`;
          ctx.strokeStyle = `rgba(${rgbStr},${0.88 * alpha})`;
          ctx.lineWidth = 1.35;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }

        if (isHover) {
          ctx.strokeStyle = theme.ink;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 4.5, 0, Math.PI * 2);
          ctx.stroke();
        }

        labelBoxes.push({ x0: n.x - r - 2, y0: n.y - r - 2, x1: n.x + r + 2, y1: n.y + r + 2 });
      }

      // Draw crisp Atlas-style labels for read bubbles (avoiding collisions)
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const candidates = layout.nodes
        .filter((n) => n.source.read || hoveredPid === n.source.pid)
        .sort((a, b) => Number(b.source.pid === hoveredPid) - Number(a.source.pid === hoveredPid) || b.r - a.r);

      for (const n of candidates) {
        const text = shortenTitle(n.source.title, n.source.pid === hoveredPid ? 40 : 28);
        ctx.font = `${n.source.pid === hoveredPid ? 600 : 500} 11.5px ${FONT}`;
        const tw = ctx.measureText(text).width;
        const leftSpace = n.x - n.r - 10 - tw > PAD_L;
        const lx = leftSpace ? n.x - n.r - 10 - tw : n.x + n.r + 9;
        const clampedX = Math.max(PAD_L + 2, Math.min(width - tw - 10, lx));
        const box = { x0: clampedX - 3, y0: n.y - 8, x1: clampedX + tw + 3, y1: n.y + 8 };
        if (n.source.pid !== hoveredPid && labelBoxes.some((b) => box.x0 < b.x1 && box.x1 > b.x0 && box.y0 < b.y1 && box.y1 > b.y0)) {
          continue;
        }
        labelBoxes.push(box);
        // Subtle surface halo under text for crisp legibility over threads
        ctx.lineWidth = 3.5;
        ctx.strokeStyle = theme.surface;
        ctx.strokeText(text, clampedX, n.y);
        ctx.fillStyle = n.source.pid === hoveredPid ? theme.ink : dark ? "rgba(238,238,238,0.88)" : "rgba(28,28,28,0.88)";
        ctx.fillText(text, clampedX, n.y);
      }

      // Keep animating while live OR while any newly arrived curve/node hasn't finished drawing yet.
      let stillAnimating = false;
      if (!reduced) {
        for (const n of layout.nodes) {
          if (now - (nodeBirth.get(n.source.pid) ?? 0) < 350) { stillAnimating = true; break; }
        }
        if (!stillAnimating) {
          for (const c of layout.curves) {
            const ek = `${Math.min(c.a.source.pid, c.b.source.pid)}:${Math.max(c.a.source.pid, c.b.source.pid)}`;
            const finishMs = (c.length / WAVE_SPEED) * 1000 + 320;
            if (now - (edgeBirth.get(ek) ?? 0) < finishMs) { stillAnimating = true; break; }
          }
        }
      }

      if (live && !reduced) {
        const pulse = (Math.sin(now * 0.005) + 1) * 0.5;
        const last = layout.nodes[layout.nodes.length - 1];
        if (last) {
          ctx.strokeStyle = `rgba(${Math.round(last.rgb[0] * 255)},${Math.round(last.rgb[1] * 255)},${Math.round(last.rgb[2] * 255)},${0.18 + 0.35 * pulse})`;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(last.x, last.y, last.r + 6 + pulse * 10, 0, Math.PI * 2);
          ctx.stroke();
        }
        raf = requestAnimationFrame(drawFrame);
      } else if (stillAnimating) {
        raf = requestAnimationFrame(drawFrame);
      }
    };

    raf = requestAnimationFrame(drawFrame);
    return () => cancelAnimationFrame(raf);
  }, [layout, width, theme, dark, hovered, replayKey, live, seenSourcesKey]);

  const handleMove = (e: MouseEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    let best: PlacedNode | null = null;
    let bestD = 18;
    for (const n of layout.nodes) {
      const d = Math.hypot(mx - n.x, my - n.y);
      if (d <= n.r + 8 && d < bestD) {
        bestD = d;
        best = n;
      }
    }
    setHovered((prev) => (prev?.source.pid === best?.source.pid ? prev : best));
  };

  const readCount = sources.filter((s) => s.read).length;
  const matchedCount = sources.length - readCount;

  return (
    <div class="ta-wrap" ref={wrapRef}>
      <div class="ta-canvas-box">
        {sources.length > 0 ? (
          <canvas
            ref={canvasRef}
            class="ta-canvas"
            style={{ width: `${width}px`, height: `${HEIGHT}px`, cursor: hovered ? "pointer" : "default" }}
            onPointerMove={handleMove as any}
            onPointerLeave={() => setHovered(null)}
            onClick={() => hovered && onOpenCard(hovered.source)}
          />
        ) : (
          <div class="ta-empty">
            <span class="ta-pulse-dot" />
            <span>{live ? "Scanning your conversation atlas…" : "No linked conversations"}</span>
          </div>
        )}

        {hovered && (
          <div
            class="ta-tooltip"
            style={{
              left: `${Math.min(width - 230, Math.max(12, hovered.x + 14))}px`,
              top: `${Math.max(10, hovered.y - 54)}px`,
            }}
          >
            <div class="ta-tip-title">{hovered.source.title}</div>
            <div class="ta-tip-meta">
              <span class="swatch" style={{ background: hovered.color }} />
              <span>{hovered.source.areaName || hovered.source.groupName}</span>
              <span>·</span>
              <span>{hovered.source.year}</span>
              <span>·</span>
              <span>{fmt.compact(hovered.source.words)} words</span>
            </div>
          </div>
        )}

        <div class="ta-overlay-actions">
          {sources.length > 0 && (
            <button
              type="button"
              class="ta-icon-btn"
              title="Replay thread animation"
              onClick={() => setReplayKey((k) => k + 1)}
            >
              <Icon name="reset" size={13} />
            </button>
          )}
          {onShowOnMap && sources.length > 0 && (
            <button type="button" class="ta-map-pill" onClick={onShowOnMap}>
              Open in Atlas →
            </button>
          )}
        </div>
      </div>

      <div class="ta-foot">
        <span class="ta-summary">
          {sources.length > 0 ? (
            <>
              <span class="ta-dot-solid" /> {readCount} read
              {matchedCount > 0 && (
                <>
                  <span class="ta-sep">·</span>
                  <span class="ta-dot-hollow" /> {matchedCount} linked
                </>
              )}
            </>
          ) : (
            <span>{live ? `${trace.length} lookup${trace.length === 1 ? "" : "s"} so far` : "Direct answer"}</span>
          )}
        </span>
        {trace.length > 0 && (
          <button type="button" class="ta-details-toggle" onClick={() => setShowDetails((v) => !v)}>
            {showDetails ? "Hide steps" : `Steps (${trace.length})`}
          </button>
        )}
      </div>

      {showDetails && trace.length > 0 && (
        <ol class="ta-steps">
          {trace.map((st) => (
            <li key={st.step}>
              <span class="ta-step-tool">{st.tool}</span>
              {formatArgs(st.args) && <span class="ta-step-args"> ({formatArgs(st.args)})</span>}
              <span class="ta-step-meta"> — {st.summary} · {st.durationMs}ms</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
