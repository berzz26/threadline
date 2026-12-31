// v_edges holds the bounds of the colour group.
// All the pigment moves with the paper coordinates, including on a time flip.
in vec2 v_world;
in vec2 v_edges;
in vec4 v_banks0, v_banks1;  // Tide: seven shared boundaries and distance downstream
flat in int v_slot;
flat in float v_density;
uniform sampler2D u_noise;
uniform vec3 u_slots[8];
uniform vec3 u_ground;
uniform bool u_dark;
uniform float u_time, u_cut, u_alpha, u_detail;
uniform vec2 u_scale;
uniform vec4 u_ripple[MAX_RIPPLES];  // centre in world coordinates, paper radius in px, age
uniform vec2 u_direction[MAX_RIPPLES];  // downstream unit tangent at each paper
out vec4 o;

vec2 noise(vec2 p) {
  vec2 f = fract(p);
  vec2 t = f * f * (3. - 2. * f);
  return texture(u_noise, (floor(p) + t + .5) / 256.).rg * 2. - 1.;
}

// Integrate a narrow smooth filter over the eight actual colour intervals.
// Both sides of a bank see exactly the same colours, and a collapsed interval
// contributes zero even if several intervening groups have been filtered out.
vec3 tideInk(float x, float y) {
  float width = min(.014, 26. / u_scale.x);
  float eddy = noise(vec2(x * 42., (y + .014 * u_time) * 13.)).g;
  x = clamp(x + .09 * width * eddy, 0., 1.);
  vec4 lo = smoothstep(-width, width, x - v_banks0);
  vec3 hi = smoothstep(-width, width, x - v_banks1.xyz);
  float left = smoothstep(-width, width, x);
  float right = smoothstep(-width, width, x - 1.);
  vec3 ink = u_slots[0] * (left - lo.x) + u_slots[1] * (lo.x - lo.y)
           + u_slots[2] * (lo.y - lo.z) + u_slots[3] * (lo.z - lo.w)
           + u_slots[4] * (lo.w - hi.x) + u_slots[5] * (hi.x - hi.y)
           + u_slots[6] * (hi.y - hi.z) + u_slots[7] * (hi.z - right);
  return ink / max(.001, left - right);
}

// A passing current draws out one side of the disturbance. Let the crest
// fall away upstream and break up as the two sides travel at different speeds.
vec3 ripples() {
  vec2 offset = vec2(0.);
  float light = 0.;
  float energy = 1.;
  for (int i = 0; i < MAX_RIPPLES; i++) {
    vec4 drop = u_ripple[i];
    float age = drop.w;
    if (age >= 1.) break;
    // Newest first. Let a fresh impulse gently quiet the preceding waves
    // when the pointer passes over a cluster of papers.
    float rise = smoothstep(.018, .12, age);
    float fade = energy * rise * (1. - age) * (1. - age);
    energy *= 1. - .52 * rise;
    vec2 delta = (v_world - drop.xy) * u_scale;
    float dist = length(delta);
    float reach = (66. + .24 * drop.z) * age * (1.4 - .4 * age);
    if (dist > drop.z + 1.4 * reach + 18.) continue;
    vec2 normal = delta / max(1., dist);
    vec2 dir = u_direction[i];
    float along = dot(normal, dir);
    float across = dot(normal, vec2(-dir.y, dir.x));
    vec2 eddy = noise(drop.xy * 53. + normal * 1.65 + age * dir);
    float radius = drop.z + reach * (.74 + .28 * along + .14 * across * along + .13 * eddy.x);
    float wake = smoothstep(-.54, .56, along + .38 * eddy.y);
    float d = (dist - radius) / (3.3 + 3.2 * age);
    // A broad, low glint and its shallow trough, with no repeating rings.
    float slope = exp(-d * d) - .51 * exp(-.73 * (d + 1.65) * (d + 1.65));
    float wave = fade * wake * slope * (.73 + .34 * eddy.y);
    light += wave * (.78 - .36 * across);
    offset += mix(normal, dir, .22) * (2.1 * wave);
  }
  return vec3(offset, clamp(light, -.42, .72));
}

// Depth depends only on the time axis. The much finer reflections travel
// along the curved channel, with a slower current at either bank.
vec3 tide(float u, float grain) {
  vec3 wave = ripples();
  vec2 shift = wave.xy / u_scale;
  vec3 ink = tideInk(v_world.x + shift.x, v_world.y);
  float y = clamp(v_world.y + shift.y, 0., 1.);
  // Both washes lighten gently towards recent work. Keep the full span
  // dark enough for pale dots or light enough for deep ink.
  vec3 dye = mix(ink, vec3(.025, .36, .58), .14);
  vec3 deep = u_dark ? vec3(.036) + .17 * dye : mix(u_ground, dye, .58);
  vec3 surface = u_dark ? vec3(.070, .089, .111) + .405 * dye : mix(u_ground, dye, .32);
  vec3 c = mix(deep, surface, y);

  // Use distance along the centreline rather than a scrolling screen-space
  // pattern. Two speeds let adjacent filaments overtake and regroup without
  // progressively stretching the texture as the clock runs.
  float bank = min(u, 1. - u);
  float core = smoothstep(.015, .38, bank);
  float span = max(1.e-5, v_edges.y - v_edges.x);
  float x = float(v_slot) + .5 + (u - .5 + shift.x / span) * v_density;
  float s = v_banks1.w - shift.y;
  float slow = s - u_time * .014;
  float fast = s - u_time * .028;
  vec2 sway = noise(vec2(x * 4.8, slow * 9.));
  vec2 curl = noise(vec2(x * 9. + sway.x * .46, fast * 15.));
  float crossFlow = x + .036 * sway.x + .017 * curl.y;
  vec2 outer = noise(vec2(crossFlow * 18., slow * 10. + .32 * curl.x));
  vec2 inner = noise(vec2(crossFlow * 27., fast * 15. + .50 * sway.y));
  vec2 fine = noise(vec2(crossFlow * 63. + .37 * inner.y, fast * 26. + .39 * outer.y));
  float aa = fwidth(crossFlow);
  float coarse = 1. - smoothstep(.38, 1.2, aa * 19.);
  float detail = 1. - smoothstep(.36, 1.1, aa * 64.);
  float flow = mix(outer.r, inner.r, .72 * core) * .039 + .015 * fine.r * detail;
  float gleam = smoothstep(.33, .94, .67 * inner.g + .43 * outer.g);
  gleam += .53 * detail * smoothstep(.37, .96, fine.g + .20 * curl.r);
  float strength = smoothstep(0., .09, bank * v_density) * coarse;
  c += strength * (flow * (.54 + .46 * y) + vec3(.090, .119, .121) * gleam * (1. - .48 * y));
  c += .014 * grain * (.5 + .5 * y);
  c = mix(c, ink, u_detail * .48);
  return c + vec3(.065, .081, .085) * wave.z;
}

void main() {
  if (v_world.y > u_cut) discard;
  float u = (v_world.x - v_edges.x) / max(.0000001, v_edges.y - v_edges.x);
  float grain = texelFetch(u_noise, ivec2(gl_FragCoord.xy) & 255, 0).r * 2. - 1.;
  o = vec4(mix(u_ground, clamp(tide(u, grain), 0., 1.), u_alpha), 1.);
}
