import { STREAM_GROUPS, STREAM_PALETTES, hexChannels } from "@/lib/stream-palettes";

/**
 * Cube swarm: four schools of lit cubes migrating right together, braided over
 * and under one another in depth. Plain WebGL2, no scene library; the design
 * and its numbers came from the three.js demo kept in private-repo/1p/plans/animations/.
 *
 * The four schools follow the four strands of a slowly twisting rope. With n
 * strands showing, strand i sits i / n of a turn round a shared axis, so a
 * school joining splits away from the one before it and the others re-space
 * round the rope as it arrives (n is fractional while a stream fades, so this
 * is continuous). One school alone swings half as far, rides 9 px higher, is
 * half as wide again and carries 85% more cubes, so it reads as one broad
 * migration clear above the composer; two make a double helix, four the full
 * braid. The twist drifts right at about 45 px/s, slower than the cubes (about
 * 115 px/s), so the crossings travel along the band while the schools stream
 * through them.
 *
 * Every cube follows its strand like a mass on a damped spring (damping ratio
 * 0.7, natural frequency 1.6 to 4 rad/s per cube). The strand is a sinusoid
 * seen from the cube, and a damped follower's steady response to a sinusoid is
 * the same sinusoid delayed and scaled, so each cube's lag and gain are exact
 * in closed form: light cubes hug the strand, heavy ones trail it. The heading
 * is the derivative of that path and each cube faces along it, banking into
 * the turns. Each school also swells, surges and jostles so it never looks
 * machined.
 *
 * Cost: each school is one static merged mesh and the vertex shader computes
 * all the motion, so a frame changes only uniforms. Each cube stores three
 * faces and mirrors each to whichever side faces the camera. About 2,350
 * cubes at 1,280 px wide, never more than 4,000; at most five draw calls.
 */

/** The four schools' colour groups, in stream order (lib/stream-palettes.ts, shared with the voice-note meter). */
const PALETTES = {
  light: STREAM_GROUPS.map((g) => STREAM_PALETTES.light[g]),
  dark: STREAM_GROUPS.map((g) => STREAM_PALETTES.dark[g]),
};
/** How far the far side of the rope sinks towards the page colour. */
const FOG = { light: 0.3, dark: 0.38 };

/**
 * The rope in design-frame pixels: a 200 px frame with the rope's axis at y 78
 * (the view is shifted so that line lands where the caller puts the axis).
 * One world unit is one pixel at the rope's depth.
 */
const FRAME_H = 200;
/**
 * How far the swarm can reach above its axis: the strands' swing, a swollen
 * school, a lone school riding 9 px higher, the biggest cube and its glow.
 * The canvas must give it this much room, or its top edge cuts the cubes.
 */
export const SWARM_REACH_PX = 90;
/**
 * How far the cubes usually reach either side of the axis: the four strands'
 * swing, a school's girth and the biggest cube, without the rare peaks that
 * SWARM_REACH_PX allows for. Where the swarm is, for anything that needs to
 * know (the hover that offers to turn it off).
 */
export const SWARM_DRAWN_HALF_PX = 48;
const ROPE = { y: 78, ay: 23, az: 125, wavelength: 720, twistSpeed: 45, breathe: 0.14 };

/** Per school: cube density per px of length, the cross-section's half-height and half-depth, cube edge range in px. */
const SCHOOL = { density: 0.34, ry: 6.5, rz: 18, size: [9.5, 15] as const };
const SCHOOLS = 4;

const SPEED = 115; // forward speed in px/s at 1,224 px wide
const SWELL = 0.45; // how much a school's girth swells and narrows
const WANDER_PHASE = 0.35; // radians a strand slides along the twist
const WANDER_RADIAL = 0.16; // how far it drifts in and out from the axis
const PITCH = (6 * Math.PI) / 180;
const MAX_WIDTH = 2200;
const MAX_CUBES = 4000;
const CLASSES = 6; // speed classes, 0.94 to 1.06 times SPEED
const ZETA = 0.7;
/** Jostle rates are whole turns per PERIOD seconds, so the shader can take time modulo it and stay exact for hours. */
const PERIOD = 600;

/** Density surges: a von Mises shaped compression, its first three Fourier harmonics. */
const PULSE_A = 0.26;
const PULSE_B = 1.4;
const PULSE_C = (() => {
  const bessel = (n: number, x: number) => {
    let sum = 0;
    let fm = 1;
    for (let m = 0; m < 30; m++) {
      if (m > 0) fm *= m;
      let fmn = 1;
      for (let j = 2; j <= m + n; j++) fmn *= j;
      sum += Math.pow(x / 2, 2 * m + n) / (fm * fmn);
    }
    return sum;
  };
  const i0 = bessel(0, PULSE_B);
  return [1, 2, 3].map((n) => (2 * PULSE_A * bessel(n, PULSE_B)) / i0);
})();

const JIT = 0.22;
const SOFT = 0.12;
const LO_MIN = -SOFT;
const HI_MAX = 1 + JIT + SOFT;

const f4 = (x: number) => x.toFixed(4);

const VERT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec3 position;
in vec3 normal;
in vec2 uv;
in vec4 aP;   // loop fraction, cross-section a, cross-section b, speed class
in vec4 aR;   // natural frequency, jostle rate, jostle phase, elongation
in vec4 aQ;   // roll offset, size 0..1, sweep jitter, palette position
in float aShade;

uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform float uShell[${CLASSES}];
uniform float uL;
uniform float uHalfW;
uniform vec2 uPulse;   // wavenumber, phase
uniform vec4 uBraid;   // wavenumber, phase, rate along a cube's path, breathing phase
uniform vec4 uWander;  // wavenumber, phase, phase swing, radial swing
uniform vec4 uRope;    // ay, az, breathing wavenumber, breathing strength
uniform vec4 uBody;    // axis y, axis z, half-height, half-depth
uniform vec3 uSwell;   // wavenumber, phase, strength
uniform vec4 uSize;    // smallest edge, edge range, screen width px, forward speed
uniform vec2 uSweep;
uniform vec2 uReserve; // cubes drawn with all four streams, how many times that to draw now
uniform float uTime;
uniform vec3 uPal[4];
uniform float uDrift;
uniform vec3 uKey;
uniform vec3 uFill;
uniform vec3 uBg;
uniform vec3 uFog;
uniform float uDark;

out vec3 vCol;
out vec3 vRim;
out vec2 vUv;

vec3 palette(float t) {
  t = clamp(t, 0.0, 1.0) * 3.0;
  vec3 a = mix(uPal[0], uPal[1], clamp(t, 0.0, 1.0));
  vec3 b = mix(uPal[2], uPal[3], clamp(t - 2.0, 0.0, 1.0));
  return mix(a, b, clamp(t - 1.0, 0.0, 1.0));
}

float backOut(float x) {
  float t = x - 1.0;
  return 1.0 + 2.9 * t * t * t + 1.9 * t * t;
}

void main() {
  float L = uL;
  float s = mod(aP.x * L + uShell[int(aP.w + 0.5)], L);

  // Density surges along the school.
  float p = uPulse.x * s + uPulse.y;
  float c1 = cos(p);
  float s1 = sin(p);
  float c2 = c1 * c1 - s1 * s1;
  float s2 = 2.0 * s1 * c1;
  float c3 = c1 * (4.0 * c1 * c1 - 3.0);
  float s3 = s1 * (3.0 - 4.0 * s1 * s1);
  float slope = 1.0 - (${f4(PULSE_C[0])} * c1 + ${f4(PULSE_C[1])} * c2 + ${f4(PULSE_C[2])} * c3);
  float surge = clamp(1.0 / slope - 1.0, -0.3, 2.0);
  float x = s - (${f4(PULSE_C[0])} * s1 + ${f4(PULSE_C[1] / 2)} * s2 + ${f4(PULSE_C[2] / 3)} * s3) / uPulse.x - uHalfW;

  // The strand followed with inertia: a damped spring's steady response.
  float wn = aR.x;
  float om = uBraid.z;
  float re = wn * wn - om * om;
  float im = ${(2 * ZETA).toFixed(2)} * wn * om;
  float gain = wn * wn / sqrt(re * re + im * im);
  float lag = atan(im, re);
  float wa = uWander.x * x + uWander.y;
  float breathe = (1.0 + uRope.w * sin(uRope.z * x + uBraid.w)) * (1.0 + uWander.w * cos(wa));
  float ph = uBraid.x * x + uBraid.y + uWander.z * sin(wa) - lag;
  float sp = sin(ph);
  float cp = cos(ph);
  float ay = uRope.x * breathe * gain;
  float az = uRope.y * breathe * gain;

  // The school's body: a travelling swell, thicker in a surge, and each
  // cube's own small circle within it.
  float swell = (1.0 + uSwell.z * sin(uSwell.x * x + uSwell.y)) * (1.0 + 0.18 * surge);
  float jp = aR.y * uTime + aR.z;
  float jy = sin(jp);
  float jz = cos(jp);
  vec3 centre = vec3(
    x,
    uBody.x + ay * sp + uBody.z * (aP.y * swell + 0.22 * jy),
    uBody.y + az * cp + uBody.w * (aP.z * swell + 0.22 * jz)
  );

  // Heading: the derivative of that path, and a bank into the turn.
  vec3 vel = vec3(uSize.w, ay * cp * om + 0.22 * uBody.z * jz * aR.y, -az * sp * om - 0.22 * uBody.w * jy * aR.y);
  vec3 fwd = normalize(vel);
  vec3 right = normalize(cross(fwd, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, fwd);
  float roll = clamp(-az * cp * om * om * 0.007, -0.55, 0.55) + aQ.x;
  float cr = cos(roll);
  float sr = sin(roll);
  vec3 up2 = up * cr + right * sr;
  vec3 right2 = right * cr - up * sr;
  mat3 R = mat3(fwd, up2, right2);

  // Arrival and departure: a window whose head pours in from the left and
  // whose tail runs out to the right.
  float uj = 0.5 + x / uSize.z + aQ.z;
  float head = clamp((uSweep.y - uj) / ${SOFT.toFixed(3)}, 0.0, 1.0);
  float tail = clamp((uj - uSweep.x) / ${SOFT.toFixed(3)}, 0.0, 1.0);
  float grow = backOut(head) * tail * tail * (3.0 - 2.0 * tail);
  // Reserve cubes beyond the usual count grow in as uReserve.y rises.
  float cube = float(gl_VertexID / 12);
  grow *= cube < uReserve.x ? 1.0 : clamp((uReserve.x * uReserve.y - cube) / max(1.0, 0.12 * uReserve.x), 0.0, 1.0);
  float edge = (uSize.x + uSize.y * aQ.y) * grow;

  // Three stored faces, each mirrored to the side facing the camera, which
  // sits at the origin.
  vec3 nl = normal;
  float facing = dot(R * nl, -centre) >= 0.0 ? 1.0 : -1.0;
  vec3 lp = position - (1.0 - facing) * nl * dot(position, nl);
  vec3 wp = centre + R * (lp * vec3(aR.w, 1.0, 1.0) * edge);
  vec3 n = R * (nl * facing);
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mv;
  vUv = uv;

  // Colours stay saturated: dark faces deepen, lit faces lift towards a pale
  // tint, the near side of the rope is a little brighter, and the far side
  // sinks towards the page colour.
  vec3 base = palette(aQ.w * 0.82 + uDrift);
  base = clamp(base * (1.0 + aShade * 0.1), 0.0, 1.0);
  float kl = max(dot(n, uKey), 0.0);
  float fl = max(dot(n, uFill), 0.0);
  float nearness = cp * gain;
  float lv = (0.44 + 0.7 * kl + 0.22 * fl) * (1.0 + 0.16 * nearness) + 0.06 * max(surge, 0.0);
  float d = clamp(lv, 0.0, 1.0);
  vec3 deep = mix(base * base * 0.8, base, d * d);
  vec3 lift = mix(base, vec3(1.0), 0.34 - 0.12 * uDark);
  vec3 col = mix(deep, lift, clamp((lv - 1.0) / 0.3, 0.0, 1.0));
  vec3 rim = mix(base, vec3(1.0), 0.55 - 0.15 * uDark);
  float fog = smoothstep(uFog.x, uFog.y, -mv.z) * uFog.z;
  vCol = mix(col, uBg, fog);
  vRim = mix(mix(col, rim, 0.35 + 0.35 * kl + 0.15 * uDark), uBg, fog);
}
`;

/** A thin anti-aliased bevel round each face. */
const FRAG = /* glsl */ `#version 300 es
precision highp float;
in vec3 vCol;
in vec3 vRim;
in vec2 vUv;
out vec4 fragColor;
void main() {
  vec2 e2 = min(vUv, 1.0 - vUv);
  float e = min(e2.x, e2.y);
  float w = fwidth(e);
  float lineW = clamp(w * 1.1, 0.02, 0.14);
  float edge = 1.0 - smoothstep(lineW - w * 0.5, lineW + w * 0.5, e);
  fragColor = vec4(mix(vCol, vRim, edge), 1.0);
}
`;

/**
 * The glow: one strip per strand following the strand's path at the average
 * cube's lag, pushed to the far plane so it always lies behind the cubes, and
 * drawn last so the depth test skips every fragment a cube already covers.
 */
const GLOW_SEG = 96;
const GLOW_ROWS = [-1, -0.45, 0, 0.45, 1];
const GLOW_WEIGHT = [0, 0.6, 1, 0.6, 0];
const GLOW_VERT = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
in vec3 aGrid;     // u across the screen, row -1..1, strand
in float aWeight;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
uniform vec4 uStrand[4];  // phase, strength, half-height, swell phase
uniform vec2 uStrandS[4]; // sweep lo, hi
uniform vec3 uStrandCol[4];
uniform vec4 uBraid;      // wavenumber, (unused), rate, breathing phase
uniform vec3 uWanderG;    // wavenumber, phase swing, radial swing
uniform float uStrandW[4];
uniform vec4 uRope;
uniform vec4 uBody;
uniform vec3 uSwell;      // wavenumber, (unused), strength
uniform vec2 uLag;        // average gain, average lag
uniform float uWidth;     // world width across the screen at the rope's depth
out vec4 vGlow;
void main() {
  int i = int(aGrid.z + 0.5);
  vec4 st = uStrand[i];
  float u = aGrid.x;
  float x = (u - 0.5) * uWidth;
  float wa = uWanderG.x * x + uStrandW[i];
  float breathe = (1.0 + uRope.w * sin(uRope.z * x + uBraid.w)) * (1.0 + uWanderG.z * cos(wa));
  float ph = uBraid.x * x + st.x + uWanderG.y * sin(wa) - uLag.y;
  float y = uBody.x + uRope.x * breathe * uLag.x * sin(ph);
  float z = uBody.y + uRope.y * breathe * uLag.x * cos(ph);
  float swell = 1.0 + uSwell.z * sin(uSwell.x * x + st.w);
  y += aGrid.y * st.z * swell;
  vec4 clip = projectionMatrix * viewMatrix * vec4(x, y, z, 1.0);
  clip.z = clip.w * 0.99999;
  gl_Position = clip;
  vec2 sw = uStrandS[i];
  float uj = u + ${(JIT / 2).toFixed(3)};
  float vis = clamp((sw.y - uj) / 0.3, 0.0, 1.0) * clamp((uj - sw.x) / 0.3, 0.0, 1.0);
  float near = 0.55 + 0.45 * cos(ph);
  vGlow = vec4(uStrandCol[i], st.y * aWeight * vis * near * (0.7 + 0.3 * swell));
}
`;
const GLOW_FRAG = /* glsl */ `#version 300 es
precision highp float;
uniform float uDark;
in vec4 vGlow;
out vec4 fragColor;
void main() {
  float s = vGlow.a;
  if (uDark > 0.5) {
    fragColor = vec4(vGlow.rgb * s * 0.55, s * 0.08);
  } else {
    float a = s * 0.13;
    fragColor = vec4(vGlow.rgb * 0.85 * a, a);
  }
}
`;

/** The +x, +y and +z faces of a unit cube (positions, normals, uvs, indices), as three.js's BoxGeometry lays them out. */
const FACE_POS = [0.5,0.5,0.5, 0.5,0.5,-0.5, 0.5,-0.5,0.5, 0.5,-0.5,-0.5, -0.5,0.5,-0.5, 0.5,0.5,-0.5, -0.5,0.5,0.5, 0.5,0.5,0.5, -0.5,0.5,0.5, 0.5,0.5,0.5, -0.5,-0.5,0.5, 0.5,-0.5,0.5]; // prettier-ignore
const FACE_NOR = [1,0,0, 1,0,0, 1,0,0, 1,0,0, 0,1,0, 0,1,0, 0,1,0, 0,1,0, 0,0,1, 0,0,1, 0,0,1, 0,0,1]; // prettier-ignore
const FACE_UV = [0,1, 1,1, 0,0, 1,0, 0,1, 1,1, 0,0, 1,0, 0,1, 1,1, 0,0, 1,0]; // prettier-ignore
const FACE_IDX = [0,2,1, 2,3,1, 4,6,5, 6,7,5, 8,10,9, 10,11,9]; // prettier-ignore
const CUBE_VERTS = 12;
const CUBE_INDICES = 18;

/** How much further than the rope's axis its furthest cube can be, as a multiple of the focal length. */
function farDepth(f: number): number {
  return (f + ROPE.az * 1.4 + 70) / f;
}

/** The loop's length in px: the screen at the rope's far side, plus the most the surges can displace a cube along it. */
function loopPx(W: number, f: number): number {
  const disp = (PULSE_C[0] + PULSE_C[1] / 2 + PULSE_C[2] / 3) / (2 * Math.PI * 2);
  return (W * farDepth(f) + 80) / (1 - 2 * disp);
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hexRgb(hex: string): [number, number, number] {
  const [r, g, b] = hexChannels(hex);
  return [r / 255, g / 255, b / 255];
}

type Uniforms = Record<string, WebGLUniformLocation | null>;

type PendingProgram = { prog: WebGLProgram; vs: WebGLShader; fs: WebGLShader };

/**
 * Start compiling and linking a program without asking how it went: a status
 * query waits for the driver, and on Windows (ANGLE to HLSL) these shaders take
 * long enough to compile that the wait shows as a stutter. finishProgram asks
 * once the work is done (KHR_parallel_shader_compile), or straight away where
 * the extension is missing.
 */
function startProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string): PendingProgram | null {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  const prog = gl.createProgram();
  if (!vs || !fs || !prog) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    if (prog) gl.deleteProgram(prog);
    return null;
  }
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  return { prog, vs, fs };
}

function finishProgram(gl: WebGL2RenderingContext, p: PendingProgram): WebGLProgram | null {
  const ok = gl.getProgramParameter(p.prog, gl.LINK_STATUS);
  if (!ok) {
    for (const sh of [p.vs, p.fs]) {
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(sh));
    }
    console.error(gl.getProgramInfoLog(p.prog));
  }
  gl.deleteShader(p.vs);
  gl.deleteShader(p.fs);
  if (ok) return p.prog;
  gl.deleteProgram(p.prog);
  return null;
}

function locations(gl: WebGL2RenderingContext, prog: WebGLProgram, names: string[]): Uniforms {
  const out: Uniforms = {};
  for (const name of names) out[name] = gl.getUniformLocation(prog, name);
  return out;
}

const CUBE_UNIFORMS = [
  "viewMatrix", "projectionMatrix", "uShell", "uL", "uHalfW", "uPulse", "uBraid", "uWander", "uRope", "uBody",
  "uSwell", "uSize", "uSweep", "uReserve", "uTime", "uPal", "uDrift", "uKey", "uFill", "uBg", "uFog", "uDark",
];
const GLOW_UNIFORMS = [
  "viewMatrix", "projectionMatrix", "uStrand", "uStrandS", "uStrandCol", "uBraid", "uWanderG", "uStrandW", "uRope",
  "uBody", "uSwell", "uLag", "uWidth", "uDark",
];

interface School {
  vao: WebGLVertexArrayObject;
  buffers: WebGLBuffer[];
  cap: number;
  count: number;
  shell: Float64Array;
  L: number;
  prev: number;
  lo: number;
  hi: number;
  pulsePh: number;
  swellPh: number;
  wanderPh: number;
  driftPh: number;
  pal: Float32Array;
}

/** One school's merged geometry, uploaded into a vertex array. */
function schoolMesh(gl: WebGL2RenderingContext, prog: WebGLProgram, cap: number, seed: number) {
  const rand = rng(seed);
  const pos = new Float32Array(cap * CUBE_VERTS * 3);
  const nor = new Float32Array(cap * CUBE_VERTS * 3);
  const uv = new Float32Array(cap * CUBE_VERTS * 2);
  const aP = new Float32Array(cap * CUBE_VERTS * 4);
  const aR = new Float32Array(cap * CUBE_VERTS * 4);
  const aQ = new Float32Array(cap * CUBE_VERTS * 4);
  const aShade = new Float32Array(cap * CUBE_VERTS);
  const index = new Uint32Array(cap * CUBE_INDICES);
  for (let c = 0; c < cap; c++) {
    // A centre-weighted disc: a dense core, a looser fringe, and about one cube
    // in eight riding outside the school's body, so its edge stays ragged.
    const r = rand() < 0.12 ? 1 + rand() * 0.7 : Math.pow(rand(), 0.6);
    const th = rand() * Math.PI * 2;
    const P = [rand(), r * Math.sin(th), r * Math.cos(th), Math.floor(rand() * CLASSES)];
    const wn = 1.6 + rand() * 2.4;
    const turns = 60 + Math.floor(rand() * 70);
    const R = [wn, (turns * 2 * Math.PI) / PERIOD, rand() * Math.PI * 2, 1.2];
    const Q = [(rand() - 0.5) * 0.5, Math.min(1, Math.pow(rand(), 1.3) * 0.85 + rand() * 0.2), rand() * JIT, rand()];
    const shade = rand() * 2 - 1;
    for (let v = 0; v < CUBE_VERTS; v++) {
      const o = c * CUBE_VERTS + v;
      pos.set(FACE_POS.slice(v * 3, v * 3 + 3), o * 3);
      nor.set(FACE_NOR.slice(v * 3, v * 3 + 3), o * 3);
      uv.set(FACE_UV.slice(v * 2, v * 2 + 2), o * 2);
      aP.set(P, o * 4);
      aR.set(R, o * 4);
      aQ.set(Q, o * 4);
      aShade[o] = shade;
    }
    for (let k = 0; k < CUBE_INDICES; k++) index[c * CUBE_INDICES + k] = FACE_IDX[k] + c * CUBE_VERTS;
  }
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const buffers: WebGLBuffer[] = [];
  const attr = (name: string, data: Float32Array, size: number) => {
    const loc = gl.getAttribLocation(prog, name);
    const buf = gl.createBuffer()!;
    buffers.push(buf);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    if (loc < 0) return;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  };
  attr("position", pos, 3);
  attr("normal", nor, 3);
  attr("uv", uv, 2);
  attr("aP", aP, 4);
  attr("aR", aR, 4);
  attr("aQ", aQ, 4);
  attr("aShade", aShade, 1);
  const ibuf = gl.createBuffer()!;
  buffers.push(ibuf);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, buffers };
}

function glowMesh(gl: WebGL2RenderingContext, prog: WebGLProgram) {
  const cols = GLOW_SEG + 1;
  const rows = GLOW_ROWS.length;
  const grid = new Float32Array(SCHOOLS * cols * rows * 3);
  const weight = new Float32Array(SCHOOLS * cols * rows);
  const index: number[] = [];
  for (let l = 0; l < SCHOOLS; l++) {
    const o = l * cols * rows;
    for (let r = 0; r < rows; r++) {
      for (let x = 0; x < cols; x++) {
        const v = o + r * cols + x;
        grid[v * 3] = x / GLOW_SEG;
        grid[v * 3 + 1] = GLOW_ROWS[r];
        grid[v * 3 + 2] = l;
        weight[v] = GLOW_WEIGHT[r];
        if (r < rows - 1 && x < GLOW_SEG) index.push(v, v + cols, v + 1, v + 1, v + cols, v + cols + 1);
      }
    }
  }
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const buffers: WebGLBuffer[] = [];
  const attr = (name: string, data: Float32Array, size: number) => {
    const loc = gl.getAttribLocation(prog, name);
    const buf = gl.createBuffer()!;
    buffers.push(buf);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    if (loc < 0) return;
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
  };
  attr("aGrid", grid, 3);
  attr("aWeight", weight, 1);
  const ibuf = gl.createBuffer()!;
  buffers.push(ibuf);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(index), gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, buffers, count: index.length };
}

export interface CubeSwarmLayout {
  /** The canvas size in CSS px. */
  width: number;
  height: number;
  /** Device pixels per CSS px for the drawing buffer. */
  dpr: number;
  /** Where the rope's axis runs, in CSS px down from the canvas's top edge. */
  axisY: number;
}

export interface CubeSwarmTheme {
  dark: boolean;
  /** The page colour behind the canvas, 0 to 1 per channel: the far side of the rope sinks towards it. */
  background: [number, number, number];
}

export interface CubeSwarmGL {
  resize(layout: CubeSwarmLayout): void;
  setTheme(theme: CubeSwarmTheme): void;
  /** Advance by `dt` seconds to `time` and draw, each school at its visibility in `streams` (0 to 1). */
  frame(time: number, dt: number, streams: ArrayLike<number>): void;
  /** "compiling" until the shaders are linked, then "ready", or "broken" if they failed. */
  state(): "compiling" | "ready" | "broken";
  /** Delete every GL object. The caller loses the context itself. */
  dispose(): void;
}

/**
 * Build the swarm on a WebGL2 context, or answer null when the context cannot
 * even make shaders. The programs link in the background where the driver
 * allows it; until they are ready (or if they fail) frame() draws nothing and
 * state() says why.
 */
export function createCubeSwarmGL(gl: WebGL2RenderingContext, theme: CubeSwarmTheme): CubeSwarmGL | null {
  const parallel = gl.getExtension("KHR_parallel_shader_compile") as { COMPLETION_STATUS_KHR: number } | null;
  const pendingCube = startProgram(gl, VERT, FRAG);
  const pendingGlow = startProgram(gl, GLOW_VERT, GLOW_FRAG);
  if (!pendingCube || !pendingGlow) {
    for (const p of [pendingCube, pendingGlow]) {
      if (!p) continue;
      gl.deleteShader(p.vs);
      gl.deleteShader(p.fs);
      gl.deleteProgram(p.prog);
    }
    return null;
  }
  let status: "compiling" | "ready" | "broken" = "compiling";
  let cubeProg: WebGLProgram | null = null;
  let glowProg: WebGLProgram | null = null;
  let cu: Uniforms = {};
  let gu: Uniforms = {};

  const rand = rng(4242);
  let braidPh = rand() * 6.283;
  let breathePh = rand() * 6.283;

  // Enough cubes for the widest screen, with reserve cubes for a lone school.
  const capF = MAX_WIDTH / 2 / Math.tan((40 * Math.PI) / 180);
  const cap = Math.ceil(SCHOOL.density * 1.3 * loopPx(MAX_WIDTH, capF));
  const schools: School[] = [];
  let glow: { vao: WebGLVertexArrayObject; buffers: WebGLBuffer[]; count: number } | null = null;
  const schoolSeeds = Array.from({ length: SCHOOLS }, (_, i) => ({
    seed: 2027 + i * 6113,
    pulsePh: rand() * 6.283,
    swellPh: rand() * 6.283,
    wanderPh: rand() * 6.283,
    driftPh: rand() * 6.283,
  }));

  /** True once the programs are linked and the meshes built; never blocks while the driver is still compiling. */
  function ensureReady(): boolean {
    if (status !== "compiling") return status === "ready";
    if (parallel) {
      const done = (p: PendingProgram) => gl.getProgramParameter(p.prog, parallel.COMPLETION_STATUS_KHR) === true;
      if (!done(pendingCube!) || !done(pendingGlow!)) return false;
    }
    cubeProg = finishProgram(gl, pendingCube!);
    glowProg = finishProgram(gl, pendingGlow!);
    if (!cubeProg || !glowProg) {
      if (cubeProg) gl.deleteProgram(cubeProg);
      if (glowProg) gl.deleteProgram(glowProg);
      cubeProg = glowProg = null;
      status = "broken";
      return false;
    }
    cu = locations(gl, cubeProg, CUBE_UNIFORMS);
    gu = locations(gl, glowProg, GLOW_UNIFORMS);
    for (const sd of schoolSeeds) {
      const { vao, buffers } = schoolMesh(gl, cubeProg, cap, sd.seed);
      schools.push({
        vao,
        buffers,
        cap,
        count: 0,
        shell: new Float64Array(CLASSES),
        L: 0,
        prev: 0,
        lo: LO_MIN,
        hi: LO_MIN,
        pulsePh: sd.pulsePh,
        swellPh: sd.swellPh,
        wanderPh: sd.wanderPh,
        driftPh: sd.driftPh,
        pal: new Float32Array(12),
      });
    }
    glow = glowMesh(gl, glowProg);
    status = "ready";
    applyTheme();
    applyLayout();
    return true;
  }

  const key = normalise([-0.42, 0.82, 0.4]);
  const fill = normalise([0.62, -0.05, 0.78]);
  const shellOut = new Float32Array(CLASSES);
  const glowStrand = new Float32Array(16);
  const glowStrandS = new Float32Array(8).fill(LO_MIN);
  const glowCol = new Float32Array(12);
  const glowWander = new Float32Array(4);

  let dark = theme.dark;
  let bg = theme.background;
  let width = 1;
  let height = 1;
  let speedScale = 1;
  let focal = 900;
  let halfW = 0;
  let glowWidth = 1;
  let axisAt: (y: number) => [number, number] = () => [0, -focal];
  const projection = new Float32Array(16);
  const view = new Float32Array(16);

  function applyTheme() {
    const palettes = dark ? PALETTES.dark : PALETTES.light;
    schools.forEach((sc, i) => {
      palettes[i].forEach((hex, j) => sc.pal.set(hexRgb(hex), j * 3));
      glowCol.set(hexRgb(palettes[i][1]), i * 3);
    });
  }
  applyTheme();

  let layout: CubeSwarmLayout | null = null;
  function resize(next: CubeSwarmLayout) {
    layout = next;
    applyLayout();
  }

  function applyLayout() {
    if (!layout) return;
    width = Math.max(1, layout.width);
    height = Math.max(1, layout.height);
    gl.canvas.width = Math.round(width * layout.dpr);
    gl.canvas.height = Math.round(height * layout.dpr);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);

    // The design frame is 200 px tall at a focal length of at least 900 px
    // (longer on wide screens, so the horizontal half-angle stays under 40
    // degrees), shifted so the rope's axis lands on axisY.
    const W = width;
    const f = Math.max(900, W / 2 / Math.tan((40 * Math.PI) / 180));
    const near = f * 0.3;
    const far = f * 3;
    const frameTop = layout.axisY - ROPE.y;
    perspectiveWithOffset(projection, f, near, far, W, FRAME_H, -frameTop, height);
    rotationX(view, PITCH);

    speedScale = Math.min(1.45, Math.max(0.75, W / 1224));
    axisAt = (y) => {
      const up = (FRAME_H / 2 - y) / f;
      return [(-Math.sin(PITCH) + Math.cos(PITCH) * up) * f, (-Math.cos(PITCH) - Math.sin(PITCH) * up) * f];
    };
    focal = f;

    const L = loopPx(W, f);
    halfW = L / 2;
    for (const sc of schools) {
      if (sc.L > 0) for (let i = 0; i < CLASSES; i++) sc.shell[i] *= L / sc.L;
      sc.L = L;
      sc.count = Math.min(sc.cap, Math.round(SCHOOL.density * L), Math.floor(MAX_CUBES / SCHOOLS));
    }
    glowWidth = W * farDepth(f) + 20;
  }

  function frame(time: number, dt: number, streams: ArrayLike<number>) {
    if (!ensureReady() || !cubeProg || !glowProg || !glow) return;
    const W = width;
    const span = HI_MAX - LO_MIN;
    const v = SPEED * speedScale;
    const kb = (2 * Math.PI) / ROPE.wavelength;
    const cb = ROPE.twistSpeed * speedScale;
    braidPh = (braidPh - kb * cb * dt) % (2 * Math.PI);
    // The breathing runs along the rope at 70 px/s with a 1.5-screen wave.
    const kbr = (2 * Math.PI) / (1.5 * W);
    breathePh = (breathePh - kbr * 70 * dt) % (2 * Math.PI);
    const om = kb * (v - cb);
    // The rope opens as strands join: n is how many are showing, fractional
    // while one arrives or leaves.
    let n = 0;
    for (let i = 0; i < SCHOOLS; i++) n += streams[i] ?? 0;
    n = Math.max(1, n);
    const open = (n - 1) / 3;
    const [axisY, axisZ] = axisAt(ROPE.y - 9 * (1 - open));
    const ropeAy = ROPE.ay * (0.5 + 0.5 * open);
    const ropeAz = ROPE.az * (0.7 + 0.3 * open);
    const girth = 1 + 0.55 * (1 - open);
    const reserve = 1 + 0.85 * (1 - open);
    const ks = (2 * Math.PI) / 480;
    const kw = (2 * Math.PI) / (1.1 * W);
    const fog = dark ? FOG.dark : FOG.light;

    gl.clearColor(0, 0, 0, 0);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);

    gl.useProgram(cubeProg);
    gl.uniformMatrix4fv(cu.viewMatrix, false, view);
    gl.uniformMatrix4fv(cu.projectionMatrix, false, projection);
    gl.uniform4f(cu.uRope, ropeAy, ropeAz, kbr, ROPE.breathe);
    gl.uniform1f(cu.uTime, time % PERIOD);
    gl.uniform3f(cu.uKey, key[0], key[1], key[2]);
    gl.uniform3f(cu.uFill, fill[0], fill[1], fill[2]);
    gl.uniform3f(cu.uBg, bg[0], bg[1], bg[2]);
    gl.uniform3f(cu.uFog, focal * 0.96, focal * 1.14, fog);
    gl.uniform1f(cu.uDark, dark ? 1 : 0);
    gl.uniform1f(cu.uL, schools[0].L);
    gl.uniform1f(cu.uHalfW, halfW);
    gl.uniform4f(cu.uSize, SCHOOL.size[0], SCHOOL.size[1] - SCHOOL.size[0], W, v);

    schools.forEach((sc, i) => {
      const e = streams[i] ?? 0;
      const de = e - sc.prev;
      sc.prev = e;
      if (e >= 1) {
        sc.lo = LO_MIN;
        sc.hi = HI_MAX;
      } else if (e <= 0) {
        sc.lo = LO_MIN;
        sc.hi = LO_MIN;
      } else if (de > 0) {
        const room = HI_MAX - sc.hi;
        const stepUp = de * span;
        sc.hi += Math.min(room, stepUp);
        if (stepUp > room) sc.lo = Math.max(LO_MIN, sc.lo - (stepUp - room));
      } else if (de < 0) {
        sc.lo = Math.min(sc.hi, sc.lo - de * span);
      }
      if (e <= 0) {
        glowStrand[i * 4 + 1] = 0;
        return;
      }

      for (let c = 0; c < CLASSES; c++) {
        const cv = v * (0.94 + (0.12 * c) / (CLASSES - 1));
        sc.shell[c] = (sc.shell[c] + cv * dt) % sc.L;
        shellOut[c] = sc.shell[c];
      }
      // Two surges per loop, overtaking the cubes at 1.5 times their speed;
      // the swell runs down the school at 1.3 times; each strand wanders at
      // its own pace.
      const kp = (2 * Math.PI * 2) / sc.L;
      sc.pulsePh = (sc.pulsePh - kp * v * 1.5 * dt) % (2 * Math.PI);
      sc.swellPh = (sc.swellPh - ks * v * 1.3 * dt) % (2 * Math.PI);
      sc.wanderPh = (sc.wanderPh - kw * v * (0.25 + 0.09 * i) * dt) % (2 * Math.PI);
      const strandPh = braidPh + (i * 2 * Math.PI) / n;

      gl.uniform1fv(cu.uShell, shellOut);
      gl.uniform2f(cu.uPulse, kp, sc.pulsePh);
      gl.uniform3f(cu.uSwell, ks, sc.swellPh, SWELL);
      gl.uniform4f(cu.uWander, kw, sc.wanderPh, WANDER_PHASE, WANDER_RADIAL);
      gl.uniform4f(cu.uBraid, kb, strandPh, om, breathePh);
      gl.uniform2f(cu.uSweep, sc.lo, sc.hi);
      gl.uniform2f(cu.uReserve, sc.count, reserve);
      gl.uniform3fv(cu.uPal, sc.pal);
      gl.uniform1f(cu.uDrift, 0.09 + 0.09 * Math.sin(time * 0.06 + sc.driftPh));
      gl.uniform4f(cu.uBody, axisY, axisZ, SCHOOL.ry * girth, SCHOOL.rz * girth);
      gl.bindVertexArray(sc.vao);
      gl.drawElements(gl.TRIANGLES, Math.min(sc.cap, Math.ceil(sc.count * reserve)) * CUBE_INDICES, gl.UNSIGNED_INT, 0);

      glowStrand.set([strandPh, dark ? 1 : 0.8, SCHOOL.ry * girth * 2.2 + 6, sc.swellPh], i * 4);
      glowStrandS[i * 2] = sc.lo;
      glowStrandS[i * 2 + 1] = sc.hi;
      glowWander[i] = sc.wanderPh;
    });

    // The glow, last: depth-tested against the cubes, never writing depth,
    // premultiplied over whatever is there.
    gl.useProgram(glowProg);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    {
      // The average cube's inertia.
      const wn = 2.8;
      const re = wn * wn - om * om;
      const im = 2 * ZETA * wn * om;
      gl.uniform2f(gu.uLag, (wn * wn) / Math.hypot(re, im), Math.atan2(im, re));
    }
    gl.uniformMatrix4fv(gu.viewMatrix, false, view);
    gl.uniformMatrix4fv(gu.projectionMatrix, false, projection);
    gl.uniform4fv(gu.uStrand, glowStrand);
    gl.uniform2fv(gu.uStrandS, glowStrandS);
    gl.uniform3fv(gu.uStrandCol, glowCol);
    gl.uniform4f(gu.uBraid, kb, 0, om, breathePh);
    gl.uniform3f(gu.uWanderG, kw, WANDER_PHASE, WANDER_RADIAL);
    gl.uniform1fv(gu.uStrandW, glowWander);
    gl.uniform4f(gu.uRope, ropeAy, ropeAz, kbr, ROPE.breathe);
    gl.uniform4f(gu.uBody, axisY, axisZ, 0, 0);
    gl.uniform3f(gu.uSwell, ks, 0, SWELL);
    gl.uniform1f(gu.uWidth, glowWidth);
    gl.uniform1f(gu.uDark, dark ? 1 : 0);
    gl.bindVertexArray(glow.vao);
    // Each strand's strip is its own run of indices; draw only those that show.
    const perStrand = glow.count / SCHOOLS;
    for (let i = 0; i < SCHOOLS; i++) {
      if (glowStrand[i * 4 + 1] > 0) gl.drawElements(gl.TRIANGLES, perStrand, gl.UNSIGNED_SHORT, i * perStrand * 2);
    }
    gl.bindVertexArray(null);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  let disposed = false;
  return {
    resize,
    setTheme(next) {
      dark = next.dark;
      bg = next.background;
      applyTheme();
    },
    frame,
    state: () => status,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const sc of schools) {
        gl.deleteVertexArray(sc.vao);
        sc.buffers.forEach((b) => gl.deleteBuffer(b));
      }
      if (glow) {
        gl.deleteVertexArray(glow.vao);
        glow.buffers.forEach((b) => gl.deleteBuffer(b));
      }
      if (status === "compiling") {
        for (const p of [pendingCube, pendingGlow]) {
          gl.deleteShader(p.vs);
          gl.deleteShader(p.fs);
          gl.deleteProgram(p.prog);
        }
      }
      if (cubeProg) gl.deleteProgram(cubeProg);
      if (glowProg) gl.deleteProgram(glowProg);
    },
  };
}

function normalise(v: [number, number, number]): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

/**
 * A perspective projection for a frame `frameW` x `frameH` px seen at focal
 * length `f` px, with a window of the canvas's height whose top sits
 * `offsetY` px below the frame's top. The same matrix three.js builds from a
 * PerspectiveCamera with setViewOffset.
 */
function perspectiveWithOffset(
  out: Float32Array,
  f: number,
  near: number,
  far: number,
  frameW: number,
  frameH: number,
  offsetY: number,
  viewH: number,
): void {
  let top = (near * (frameH / 2)) / f;
  let height = 2 * top;
  const width = (frameW / frameH) * height;
  const left = -0.5 * width;
  top -= (offsetY * height) / frameH;
  height *= viewH / frameH;
  const right = left + width;
  const bottom = top - height;
  out.fill(0);
  out[0] = (2 * near) / (right - left);
  out[5] = (2 * near) / (top - bottom);
  out[8] = (right + left) / (right - left);
  out[9] = (top + bottom) / (top - bottom);
  out[10] = -(far + near) / (far - near);
  out[11] = -1;
  out[14] = (-2 * far * near) / (far - near);
}

/** The view matrix of a camera at the origin pitched down by `pitch`: a rotation about x by +pitch. */
function rotationX(out: Float32Array, pitch: number): void {
  const c = Math.cos(pitch);
  const s = Math.sin(pitch);
  out.set([1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]);
}
