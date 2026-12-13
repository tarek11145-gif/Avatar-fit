import * as THREE from "three";
import { DEFAULT_HUMAN, HumanAvatar, evaluateShape, loadHumanPackage, type HumanConfig, type HumanPackage } from "./hf/runtime";
import { SKIN_COLORS } from "./hf/faceMap";
import type { AvatarLook, Measures, MuscleId, Sex } from "@/lib/types";

/* Avatar réaliste : maillage humain MakeHuman (CC0) déformé pour coller aux mensurations.
   Les paramètres (poids, muscle, poitrine, taille, hanches, épaules) sont ajustés
   par moindres carrés pour que les tours mesurés sur le maillage = les tours de l'utilisateur. */

export const MUSCLES: MuscleId[] = ["pecs", "delts", "biceps", "triceps", "forearm", "abs", "obliques", "traps", "lats", "lower", "glutes", "quads", "hams", "calves"];
const KEYS: (keyof Measures)[] = ["chest", "waist", "hips", "thigh", "arm"];
export type Params = number[]; // [poids, muscle, poitrine, taille, hanches, épaules]
const LO = [0, 0, -1, -1, -1, -1], HI = [1, 1, 1, 1, 1, 1];
export const NEUTRAL: Params = [0.5, 0.5, 0, 0, 0, 0];

let pkgP: Promise<HumanPackage> | null = null;
export const loadPkg = () => (pkgP ??= loadHumanPackage("/human").catch((e) => { pkgP = null; throw e; }));

type Tone = "caucasian" | "caucasian2" | "asian" | "african";
function toneOf(hex: string, female: boolean): Tone {
  const c = new THREE.Color(hex), rgb = [c.r * 255, c.g * 255, c.b * 255], g = female ? "female" : "male";
  const opts: Record<Tone, string> = { caucasian: `young_caucasian_${g}`, caucasian2: `young_caucasian_${g}2`, asian: `young_asian_${g}`, african: `young_african_${g}` };
  let best: Tone = "caucasian", bd = Infinity;
  for (const k of Object.keys(opts) as Tone[]) {
    const s = SKIN_COLORS[opts[k]]; if (!s) continue;
    const d = Math.hypot(s[0] - rgb[0], s[1] - rgb[1], s[2] - rgb[2]);
    if (d < bd) { bd = d; best = k; }
  }
  return best;
}

export function baseConfig(sex: Sex, look: AvatarLook, heightCm: number): HumanConfig {
  const f = sex === "femme", t = toneOf(look.skin, f), eth = t === "caucasian2" ? "caucasian" : t, g = f ? "female" : "male";
  const hair = look.hair === "long" ? "long01" : look.hair === "chignon" ? "ponytail01" : look.hair === "rase" ? null : "short02";
  return {
    ...DEFAULT_HUMAN, gender: f ? 0 : 1, age: 0.1, height: Math.min(1, Math.max(0, 0.5 + (heightCm - (f ? 164 : 177)) / 45)),
    proportions: 0.55, cupSize: 0.5, firmness: 0.65, african: eth === "african" ? 1 : 0, asian: eth === "asian" ? 1 : 0, caucasian: eth === "caucasian" ? 1 : 0,
    skin: t === "caucasian2" ? `young_caucasian_${g}2` : `young_${eth}_${g}`, skinTint: "#ffffff", eyes: "brown",
    eyebrows: f ? "eyebrow003" : "eyebrow001", eyebrowColor: look.hairColor, eyelashes: "eyelashes01", hair, hairColor: look.hairColor, clothes: [], detail: {},
  };
}
export const cfgOf = (base: HumanConfig, p: Params): HumanConfig =>
  ({ ...base, weight: p[0], muscle: p[1], detail: { chest: p[2], waist: p[3], hips: p[4], shoulders: p[5] } });

function hull(pts: Float64Array) {
  const a: [number, number][] = [];
  for (let i = 0; i < pts.length; i += 2) a.push([pts[i], pts[i + 1]]);
  if (a.length < 3) return 0;
  a.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cr = (o: number[], p: number[], q: number[]) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const lo: [number, number][] = [], up: [number, number][] = [];
  for (const p of a) { while (lo.length > 1 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = a.length - 1; i >= 0; i--) { const p = a[i]; while (up.length > 1 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  const h = lo.slice(0, -1).concat(up.slice(0, -1));
  let s = 0;
  for (let i = 0; i < h.length; i++) { const p = h[i], q = h[(i + 1) % h.length]; s += Math.hypot(p[0] - q[0], p[1] - q[1]); }
  return s;
}
function solve(A: number[][], b: number[]) {
  const n = b.length, a = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
    [a[c], a[p]] = [a[p], a[c]];
    const d = a[c][c] || 1e-9;
    for (let r = 0; r < n; r++) if (r !== c) { const k = a[r][c] / d; for (let j = c; j <= n; j++) a[r][j] -= k * a[c][j]; }
  }
  return a.map((r, i) => r[n] / (r[i] || 1e-9));
}

interface Axis { a: number; b: number; idx: Uint32Array }
/** Mesures et zones, préparées une fois par sexe/teint sur la forme neutre. */
export interface Setup {
  base: HumanConfig; key: string; top: number; buf: Float32Array;
  ms: { chest: Uint32Array[]; waist: Uint32Array[]; hips: Uint32Array[]; thigh: Axis; arm: Axis };
  reg: Float32Array; part: Float32Array; // muscle (1..14) et vêtement (1 haut, 2 bas, 3 chaussures) par sommet
}

const gyOf = (pkg: HumanPackage, P: Float32Array) => pkg.manifest.groundVerts.reduce((s, i) => s + P[i * 3 + 1], 0) / pkg.manifest.groundVerts.length;
function joint(pkg: HumanPackage, P: Float32Array, bi: number) {
  const hd = pkg.manifest.bones[bi].head; let x = 0, y = 0, z = 0;
  for (const i of hd) { x += P[i * 3]; y += P[i * 3 + 1]; z += P[i * 3 + 2]; }
  return [x / hd.length, y / hd.length, z / hd.length];
}

export function makeSetup(pkg: HumanPackage, av: HumanAvatar, base: HumanConfig, look: AvatarLook, key: string): Setup {
  const man = pkg.manifest, mh = av.mh, geo = av.body.geometry, nb = mh.length;
  const si = geo.getAttribute("skinIndex").array, sw = geo.getAttribute("skinWeight").array;
  const buf = new Float32Array(pkg.base.length);
  const P = evaluateShape(pkg, cfgOf(base, NEUTRAL), buf).slice();
  const gy = gyOf(pkg, P);
  const BN = man.bones.map((b) => b.name.replace(/^.*:/, "")), BI = (n: string) => BN.indexOf(n);
  const bone = new Int16Array(nb);
  for (let i = 0; i < nb; i++) { let b = 0, w = -1; for (let k = 0; k < 4; k++) if (sw[i * 4 + k] > w) { w = sw[i * 4 + k]; b = si[i * 4 + k]; } bone[i] = b; }
  let H = 0, top = 0;
  for (let i = 0; i < nb; i++) { const y = P[mh[i] * 3 + 1] - gy; if (y > H) { H = y; top = mh[i]; } }
  const J = (n: string) => { const j = joint(pkg, P, BI(n)); j[1] -= gy; return j; };
  const sh = J("LeftArm"), el = J("LeftForeArm"), hp = J("Hips"), ul = J("LeftUpLeg"), kn = J("LeftLeg"), an = J("LeftFoot"), toe = J("LeftToeBase");
  const Fz = Math.sign(toe[2] - an[2]) || 1, yS = sh[1], yE = el[1], yH = hp[1], yC = ul[1], yK = kn[1], yA = an[1];
  const idx = pkg.body.index, nA = new Float32Array(nb * 3);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2], pa = mh[a] * 3, pb = mh[b] * 3, pc = mh[c] * 3;
    const ux = P[pb] - P[pa], uy = P[pb + 1] - P[pa + 1], uz = P[pb + 2] - P[pa + 2], vx = P[pc] - P[pa], vy = P[pc + 1] - P[pa + 1], vz = P[pc + 2] - P[pa + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const v of [a, b, c]) { nA[v * 3] += nx; nA[v * 3 + 1] += ny; nA[v * 3 + 2] += nz; }
  }
  const reg = new Float32Array(nb), part = new Float32Array(nb), f = base.gender < 0.5;
  for (let i = 0; i < nb; i++) {
    const m = mh[i] * 3, ax = Math.abs(P[m]), y = P[m + 1] - gy, bn = BN[bone[i]];
    const nl = Math.hypot(nA[i * 3], nA[i * 3 + 1], nA[i * 3 + 2]) || 1, fz = (nA[i * 3 + 2] / nl) * Fz;
    let r: MuscleId | "" = "";
    if (/Hand|Head|Foot|Toe|Eye|Jaw/.test(bn)) r = "";
    else if (/Neck/.test(bn)) { if (fz < -0.2 && y < yS + 0.07 * H) r = "traps"; }
    else if (/ForeArm/.test(bn)) r = "forearm";
    else if (/Arm$/.test(bn)) { const t = (yS - y) / Math.max(1e-6, yS - yE); r = t < 0.24 ? "delts" : fz >= 0 ? "biceps" : "triceps"; }
    else if (/Shoulder/.test(bn)) r = fz > 0.3 && y < yS - 0.012 * H ? "pecs" : fz < -0.2 ? "traps" : "delts";
    else if (/UpLeg/.test(bn)) r = fz < -0.15 ? (y > yC - 0.075 * H ? "glutes" : "hams") : "quads";
    else if (/Leg$/.test(bn)) { if (fz < 0.15) r = "calves"; }
    else if (fz > 0.2) { if (y > yS - 0.135 * H && y < yS - 0.005 * H) r = "pecs"; else if (y > yH - 0.01 * H && y <= yS - 0.135 * H) r = ax < 0.045 * H ? "abs" : "obliques"; }
    else if (fz < -0.2) { if (y > yS - 0.07 * H || (y > yS - 0.17 * H && ax < 0.035 * H)) r = "traps"; else if (y > yS - 0.26 * H) r = "lats"; else if (y > yH + 0.005 * H) r = ax < 0.075 * H ? "lower" : "lats"; else r = "glutes"; }
    else r = y > yS - 0.22 * H ? "lats" : y > yH - 0.01 * H ? "obliques" : "glutes";
    reg[i] = r ? MUSCLES.indexOf(r) + 1 : 0;
    // vêtements
    const arm = /Arm|Hand/.test(bn), upper = /Arm$/.test(bn) && !/ForeArm/.test(bn);
    if (/Foot|Toe/.test(bn) || (/Leg$/.test(bn) && y < yA + 0.012 * H)) part[i] = 3;
    else if (!arm && y < yH + 0.045 * H && y > (look.bottom === "legging" ? yA + 0.02 * H : yC - 0.42 * (yC - yK))) part[i] = 2;
    else if (!/Neck|Head|Hand|ForeArm/.test(bn)) {
      const tp = look.top === "aucun" && f ? "brassiere" : look.top;
      if (tp === "tshirt" && (!arm || (upper && (yS - y) / Math.max(1e-6, yS - yE) < 0.45)) && y < yS + 0.03 * H && y >= yH + 0.045 * H) part[i] = 1;
      else if (tp === "debardeur" && !arm && !/Shoulder/.test(bn) && y < yS - 0.01 * H && y >= yH + 0.045 * H) part[i] = 1;
      else if (tp === "brassiere" && !arm && y > yS - 0.165 * H && y < yS - 0.055 * H) part[i] = 1;
    }
  }
  const S = (test: (i: number) => boolean) => { const s = new Set<number>(); for (let i = 0; i < nb; i++) if (test(i)) s.add(mh[i]); return Uint32Array.from(s); };
  const yy = (i: number) => P[mh[i] * 3 + 1] - gy, bnm = (i: number) => BN[bone[i]];
  const isT = (i: number) => /^(Hips|Spine|Spine1|Spine2)$/.test(bnm(i)), isH = (i: number) => isT(i) || /UpLeg$/.test(bnm(i));
  const band = (test: (i: number) => boolean, y0: number) => { let w = 0.006 * H, s: Uint32Array; do { s = S((i) => test(i) && Math.abs(yy(i) - y0) < w); w *= 1.5; } while (s.length < 12 && w < 0.03 * H); return s; };
  const axis = (name: string, a: string, b: string, t0: number, t1: number): Axis => {
    const A0 = J(a), B0 = J(b), d = [B0[0] - A0[0], B0[1] - A0[1], B0[2] - A0[2]], L2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
    return { a: BI(a), b: BI(b), idx: S((i) => { if (bnm(i) !== name) return false; const m = mh[i] * 3, t = ((P[m] - A0[0]) * d[0] + (P[m + 1] - gy - A0[1]) * d[1] + (P[m + 2] - A0[2]) * d[2]) / L2; return t >= t0 && t <= t1; }) };
  };
  return {
    base, key, top, buf, reg, part,
    ms: {
      chest: [0.085, 0.1, 0.115].map((d) => band(isT, yS - d * H)), waist: [0.03, 0.055, 0.08, 0.105, 0.13].map((d) => band(isT, yH + d * H)),
      hips: [-0.07, -0.05, -0.03, -0.01, 0.01].map((d) => band(isH, yC + d * H)),
      thigh: axis("LeftUpLeg", "LeftUpLeg", "LeftLeg", 0.1, 0.2), arm: axis("LeftArm", "LeftArm", "LeftForeArm", 0.4, 0.56),
    },
  };
}

function measure(pkg: HumanPackage, st: Setup, p: Params, heightCm: number): Measures {
  const P = evaluateShape(pkg, cfgOf(st.base, p), st.buf), s = heightCm / (P[st.top * 3 + 1] - gyOf(pkg, P));
  const hz = (set: Uint32Array) => { const pts = new Float64Array(set.length * 2); set.forEach((i, k) => { pts[k * 2] = P[i * 3]; pts[k * 2 + 1] = P[i * 3 + 2]; }); return hull(pts) * s; };
  const ax = (o: Axis) => {
    const a = joint(pkg, P, o.a), b = joint(pkg, P, o.b);
    let d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; const l = Math.hypot(d[0], d[1], d[2]) || 1; d = d.map((v) => v / l);
    let u = [d[1], -d[0], 0]; const ul = Math.hypot(u[0], u[1]) || 1; u = u.map((v) => v / ul);
    const v = [d[1] * u[2] - d[2] * u[1], d[2] * u[0] - d[0] * u[2], d[0] * u[1] - d[1] * u[0]];
    const pts = new Float64Array(o.idx.length * 2);
    o.idx.forEach((i, k) => { const q = [P[i * 3] - a[0], P[i * 3 + 1] - a[1], P[i * 3 + 2] - a[2]]; pts[k * 2] = q[0] * u[0] + q[1] * u[1] + q[2] * u[2]; pts[k * 2 + 1] = q[0] * v[0] + q[1] * v[1] + q[2] * v[2]; });
    return hull(pts) * s;
  };
  return { chest: Math.max(...st.ms.chest.map(hz)), waist: Math.min(...st.ms.waist.map(hz)), hips: Math.max(...st.ms.hips.map(hz)), thigh: ax(st.ms.thigh), arm: ax(st.ms.arm) };
}

/** Ajuste les paramètres libres pour que le maillage ait les tours visés. */
export function fit(pkg: HumanPackage, st: Setup, target: Measures, heightCm: number, p0: Params, free: number[]): Params {
  const W: Measures = { chest: 1, waist: 1.2, hips: 1, thigh: 0.7, arm: 0.6 };
  const res = (p: Params) => {
    const m = measure(pkg, st, p, heightCm), r = KEYS.map((k) => ((m[k] - target[k]) / target[k]) * W[k]);
    for (let j = 2; j < 6; j++) r.push(0.06 * p[j]);
    r.push(0.04 * (p[1] - 0.5));
    return r;
  };
  const E = (r: number[]) => r.reduce((s, v) => s + v * v, 0);
  let p = p0.slice(), r = res(p), e = E(r), lam = 0.01;
  for (let it = 0; it < 9 && e > 2e-5; it++) {
    const Jc = free.map((j) => { const q = p.slice(); let h = 0.03; q[j] = p[j] + h; if (q[j] > HI[j]) { h = -h; q[j] = p[j] + h; } const rq = res(q); return rq.map((v, i) => (v - r[i]) / h); });
    const Am = Jc.map((a) => Jc.map((b) => a.reduce((s, v, i) => s + v * b[i], 0))), g = Jc.map((c) => -c.reduce((s, v, i) => s + v * r[i], 0));
    let ok = false;
    for (let tr = 0; tr < 4 && !ok; tr++) {
      const d = solve(Am.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lam) + 1e-6 : v))), g), q = p.slice();
      free.forEach((j, a) => (q[j] = Math.min(HI[j], Math.max(LO[j], p[j] + d[a]))));
      const rq = res(q), eq = E(rq);
      if (eq < e) { p = q; r = rq; e = eq; lam *= 0.3; ok = true; } else lam *= 8;
    }
    if (!ok) break;
  }
  return p;
}

/** Peau : zones musculaires colorées + vêtements peints sur le corps. */
export const UNI = {
  uSel: { value: -1 }, uShow: { value: 0 }, uMusCol: { value: new THREE.Color("#ff4d3a") }, uSelCol: { value: new THREE.Color("#39ff88") },
  uTop: { value: new THREE.Color("#16191c") }, uBot: { value: new THREE.Color("#0b0d0e") }, uShoe: { value: new THREE.Color("#39ff88") },
};
export function paintSkin(m: THREE.MeshStandardMaterial) {
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, UNI);
    sh.vertexShader = sh.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float aReg;attribute float aPart;uniform float uSel;varying float vMus;varying float vSel;varying vec3 vPart;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvMus=aReg>.5?1.:0.;vSel=(aReg>.5&&abs(aReg-uSel)<.5)?1.:0.;vPart=vec3(abs(aPart-1.)<.5?1.:0.,abs(aPart-2.)<.5?1.:0.,abs(aPart-3.)<.5?1.:0.);");
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uShow;uniform vec3 uMusCol;uniform vec3 uSelCol;uniform vec3 uTop;uniform vec3 uBot;uniform vec3 uShoe;varying float vMus;varying float vSel;varying vec3 vPart;")
      .replace("#include <map_fragment>", "#include <map_fragment>\nvec3 pw=smoothstep(.3,.7,vPart);float cl=min(1.,pw.x+pw.y+pw.z);vec3 cc=(uTop*pw.x+uBot*pw.y+uShoe*pw.z)/max(1e-3,pw.x+pw.y+pw.z);diffuseColor.rgb=mix(diffuseColor.rgb,cc,cl);diffuseColor.rgb=mix(diffuseColor.rgb,uMusCol,vMus*uShow*.38*(1.-cl*.5));diffuseColor.rgb=mix(diffuseColor.rgb,uSelCol,vSel*uShow*.65);")
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor=mix(roughnessFactor,.9,smoothstep(.3,.7,vPart.x+vPart.y+vPart.z));");
  };
  m.customProgramCacheKey = () => "afskin";
  m.needsUpdate = true;
}
export function applySetup(av: HumanAvatar, st: Setup) {
  const g = av.body.geometry;
  g.setAttribute("aReg", new THREE.BufferAttribute(st.reg, 1));
  g.setAttribute("aPart", new THREE.BufferAttribute(st.part, 1));
}
/** Mise à l'échelle exacte à la taille de l'utilisateur. */
export function scaleTo(av: HumanAvatar, heightCm: number) {
  (av.body as unknown as { boundingSphere: THREE.Sphere | null }).boundingSphere = null;
  const h = av.metrics().height;
  if (h > 0) av.group.scale.setScalar(heightCm / 100 / h);
}
export { HumanAvatar };
