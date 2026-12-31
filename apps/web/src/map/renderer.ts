// WebGL2 renderer: papers as instanced discs, citations as instanced curves.
//
// Positions are never sent to the GPU in world coordinates (a float32 cannot
// hold 14M papers' worth of precision). Each tile's papers are float32 offsets
// from the tile's origin, and the tile's own on-screen origin is computed in
// double precision on the CPU and passed as a uniform.
import { rgb, type ColorMode, type Theme } from "./theme";
import { program } from "./gl";
import { EDGE_STRIDE, POINT_STRIDE, type Tile } from "./tiles";
import { BOUNCE_LIFT, radius } from "./view";
import type { Warp } from "./warp";

/** samples down the screen of the masked-lens boundary (see PapersMap.rowCuts) */
export const CUT_N = 33;
const CURVE_SEGMENTS = 32; // highlighted links: few of them, drawn large
const AMBIENT_SEGMENTS = 14; // background links: tens of thousands, short on screen

// Fields that are switched off close up, and the rest spread over the width
// (see warp.ts): both vertex shaders move a field position sideways by this.
// u_warp holds, per year row, the edges of the runs of streams: r where an edge
// is stored, g and b where it is drawn before and after the slide in progress,
// a the row's world y.
const WARP_GLSL = `
uniform highp sampler2D u_warp;
uniform ivec2 u_wn;      // edges per row (0: no warp), rows
uniform float u_own;     // 1: the positions stored in what is being drawn are field positions, and so are warped
uniform float u_turn;    // 1, except while time is being flipped: every y, as px from the middle of the view, is scaled by it (-1 = still the old way up)
uniform vec4 u_wv;       // px of world x = 0, px per world unit across; the same for y
uniform vec4 u_wt;       // t0, first year and base of the time axis; how far along the slide
// x: px to add to a screen position's x (c: px from the viewport centre);
// y: how open the stretch it lies in is, 0 where a hidden field has closed up
vec2 warpAt(vec2 c) {
  if (u_wn.x == 0) return vec2(0.0, 1.0);
  float wx = (c.x - u_wv.x) / u_wv.y;
  float wy = (c.y - u_wv.z) / u_wv.w;
  float year = u_wt.x - (u_wt.x - u_wt.y) * pow(u_wt.z, wy);
  int j = int(clamp(floor(year - u_wt.y), 0.0, float(u_wn.y - 2)));
  vec4 a = texelFetch(u_warp, ivec2(0, j), 0);
  vec4 b = texelFetch(u_warp, ivec2(0, j + 1), 0);
  float t = clamp((wy - a.a) / (b.a - a.a), 0.0, 1.0);
  vec4 lo = mix(a, b, t);
  float w = wx;
  float open = 1.0;
  if (wx > lo.r) {
    for (int k = 1; k < 64; k++) {
      if (k >= u_wn.x) break;
      vec4 hi = mix(texelFetch(u_warp, ivec2(k, j), 0), texelFetch(u_warp, ivec2(k, j + 1), 0), t);
      if (wx <= hi.r || k == u_wn.x - 1) {
        float f = hi.r > lo.r ? min((wx - lo.r) / (hi.r - lo.r), 1.0) : 0.0;
        w = mix(mix(lo.g, hi.g, f), mix(lo.b, hi.b, f), u_wt.w) + max(wx - hi.r, 0.0);
        if (hi.r > lo.r && wx <= hi.r) open = mix(hi.g - lo.g, hi.b - lo.b, u_wt.w) / (hi.r - lo.r);
        break;
      }
      lo = hi;
    }
  }
  return vec2((w - wx) * u_wv.y, open);
}
`;

const WARP_U = ["u_warp", "u_wn", "u_wv", "u_wt", "u_turn", "u_own"];

const POINT_VS = `#version 300 es
#define CUT_N ${CUT_N}
precision highp float;
layout(location=0) in vec2 a_corner;
layout(location=1) in vec2 a_pos;
layout(location=2) in float a_cites;
layout(location=3) in vec4 a_meta;   // colour slot, half-life (y), recent share (0..255), year - 1900
layout(location=4) in float a_jit;   // 0..1, fixed per paper
layout(location=5) in float a_given; // world x in the field arrangement, for a tile that was given it (lens 4)
uniform vec2 u_origin;   // px from viewport centre to the tile's (0,0)
uniform vec2 u_scale;    // px per tile unit
uniform vec2 u_res;
uniform float u_boost;
uniform float u_paperBoost;
uniform vec3 u_bounce;   // hovered paper centre and the spring displacement, in pixels
uniform float u_alpha;
uniform float u_grow;
uniform vec2 u_cut;      // reveal line in tile units (y), and the width of its soft edge
uniform float u_visFloor;
uniform int u_mask;
uniform int u_mode;
uniform vec3 u_slots[8];
uniform vec3 u_ramp[7];
uniform vec3 u_muted;
uniform float u_now;
// Arrangements. A tile stores its papers' positions in one lens; any other
// lens is computed here (see map/lens.ts), so papers can slide between two.
uniform ivec2 u_lens;    // from, to: 0 = the stored position, 1 citations, 2 recent citations, 3 half-life, 4 = the field position given with the tile
uniform float u_mix;     // 0 = from, 1 = to
uniform vec4 u_lp;       // log10 range of lens 1, of lens 2, px per world unit, px of world x = 0
uniform float u_cutx[CUT_N];   // masked lens: per screen row, the px left of which the row is incomplete
uniform float u_masked;
uniform float u_glow;    // 1: papers still being cited give off light (dark surface); 0: no halo
uniform float u_wave;    // a selection drawing itself outward: px from u_origin reached so far (1e9 = all of it)
uniform float u_along;   // 1: the links of a hovered or a chosen paper, drawn along their length; a paper at the end of one appears as its link arrives
out vec2 v_uv;
out vec3 v_color;
out float v_r;
out float v_alpha;
out float v_span;        // px from the centre to the corner of the quad along an axis
out float v_live;        // 0 = no longer cited (drawn hollow) .. 1 = cited as fast as ever (drawn solid)
out float v_halo;        // strength of the halo
${WARP_GLSL}

vec3 ramp(float t) {
  float f = clamp(t, 0.0, 1.0) * 6.0;
  int i = int(min(floor(f), 5.0));
  return mix(u_ramp[i], u_ramp[i + 1], f - float(i));
}

float lensX(int id, float own, float cy) {
  if (id == 0) return own;
  if (id == 4) {
    float gx = u_lp.w + a_given * u_lp.z;
    return gx + warpAt(vec2(gx, cy)).x;
  }
  float u;
  if (id == 1) u = log(a_cites + 1.0 + a_jit) * 0.4342945 / u_lp.x;
  else if (id == 2) u = log(a_cites * a_meta.z / 255.0 + 1.0 + a_jit) * 0.4342945 / u_lp.y;
  else u = a_meta.y > 254.0 ? 0.035 * a_jit : 0.06 + 0.94 * min(1.0, (a_meta.y + a_jit) / max(u_now - (1900.0 + a_meta.w), 1.0));
  return u_lp.w + (0.02 + 0.94 * u) * u_lp.z;
}

void main() {
  int slot = int(a_meta.x + 0.5);
  // a field that is switched off is not drawn; while the streams are still
  // closing up or opening out, its papers ride along and fade with the room they have
  bool sliding = u_wn.x != 0 && u_wt.w < 1.0;
  if (((u_mask >> slot) & 1) == 0 && !sliding) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 c = u_origin + a_pos * u_scale;
  vec2 wp = u_own > 0.5 ? warpAt(c) : vec2(0.0, 1.0);
  c.x += wp.x;
  float size = 0.21 + 0.11 * pow(a_cites + 1.0, 0.42);
  float r0 = 0.6 + size * u_boost;
  // papers too small to read at this zoom fade out, so the citation bar for
  // "worth drawing" is the same everywhere on the map
  float vis = max(smoothstep(1.2, 1.75, r0), u_visFloor);
  // the opening reveal: nothing newer than the sweep line yet
  vis *= 1.0 - smoothstep(u_cut.x - u_cut.y, u_cut.x, a_pos.y);
  if (u_masked > 0.5) {
    float f = clamp((c.y / u_res.y + 0.5) * float(CUT_N - 1), 0.0, float(CUT_N - 1));
    int i = int(min(floor(f), float(CUT_N - 2)));
    float cut = mix(u_cutx[i], u_cutx[i + 1], f - float(i));
    vis *= smoothstep(cut - 10.0, cut + 2.0, c.x);
  }
  if (sliding) vis *= smoothstep(0.0, 0.3, wp.y);
  if (vis <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  if (u_along > 0.5) {
    // Measure from the drawn origin, so filtering never delays the
    // highlighted paper itself. Only its neighbours should fade in.
    vec2 origin = u_origin;
    if (u_own > 0.5) origin.x += warpAt(origin).x;
    vec2 delta = abs(c - origin);
    float way = delta.x + delta.y * abs(u_turn);
    vis *= way < 1.0 ? 1.0 : smoothstep(0.8, 0.95, u_wave / way);
  } else vis *= 1.0 - smoothstep(u_wave - 50.0, u_wave, abs(c.y - u_origin.y));
  if (u_lens.x != u_lens.y) c.x = mix(lensX(u_lens.x, c.x, c.y), lensX(u_lens.y, c.x, c.y), u_mix);
  float r = min(46.0, 0.6 + size * u_paperBoost) * u_grow;
  c.y *= u_turn;
  if (u_bounce.z != 0. && distance(c, u_bounce.xy) < .55) {
    r += u_bounce.z;
    c.y -= ${BOUNCE_LIFT} * u_bounce.z;
  }
  // Vitality: citations in the last three years against the paper's own
  // lifetime pace. 1 = arriving as fast as ever; near 0 = nobody cites it now.
  float span = max(u_now - (1900.0 + a_meta.w), 3.0);
  float vit = a_meta.z / 255.0 * span / 3.0;
  v_live = smoothstep(0.08, 0.8, vit);
  // light comes off papers that are in use, more of it off those still gaining
  float halo = u_glow * (0.16 * v_live + 0.84 * smoothstep(0.9, 2.4, vit)) * smoothstep(2.0, 4.0, r);
  float ext = halo > 0.02 ? 3.0 + r * 1.15 : 0.0;
  v_halo = halo;
  v_span = r + 1.0 + ext;
  vec2 p = c + a_corner * v_span;
  gl_Position = vec4(p / (u_res * 0.5) * vec2(1.0, -1.0), 0.0, 1.0);
  v_uv = a_corner;
  v_r = r;
  v_alpha = u_alpha * vis;
  if (u_mode == 0) {
    v_color = u_slots[slot];
  } else if (u_mode == 1) {
    // when in its life the citations came: half-life as a share of its age
    float life = max(u_now - (1900.0 + a_meta.w), 1.0);
    v_color = a_meta.y > 254.0 ? u_muted : ramp((a_meta.y / life - 0.2) / 0.55);   // 10th to 95th percentile of real papers
  } else if (u_mode == 2) {
    v_color = a_cites < 1.0 ? u_muted : ramp(a_meta.z / 255.0 / 0.6);
  } else {
    float age = max(u_now - (1900.0 + a_meta.w), 1.0);
    float pace = a_cites / age;
    v_color = pace < 1.0 ? u_muted : ramp((log(pace) - 1.0986) / 6.9078);   // 3 .. 3000 per year, on a log scale
  }
}`;

const POINT_FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in vec3 v_color;
in float v_r;
in float v_alpha;
in float v_span;
in float v_live;
in float v_halo;
uniform vec3 u_surface;
uniform float u_paint;
uniform bool u_dark;
uniform float u_add;     // 1: a dark surface, where light adds up; 0: ink on paper
out vec4 o;

// Keep each contour in place, but smooth it in device pixels. Otherwise
// browser zoom magnifies the soft edge along with the paper.
float contour(float lo, float hi, float d, float pixel) {
  float mid = .5 * (lo + hi);
  float aa = .5 * (hi - lo) * pixel;
  return smoothstep(mid - aa, mid + aa, d);
}

// A paper says three things: its colour, how much it has been cited (its
// size), and whether it is still in use (solid, with a halo while it gains) or
// no longer cited (hollow, only its rim left).
void main() {
  vec2 q = v_uv * v_span;
  float d = length(q);
  float pixel = min(1., fwidth(q.x));
  float body = 1.0 - contour(v_r - 0.6, v_r + 0.4, d, pixel);
  // how much structure a dot of this size can carry
  float fine = smoothstep(2.6, 5.2, v_r);
  // light beyond the edge
  float g = 0.0;
  if (v_halo > 0.0) {
    float reach = max(v_span - v_r - 1.0, 1.0);
    float e = max(d - v_r, 0.0) / reach;
    g = v_halo * exp(-3.4 * e) * (1.0 - smoothstep(0.7, 1.0, e)) * (1.0 - body);
  }
  float flat_ = mix(0.42, 1.0, v_live);                 // too small to be hollow: just fainter
  // a thin ring in the surface colour keeps overlapping dots apart
  float gap = clamp((v_r - 2.2) * 0.45, 0.0, 1.3);
  float ri = v_r - gap;
  float inner = 1.0 - contour(ri - 0.6, ri + 0.4, d, pixel);
  float rimW = clamp(v_r * 0.2, 1.0, 1.7);
  float rim = contour(ri - rimW - 0.5, ri - rimW + 0.5, d, pixel);
  float fill = mix(flat_, mix(mix(0.13, 1.0, v_live), mix(0.8, 1.0, v_live), rim), fine);
  vec3 c = mix(u_surface, v_color, inner * fill);
  if (u_paint > 0.) {
    // Each category has one paper colour per theme, independent of its year
    // and the water beneath it. A hollow paper still lets the current through.
    vec3 pigment = u_dark ? mix(v_color, vec3(.94, .99, .99), .56) : mix(v_color * .57, u_surface, .055);
    float depth = v_r - d;
    float edge = contour(-1., min(1.42, v_r * .37), depth, pixel);
    float hollow = contour(.45, clamp(v_r * .28, 1.9, 3.), depth, pixel);
    float opacity = edge * (.93 - .81 * hollow * fine * (1. - v_live));
    // A soft, translucent shadow separates overlapping papers without
    // cutting a hard outline around small dots or filling hollow ones.
    float shade = (1. - smoothstep(-.45, 1.6, depth)) * smoothstep(1.8, 4.6, v_r);
    pigment = mix(pigment, u_surface, .48 * shade);
    c = mix(c, pigment, u_paint);
    body = mix(body, opacity, u_paint);
  }
  if (body + g <= 0.003) discard;
  float a = body * v_alpha;
  float ga = g * v_alpha * 0.46;
  o = vec4(c * a + v_color * ga, a + ga * (1.0 - u_add));
}`;

const EDGE_VS = `#version 300 es
#define CUT_N ${CUT_N}
precision highp float;
layout(location=0) in vec2 a_ts;     // t along the curve, side (-1 | 1)
layout(location=1) in vec2 a_src;
layout(location=2) in vec2 a_dst;
layout(location=3) in vec4 a_info;   // cited paper's tile level, citing paper's citations, colour slot, rank among the paper's links
uniform vec2 u_origin;
uniform vec2 u_scale;
uniform vec2 u_res;
uniform float u_lod;
uniform vec2 u_cut;
uniform float u_perPaper;
uniform float u_reach;
uniform float u_boost;
uniform float u_alpha;
uniform float u_width;
uniform int u_mask;
uniform vec3 u_color;
uniform vec3 u_slots[8];
uniform float u_tint;    // 0: every link in u_color; 1: in the colour of the paper it belongs to
uniform float u_weigh;   // 1: links of much-cited papers are drawn wider and stronger
uniform float u_cutx[CUT_N];
uniform float u_masked;
out float v_alpha;
out float v_side;
out float v_half;
out vec3 v_color;
out float v_dist;        // how far along a link drawing itself this point is, and
out float v_front;       // how far the drawing has got (px): see u_along
uniform float u_wave;    // how far a selection or a hover sketch has drawn itself (1e9 = all of it)
uniform float u_along;   // 1: the links of a hovered or a chosen paper are drawn like pen strokes, each along its own length outward from the paper at u_origin, all at one speed (u_wave: px of line an even stroke has drawn so far); 0: everything at once
${WARP_GLSL}
// length of the curve between two of its parameters (px)
float arc(vec2 p0, vec2 c1, vec2 c2, vec2 p3, float a, float b) {
  float sum = 0.0;
  for (int i = 0; i < 8; i++) {
    float u = mix(a, b, (float(i) + 0.5) / 8.0);
    float s = 1.0 - u;
    sum += length(3.0 * s * s * (c1 - p0) + 6.0 * s * u * (c2 - c1) + 3.0 * u * u * (p3 - c2));
  }
  return sum * abs(b - a) / 8.0;
}
void main() {
  int slot = int(a_info.z + 0.5);
  float fade = clamp(u_lod - a_info.x + 1.0, 0.0, 1.0)
             * smoothstep(2.6, 4.2, 0.6 + (0.21 + 0.11 * pow(a_info.y + 1.0, 0.42)) * u_boost);   // only links from papers big enough to notice
  fade *= clamp(u_perPaper - a_info.w, 0.0, 1.0);
  fade *= 1.0 - smoothstep(u_cut.x - u_cut.y, u_cut.x, a_src.y);
  if (fade <= 0.0 || (((u_mask >> slot) & 1) == 0 && (u_wn.x == 0 || u_wt.w >= 1.0))) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec2 p0 = u_origin + a_src * u_scale;
  vec2 p3 = u_origin + a_dst * u_scale;
  bool fromSrc = distance(p0, u_origin) <= distance(p3, u_origin);   // which end is nearer the paper the links belong to
  float before = min(distance(p0, u_origin), distance(p3, u_origin));  // and how far from it that end is (a lineage runs on from paper to paper)
  vec2 w0 = u_own > 0.5 ? warpAt(p0) : vec2(0.0, 1.0);
  vec2 w3 = u_own > 0.5 ? warpAt(p3) : vec2(0.0, 1.0);
  p0.x += w0.x;
  p3.x += w3.x;
  // a link to or from a paper of a field that has closed up goes with it
  fade *= smoothstep(0.0, 0.25, min(w0.y, w3.y));
  if (u_masked > 0.5) {
    // a link is drawn only if the paper it belongs to is
    float cf = clamp((p0.y / u_res.y + 0.5) * float(CUT_N - 1), 0.0, float(CUT_N - 1));
    int ci = int(min(floor(cf), float(CUT_N - 2)));
    float cut = mix(u_cutx[ci], u_cutx[ci + 1], cf - float(ci));
    fade *= smoothstep(cut - 10.0, cut + 2.0, p0.x);
  }
  // a link whose far end is way off screen is just a stroke across the view:
  // let those go, and keep the ones that connect things you can see
  fade *= 1.0 - smoothstep(u_reach * 0.45, u_reach * 1.25, length(p3 - p0));
  if (fade <= 0.002) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  p0.y *= u_turn;
  p3.y *= u_turn;
  // leave and arrive vertically: citations run along the time axis
  float dy = (p3.y - p0.y) * 0.5;
  vec2 c1 = p0 + vec2(0.0, dy);
  vec2 c2 = p3 - vec2(0.0, dy);
  // Only the part of the curve inside the viewport is tessellated: a link
  // that runs far off screen would otherwise spend its 20 segments out there
  // and show up as a few straight strokes. y(t) = p0.y + D * (1.5t - 1.5t^2 + t^3)
  // is monotonic, so the visible stretch is a t-interval found by Newton's method.
  float D = p3.y - p0.y;
  float f = a_ts.x;
  if (abs(D) > 1.0) {
    float lim = u_res.y * 0.5 + 60.0;
    float fa = clamp((-lim - p0.y) / D, 0.0, 1.0);
    float fb = clamp((lim - p0.y) / D, 0.0, 1.0);
    f = mix(min(fa, fb), max(fa, fb), a_ts.x);
  }
  float t = f;
  for (int i = 0; i < 5; i++) t -= (1.5 * t - 1.5 * t * t + t * t * t - f) / (1.5 - 3.0 * t + 3.0 * t * t);
  t = clamp(t, 0.0, 1.0);
  float s = 1.0 - t;
  vec2 p = s * s * s * p0 + 3.0 * s * s * t * c1 + 3.0 * s * t * t * c2 + t * t * t * p3;
  vec2 tan = 3.0 * s * s * (c1 - p0) + 6.0 * s * t * (c2 - c1) + 3.0 * t * t * (p3 - c2);
  float len = length(tan);
  vec2 nrm = len > 1e-6 ? vec2(-tan.y, tan.x) / len : vec2(1.0, 0.0);
  // 30 citations -> a hairline, 100,000 -> a clear stroke
  float wt = clamp((log(a_info.y + 1.0) * 0.4343 - 1.5) / 3.5, 0.0, 1.0);
  // a link swells toward the paper being cited and thins toward the one citing it
  float swell = mix(0.62, 1.25, t);
  float half_w = u_width * 0.5 * mix(1.0, mix(0.7, 2.3, wt), u_weigh) * swell;
  v_dist = abs(p.y - u_origin.y);
  v_front = u_wave;
  if (u_along > 0.5) {
    // A pen stroke: a fifth faster than its average speed at the start, even
    // through the middle, easing to two fifths of it at the end; a link twice
    // as long takes twice as long. Then the bright tip runs off the end.
    float L = max(before + arc(p0, c1, c2, p3, 0.0, 1.0), 1.0);
    v_dist = before + (fromSrc ? arc(p0, c1, c2, p3, 0.0, t) : arc(p0, c1, c2, p3, t, 1.0));
    float u = min(u_wave / L, 1.0);
    v_front = u_wave < L ? L * (1.2 * u - 0.2 * u * u * u * u) : L + 0.4 * (u_wave - L);
  }
  p += nrm * a_ts.y * (half_w + 0.75);
  gl_Position = vec4(p / (u_res * 0.5) * vec2(1.0, -1.0), 0.0, 1.0);
  v_alpha = u_alpha * fade * mix(1.0, mix(0.75, 1.6, wt), u_weigh) * mix(0.7, 1.15, t);
  v_side = a_ts.y * (half_w + 0.75);
  v_half = half_w;
  v_color = mix(u_color, u_slots[slot], u_tint);
}`;

const EDGE_FS = `#version 300 es
precision highp float;
in float v_alpha;
in float v_side;
in float v_half;
in vec3 v_color;
in float v_dist;
in float v_front;
uniform vec4 u_disc;     // highlighted centre, radius and feather in drawing-buffer pixels
uniform float u_add;     // how far links add light instead of covering what is under them
out vec4 o;
void main() {
  float aa = .5 * min(1., fwidth(v_side));
  float a = min(1.0, v_alpha) * (1.0 - smoothstep(v_half - aa, v_half + aa, abs(v_side)));
  // the growing end of a link that is drawing itself is a little brighter
  float lead = smoothstep(v_front - 110.0, v_front - 10.0, v_dist);
  a *= (1.0 - smoothstep(v_front - 10.0, v_front, v_dist)) * (1.0 + 2.4 * lead * lead);
  a = min(a, 1.0);
  // Even a hollow or translucent paper should hide its own strokes.
  if (u_disc.z > 0.0) {
    float d = distance(gl_FragCoord.xy, u_disc.xy);
    a *= smoothstep(u_disc.z - u_disc.w, u_disc.z + u_disc.w, d);
  }
  o = vec4(v_color * a, a * (1.0 - u_add));
}`;

interface TileGpu {
  pointVao: WebGLVertexArrayObject;
  pointBuf: WebGLBuffer;
  edgeVao: WebGLVertexArrayObject | null;
  edgeBuf: WebGLBuffer | null;
  givenBuf?: WebGLBuffer;
}

export interface DrawTile {
  /**
   * For a set of papers handing over to another (an arrangement change): the
   * alpha to size the dots by instead of `alpha` (a tile that is fading in
   * normally draws its dots smaller), and a factor on their halos, so that
   * neither size nor light pulses while the two sets cross.
   */
  sizeBy?: number;
  glow?: number;
  /** whether this tile's stored positions are field positions (default: what the frame says) */
  own?: boolean;
  tile: Tile;
  alpha: number; // level-of-detail fade x load fade
  ox: number; // screen px of tile origin relative to viewport centre
  oy: number;
  sx: number; // tile size in px (signed for y)
  sy: number;
  cut: number; // opening reveal: papers above this tile-local y are not shown yet (1e9 = no limit)
  cutSoft: number;
  /** draw the papers part of the way from one lens to another: shader lens ids (0 = as stored) and progress */
  morph?: { a: number; b: number; t: number };
  /** masked lens: world x per screen row, left of which the row is not drawn */
  rows?: Float32Array | null;
}

export interface Highlight {
  /** world position everything below is relative to */
  ox: number;
  oy: number;
  cites: number;
  /** [x, y, cites, slot, half-life, recent share, year - 1900] per paper, relative to (ox, oy) */
  points: Float32Array;
  /** [srcX, srcY, dstX, dstY, 0, citations, colour slot, 0] per link, relative to (ox, oy) */
  edges: Float32Array;
  /** draw each link in its paper's colour, weighted by its citations */
  rich?: boolean;
}

export interface FrameParams {
  paint: number;
  bounce: [number, number, number] | null;
  w: number;
  h: number;
  dpr: number;
  boost: number;
  paperBoost: number;
  lod: number;
  mask: number;
  mode: ColorMode;
  edges: boolean;
  edgeAlpha: number;
  edgeTint: number; // how far ambient links take their paper's colour (0..1)
  linksPerPaper: number; // how many of each paper's links to draw (fractional values fade the next one in)
  dim: number; // 1 normally; < 1 while a selection is highlighted
  now: number;
  /** px per world unit, and viewport-centre-relative px of world (0,0) */
  kx: number;
  ky: number; // signed
  wox: number;
  woy: number;
  /** log10 range of the citations lens and of the recent-citations lens */
  lensMax: [number, number];
  /** the selection and hover preview are hidden while the papers are rearranging */
  highlights: boolean;
  highlightAlpha: number;
  /** how much line an even pen stroke has drawn so far for the selection (slot 0) and for the hover preview (slot 1), in px; 1e9 = all of it */
  waves: [number, number];
  /** 1, except while time is being flipped: see u_turn */
  turn: number;
  /**
   * The warp that closes up switched-off fields (setWarp), if one is in force:
   * how far along its slide, its time axis (t0, first year, base), and whether
   * what is drawn is stored in field positions (a tile can say otherwise: DrawTile.own).
   */
  warp: { transform: Warp; own: boolean } | null;
}

const MODE_ID: Record<ColorMode, number> = { area: 0, halflife: 1, recent: 2, pace: 3 };

export class Renderer {
  gl: WebGL2RenderingContext;
  private pointProg: WebGLProgram;
  private edgeProg: WebGLProgram;
  private pu: Record<string, WebGLUniformLocation | null> = {};
  private eu: Record<string, WebGLUniformLocation | null> = {};
  private quad: WebGLBuffer;
  private strip: WebGLBuffer;
  private stripLo: WebGLBuffer;
  private theme!: Theme;
  /** slot 0: the selected paper and its links; slot 1: the hover preview */
  private his: ({ pointVao: WebGLVertexArrayObject; pointBuf: WebGLBuffer; edgeVao: WebGLVertexArrayObject; edgeBuf: WebGLBuffer; np: number; ne: number; ox: number; oy: number; cites: number; rich: boolean } | null)[] = [null, null];
  stats = { points: 0, edges: 0, tiles: 0 };
  private warpTex: WebGLTexture | null = null;
  private warpSize: [number, number] = [0, 0];

  constructor(public canvas: HTMLCanvasElement, theme: Theme) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: "high-performance" });
    if (!gl) throw new Error("WebGL2 is not available in this browser.");
    this.gl = gl;
    this.pointProg = program(gl, POINT_VS, POINT_FS);
    this.edgeProg = program(gl, EDGE_VS, EDGE_FS);
    this.pu.u_bounce = gl.getUniformLocation(this.pointProg, "u_bounce");
    this.pu.u_dark = gl.getUniformLocation(this.pointProg, "u_dark");
    for (const n of ["u_origin", "u_scale", "u_res", "u_boost", "u_paperBoost", "u_paint", "u_alpha", "u_grow", "u_cut", "u_visFloor", "u_mask", "u_mode", "u_slots", "u_ramp", "u_muted", "u_now", "u_surface", "u_lens", "u_mix", "u_lp", "u_cutx", "u_masked", "u_glow", "u_wave", "u_add", "u_along", ...WARP_U])
      this.pu[n] = gl.getUniformLocation(this.pointProg, n);
    for (const n of ["u_origin", "u_scale", "u_res", "u_lod", "u_cut", "u_perPaper", "u_reach", "u_boost", "u_alpha", "u_width", "u_along", "u_disc", "u_mask", "u_color", "u_slots", "u_tint", "u_weigh", "u_cutx", "u_masked", "u_add", "u_wave", ...WARP_U])
      this.eu[n] = gl.getUniformLocation(this.edgeProg, n);

    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const strip = (segments: number) => {
      const ts = new Float32Array((segments + 1) * 4);
      for (let i = 0; i <= segments; i++) ts.set([i / segments, -1, i / segments, 1], i * 4);
      const b = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, ts, gl.STATIC_DRAW);
      return b;
    };
    this.strip = strip(CURVE_SEGMENTS);
    this.stripLo = strip(AMBIENT_SEGMENTS);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    this.setTheme(theme);
  }

  setTheme(theme: Theme) {
    this.theme = theme;
  }

  private pointVao(buf: WebGLBuffer) {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    const stride = POINT_STRIDE; // f32 x, f32 y, f32 citations, 4 x u8, f32 jitter
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, false, stride, 12);
    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, stride, 16);
    for (const i of [1, 2, 3, 4]) gl.vertexAttribDivisor(i, 1);
    gl.bindVertexArray(null);
    return vao;
  }

  private edgeVao(buf: WebGLBuffer, stride: number, fine: boolean) {
    const gl = this.gl;
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, fine ? this.strip : this.stripLo);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 8);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, stride, 16);
    for (const i of [1, 2, 3]) gl.vertexAttribDivisor(i, 1);
    gl.bindVertexArray(null);
    return vao;
  }

  /** Attach the field positions a tile has been given to its papers (attribute 5). */
  private sendGiven(t: Tile, g: TileGpu) {
    const gl = this.gl;
    const buf = gl.createBuffer()!;
    gl.bindVertexArray(g.pointVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, t.given!, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 1, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(5, 1);
    g.givenBuf = buf;
    t.givenSent = true;
  }

  private upload(t: Tile): TileGpu {
    const gl = this.gl;
    const pointBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, pointBuf);
    gl.bufferData(gl.ARRAY_BUFFER, t.pointData!, gl.STATIC_DRAW);
    const g: TileGpu = { pointBuf, pointVao: this.pointVao(pointBuf), edgeBuf: null, edgeVao: null };
    if (t.ne) {
      g.edgeBuf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, g.edgeBuf);
      gl.bufferData(gl.ARRAY_BUFFER, t.edgeData!, gl.STATIC_DRAW);
      g.edgeVao = this.edgeVao(g.edgeBuf, EDGE_STRIDE, false);
    }
    t.pointData = null;
    t.edgeData = null;
    t.gpu = g;
    return g;
  }

  release(t: Tile) {
    const g = t.gpu as TileGpu | null;
    if (!g) return;
    const gl = this.gl;
    gl.deleteVertexArray(g.pointVao);
    gl.deleteBuffer(g.pointBuf);
    if (g.edgeVao) gl.deleteVertexArray(g.edgeVao);
    if (g.edgeBuf) gl.deleteBuffer(g.edgeBuf);
    if (g.givenBuf) gl.deleteBuffer(g.givenBuf);
    t.givenSent = false;
    t.gpu = null;
  }

  setHighlight(h: Highlight | null, slot = 0) {
    const gl = this.gl;
    const old = this.his[slot];
    if (old) {
      gl.deleteVertexArray(old.pointVao);
      gl.deleteVertexArray(old.edgeVao);
      gl.deleteBuffer(old.pointBuf);
      gl.deleteBuffer(old.edgeBuf);
      this.his[slot] = null;
    }
    if (!h) return;
    const np = h.points.length / 7;
    const S = POINT_STRIDE; // the jitter slot stays 0: highlights are never rearranged in the shader
    const pb = new ArrayBuffer(np * S);
    const dv = new DataView(pb);
    for (let i = 0; i < np; i++) {
      dv.setFloat32(i * S, h.points[i * 7], true);
      dv.setFloat32(i * S + 4, h.points[i * 7 + 1], true);
      dv.setFloat32(i * S + 8, h.points[i * 7 + 2], true);
      dv.setUint8(i * S + 12, h.points[i * 7 + 3]);
      dv.setUint8(i * S + 13, h.points[i * 7 + 4]);
      dv.setUint8(i * S + 14, h.points[i * 7 + 5]);
      dv.setUint8(i * S + 15, h.points[i * 7 + 6]);
    }
    const pointBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, pointBuf);
    gl.bufferData(gl.ARRAY_BUFFER, pb, gl.STATIC_DRAW);
    const edgeBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, edgeBuf);
    gl.bufferData(gl.ARRAY_BUFFER, h.edges, gl.STATIC_DRAW);
    this.his[slot] = { pointBuf, edgeBuf, pointVao: this.pointVao(pointBuf), edgeVao: this.edgeVao(edgeBuf, EDGE_STRIDE, true), np, ne: h.edges.length / 8, ox: h.ox, oy: h.oy, cites: h.cites, rich: !!h.rich };
  }

  /** masked-lens row boundaries, from world x to px from the viewport centre */
  private cutPx = new Float32Array(CUT_N);
  private rowsPx(rows: Float32Array, f: FrameParams) {
    for (let i = 0; i < CUT_N; i++) this.cutPx[i] = f.wox + rows[i] * f.kx;
    return this.cutPx;
  }

  /**
   * The warp's table (warp.ts data(): rows x edges, RGBA float), to be read
   * by both vertex shaders. Call again whenever the table changes.
   */
  setWarp(data: Float32Array, edges: number, rows: number) {
    const gl = this.gl;
    if (!this.warpTex) {
      this.warpTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.warpTex);
      for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
      for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
    } else gl.bindTexture(gl.TEXTURE_2D, this.warpTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, edges, rows, 0, gl.RGBA, gl.FLOAT, data);
    this.warpSize = [edges, rows];
  }

  /** Point the warp uniforms of a program at this frame's warp (or switch it off). */
  private warpFrame(u: Record<string, WebGLUniformLocation | null>, f: FrameParams) {
    const gl = this.gl;
    const on = f.warp !== null && this.warpTex !== null;
    gl.uniform1i(u.u_warp, 0);
    gl.uniform1f(u.u_turn, f.turn);
    gl.uniform1f(u.u_own, on && f.warp!.own ? 1 : 0);
    gl.uniform2i(u.u_wn, on ? this.warpSize[0] : 0, this.warpSize[1]);
    gl.uniform4f(u.u_wv, f.wox, f.kx, f.woy, f.ky);
    if (on) {
      const { time, mix } = f.warp!.transform;
      gl.uniform4f(u.u_wt, time[0], time[1], time[2], mix);
    }
  }

  resize(w: number, h: number, dpr: number) {
    const c = this.canvas;
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (c.width !== pw || c.height !== ph) {
      c.width = pw;
      c.height = ph;
    }
  }

  /** What every tile's papers share in a frame. */
  private pointFrame(f: FrameParams) {
    const gl = this.gl;
    const u = this.pu;
    const th = this.theme;
    gl.uniform2f(u.u_res, f.w, f.h);
    gl.uniform1f(u.u_boost, f.boost);
    gl.uniform1f(u.u_paperBoost, f.paperBoost);
    gl.uniform3fv(u.u_bounce, f.bounce ?? [0, 0, 0]);
    gl.uniform1i(u.u_mask, f.mask);
    gl.uniform1i(u.u_mode, MODE_ID[f.mode]);
    gl.uniform1f(u.u_paint, f.paint);
    gl.uniform1i(u.u_dark, th.name === "dark" ? 1 : 0);
    gl.uniform3fv(u.u_slots, th.slots.flatMap(rgb));
    gl.uniform3fv(u.u_ramp, (f.mode === "area" ? th.ramps.recent : th.ramps[f.mode]).flatMap(rgb));
    gl.uniform3fv(u.u_muted, rgb(th.muted));
    gl.uniform3fv(u.u_surface, rgb(th.surface));
    gl.uniform1f(u.u_now, f.now);
    gl.uniform1f(u.u_visFloor, 0);
    gl.uniform1f(u.u_add, th.glow);
    gl.uniform1f(u.u_glow, th.halo * f.dim);
    gl.uniform1f(u.u_wave, 1e9);
    gl.uniform1f(u.u_along, 0);
    gl.uniform4f(u.u_lp, f.lensMax[0], f.lensMax[1], f.kx, f.wox);
  }

  /** Draw the papers of every tile; returns how many. */
  private pointTiles(items: DrawTile[], f: FrameParams, alpha: number) {
    const gl = this.gl;
    const u = this.pu;
    let n = 0;
    let rows: Float32Array | null | undefined;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const t = it.tile;
      if (!t.n) continue;
      const g = (t.gpu as TileGpu) ?? this.upload(t);
      if (it.rows !== rows) {
        rows = it.rows;
        gl.uniform1f(u.u_masked, rows ? 1 : 0);
        if (rows) gl.uniform1fv(u.u_cutx, this.rowsPx(rows, f));
      }
      if (t.given && !t.givenSent) this.sendGiven(t, g);
      gl.uniform1f(u.u_own, f.warp && (it.own ?? f.warp.own) ? 1 : 0);
      gl.uniform2i(u.u_lens, it.morph?.a ?? 0, it.morph?.b ?? 0);
      gl.uniform1f(u.u_mix, it.morph?.t ?? 0);
      gl.uniform2f(u.u_origin, it.ox, it.oy);
      gl.uniform2f(u.u_scale, it.sx, it.sy);
      gl.uniform2f(u.u_cut, it.cut, it.cutSoft);
      gl.uniform1f(u.u_alpha, it.alpha * alpha);
      gl.uniform1f(u.u_grow, 0.6 + 0.4 * (it.sizeBy ?? it.alpha));
      gl.uniform1f(u.u_glow, this.theme.halo * f.dim * (it.glow ?? 1));
      gl.bindVertexArray(g.pointVao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, t.n);
      n += t.n;
    }
    return n;
  }

  draw(items: DrawTile[], f: FrameParams) {
    const gl = this.gl;
    const th = this.theme;
    // Let the pale wash show through both ambient and highlighted paths.
    const lightWater = th.name === "light" && f.paint > 0;
    const linkOpacity = lightWater ? 1 - .24 * f.paint : 1;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.stats.points = this.stats.edges = 0;
    this.stats.tiles = items.length;
    const verts = (CURVE_SEGMENTS + 1) * 2;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.warpTex);
    gl.useProgram(this.edgeProg);
    this.warpFrame(this.eu, f);
    gl.useProgram(this.pointProg);
    this.warpFrame(this.pu, f);

    // ---- ambient citation links, under the papers ----
    if (f.edges && f.edgeAlpha > 0.001) {
      gl.useProgram(this.edgeProg);
      gl.uniform2f(this.eu.u_res, f.w, f.h);
      gl.uniform1f(this.eu.u_lod, f.lod);
      gl.uniform1f(this.eu.u_reach, Math.max(f.w, f.h));
      gl.uniform1f(this.eu.u_perPaper, f.linksPerPaper);
      gl.uniform1f(this.eu.u_boost, f.boost);
      gl.uniform1f(this.eu.u_width, 1.0);
      gl.uniform1i(this.eu.u_mask, f.mask);
      gl.uniform3fv(this.eu.u_color, rgb(th.ink));
      gl.uniform3fv(this.eu.u_slots, th.slots.flatMap(rgb));
      gl.uniform1f(this.eu.u_tint, f.edgeTint);
      gl.uniform1f(this.eu.u_weigh, 1);
      gl.uniform1f(this.eu.u_add, th.link.add);
      gl.uniform1f(this.eu.u_wave, 1e9);
      gl.uniform1f(this.eu.u_along, 0);
      gl.uniform4f(this.eu.u_disc, 0, 0, 0, 0);
      let rows: Float32Array | null | undefined;
      for (const it of items) {
        const t = it.tile;
        if (!t.ne || it.morph) continue; // links wait while the papers are on the move
        const g = (t.gpu as TileGpu) ?? this.upload(t);
        if (!g.edgeVao) continue;
        if (it.rows !== rows) {
          rows = it.rows;
          gl.uniform1f(this.eu.u_masked, rows ? 1 : 0);
          if (rows) gl.uniform1fv(this.eu.u_cutx, this.rowsPx(rows, f));
        }
        gl.uniform2f(this.eu.u_origin, it.ox, it.oy);
        gl.uniform2f(this.eu.u_scale, it.sx, it.sy);
        gl.uniform2f(this.eu.u_cut, it.cut, it.cutSoft);
        gl.uniform1f(this.eu.u_alpha, f.edgeAlpha * it.alpha * f.dim * linkOpacity);
        gl.bindVertexArray(g.edgeVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (AMBIENT_SEGMENTS + 1) * 2, t.ne);
        this.stats.edges += t.ne;
      }
    }

    // ---- papers: finest level first so the most cited end up on top ----
    gl.useProgram(this.pointProg);
    this.pointFrame(f);
    this.stats.points += this.pointTiles(items, f, f.dim * (0.94 + 0.06 * f.paint));

    // ---- highlighted links: the hover preview, then the selection, over everything ----
    gl.useProgram(this.edgeProg);
    gl.uniform1f(this.eu.u_masked, 0);
    gl.useProgram(this.pointProg);
    gl.uniform1f(this.pu.u_masked, 0);
    gl.uniform2i(this.pu.u_lens, 0, 0);
    for (const slot of [1, 0]) {
      const hi = this.his[slot];
      if (!hi || !f.highlights) continue;
      const ox = f.wox + hi.ox * f.kx;
      const oy = f.woy + hi.oy * f.ky;
      const boost = f.paperBoost * (slot === 1 ? 1 : 1.15);
      if (hi.ne) {
        gl.useProgram(this.edgeProg);
        gl.uniform2f(this.eu.u_res, f.w, f.h);
        gl.uniform2f(this.eu.u_origin, ox, oy);
        gl.uniform2f(this.eu.u_scale, f.kx, f.ky);
        gl.uniform1f(this.eu.u_lod, 99);
        gl.uniform2f(this.eu.u_cut, 1e6, 1);
        gl.uniform1f(this.eu.u_reach, 1e12);
        gl.uniform1f(this.eu.u_perPaper, 99);
        gl.uniform1f(this.eu.u_boost, 99);
        gl.uniform1i(this.eu.u_mask, slot === 1 ? f.mask : 255); // a hover sketch leaves out the areas that are switched off
        // A softer light on water keeps overlapping paths from blowing
        // out to white around the hovered paper.
        const tide = th.style === "tide" && f.paint > 0;
        const wake = tide && slot === 1;
        gl.uniform1f(this.eu.u_width, wake ? 1.6 : slot === 1 ? 2 : 1.1);
        const a = Math.min(0.5, Math.max(0.035, 2.3 / Math.sqrt(hi.ne + 8)));
        const alpha = slot === 1 ? Math.min(a * 1.7, 0.62) : a;
        gl.uniform1f(this.eu.u_alpha, alpha * f.highlightAlpha * (wake ? .83 : 1) * linkOpacity);
        gl.uniform3fv(this.eu.u_color, rgb(lightWater ? th.ink2 : th.ink));
        gl.uniform3fv(this.eu.u_slots, th.slots.flatMap(rgb));
        gl.uniform1f(this.eu.u_tint, hi.rich && f.mode === "area" ? 0.7 : 0);
        gl.uniform1f(this.eu.u_weigh, hi.rich ? 1 : 0);
        gl.uniform1f(this.eu.u_add, th.link.addHi * (tide ? .44 : 1));
        gl.uniform1f(this.eu.u_wave, f.waves[slot]);
        gl.uniform1f(this.eu.u_along, 1);
        // Clip at the bouncing paper's rim. gl_FragCoord starts at the bottom left.
        const bounce = slot === 1 ? f.bounce?.[2] ?? 0 : 0;
        const cx = f.warp?.own ? f.wox + f.warp.transform.x(hi.ox, hi.oy) * f.kx : ox;
        const cy = oy * f.turn - BOUNCE_LIFT * bounce;
        gl.uniform4f(this.eu.u_disc, (.5 + cx / f.w) * gl.drawingBufferWidth, (.5 - cy / f.h) * gl.drawingBufferHeight,
          (radius(hi.cites, boost) + bounce) * f.dpr, .5);
        gl.bindVertexArray(hi.edgeVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, verts, hi.ne);
      }
      if (hi.np) {
        gl.useProgram(this.pointProg);
        gl.uniform2f(this.pu.u_origin, ox, oy);
        gl.uniform2f(this.pu.u_scale, f.kx, f.ky);
        gl.uniform1f(this.pu.u_alpha, 1);
        gl.uniform2f(this.pu.u_cut, 1e6, 1);
        gl.uniform1f(this.pu.u_visFloor, 1); // linked papers always show, however few citations
        gl.uniform1f(this.pu.u_grow, 1);
        gl.uniform1f(this.pu.u_glow, th.halo);
        gl.uniform1f(this.pu.u_wave, f.waves[slot]);
        gl.uniform1f(this.pu.u_along, 1);
        gl.uniform1f(this.pu.u_paperBoost, boost);
        gl.uniform1i(this.pu.u_mask, slot === 1 ? f.mask : 255);
        gl.bindVertexArray(hi.pointVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, hi.np);
      }
    }
    gl.bindVertexArray(null);
  }
}
