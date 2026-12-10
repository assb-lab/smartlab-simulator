// Cell orientations and multilayer parameters follow the HUBER thin-film model.
import { add, cross, dot, rad, rotZ, scale, unit, type Vec } from "./geometry.ts";
import { formFactors } from "./form-factors.ts";
export type Sample = "film" | "silicon";
export type Phase = "STO" | "SRO" | "LCO" | "Si";
type Atom = [keyof typeof formFactors, number, number, number];
interface Crystal {
  phase: Phase;
  basis: Vec[];
  atoms: Atom[];
  volume: number;
  domains: number;
  thickness: number;
}
const perovskite = (b: "Ru" | "Ti"): Atom[] => [
  ["Sr", 0, 0, 0],
  [b, 0.5, 0.5, 0.5],
  ["O", 0.5, 0.5, 0],
  ["O", 0.5, 0, 0.5],
  ["O", 0, 0.5, 0.5],
];
const silicon: Atom[] = [],
  lco: Atom[] = [];
for (const t of [
  [0, 0, 0],
  [0, 0.5, 0.5],
  [0.5, 0, 0.5],
  [0.5, 0.5, 0],
])
  for (const shift of [0, 0.25]) silicon.push(["Si", t[0] + shift, t[1] + shift, t[2] + shift]);
for (const t of [
  [0, 0, 0],
  [2 / 3, 1 / 3, 1 / 3],
  [1 / 3, 2 / 3, 2 / 3],
]) {
  for (const [el, z] of [
    ["Li", 0],
    ["Co", 0.5],
    ["O", 0.241],
    ["O", -0.241],
  ] as const)
    lco.push([el, t[0], t[1], t[2] + z]);
}
const tau = 2 * Math.PI;
const perovBasis = (a: number, b: number, c: number): Vec[] => [
  [0, 0, tau / a],
  [tau / b, 0, 0],
  [0, tau / c, 0],
];
// Hexagonal direct vectors a and b meet at 120°. Place [010] along X and (104) normal along Z.
const a = 2.815,
  c = 14.05;
const hex: Vec[] = [
  [tau / a, tau / (Math.sqrt(3) * a), 0],
  [0, (2 * tau) / (Math.sqrt(3) * a), 0],
  [0, 0, tau / c],
];
const ex: Vec = [-0.5, Math.sqrt(3) / 2, 0],
  ez = unit(add(hex[0], scale(hex[2], 4))),
  ey = cross(ez, ex);
const gs = tau / 5.43102,
  gy = gs / Math.sqrt(2);
export const crystals: Record<Phase, Crystal> = {
  STO: {
    phase: "STO",
    basis: perovBasis(3.905, 3.905, 3.905),
    atoms: perovskite("Ti"),
    volume: 3.905 ** 3,
    domains: 1,
    thickness: 0,
  },
  SRO: {
    phase: "SRO",
    basis: perovBasis(3.94, 3.905, 3.905),
    atoms: perovskite("Ru"),
    volume: 3.94 * 3.905 ** 2,
    domains: 4,
    thickness: 25,
  },
  LCO: {
    phase: "LCO",
    basis: hex.map((v) => [dot(v, ex), dot(v, ey), dot(v, ez)]),
    atoms: lco,
    volume: (a * a * c * Math.sqrt(3)) / 2,
    domains: 4,
    thickness: 80,
  },
  Si: {
    phase: "Si",
    basis: [
      [0, 0, gs],
      [gy, gy, 0],
      [-gy, gy, 0],
    ],
    atoms: silicon,
    volume: 5.43102 ** 3,
    domains: 1,
    thickness: 0,
  },
};
export function reciprocalVector(phase: Phase, hkl: Vec): Vec {
  const [u, v, w] = crystals[phase].basis;
  return add(add(scale(u, hkl[0]), scale(v, hkl[1])), scale(w, hkl[2]));
}
export function hklAt(phase: Phase, q: Vec): Vec {
  const [u, v, w] = crystals[phase].basis;
  const det = dot(u, cross(v, w));
  return scale([dot(q, cross(v, w)), dot(q, cross(w, u)), dot(q, cross(u, v))], 1 / det);
}
function structureFactor(crystal: Crystal, hkl: Vec, q: Vec) {
  const s2 = dot(q, q) / (16 * Math.PI ** 2);
  let real = 0,
    imag = 0;
  for (const [el, x, y, z] of crystal.atoms) {
    const cf = formFactors[el];
    let f = cf[8];
    for (let i = 0; i < 4; i++) f += cf[i] * Math.exp(-cf[i + 4] * s2);
    const phase = tau * dot(hkl, [x, y, z]);
    real += f * Math.cos(phase);
    imag += f * Math.sin(phase);
  }
  return (real * real + imag * imag) * Math.exp(-2 * 0.35 * s2);
}
export interface Reflection {
  phase: Phase;
  hkl: Vec;
  q: Vec;
  amplitude: number;
  thickness: number;
}
const catalogs = new Map<Sample, Reflection[]>();
export function reflections(sample: Sample) {
  const cached = catalogs.get(sample);
  if (cached) return cached;
  const points: Reflection[] = [];
  const phases: Phase[] = sample === "silicon" ? ["Si"] : ["STO", "SRO", "LCO"];
  for (const key of phases) {
    const cr = crystals[key],
      maxL = key === "LCO" ? 19 : 7;
    for (let h = -7; h <= 7; h++)
      for (let k = -7; k <= 7; k++)
        for (let l = -maxL; l <= maxL; l++) {
          const hkl: Vec = [h, k, l],
            q = reciprocalVector(key, hkl),
            len = Math.hypot(...q);
          if (len < 0.001 || len > 8.2) continue;
          const f2 = structureFactor(cr, hkl, q);
          if (f2 < 1e-8) continue;
          const amplitude =
            ((f2 / cr.volume ** 2) * (cr.thickness ? (cr.thickness * 10) ** 2 : 350000)) /
            cr.domains;
          for (let d = 0; d < cr.domains; d++)
            points.push({
              phase: key,
              hkl,
              q: rotZ(q, 90 * d),
              amplitude,
              thickness: cr.thickness,
            });
        }
  }
  catalogs.set(sample, points);
  return points;
}
// Index xy so a scan only sums reflections within its angular resolution.
const indexes = new Map<Sample, Map<string, Reflection[]>>();
const binSize = 0.1;
export function nearby(sample: Sample, q: Vec) {
  let index = indexes.get(sample);
  if (!index) {
    index = new Map();
    for (const r of reflections(sample)) {
      const key = Math.floor(r.q[0] / binSize) + "," + Math.floor(r.q[1] / binSize);
      if (!index.has(key)) index.set(key, []);
      index.get(key)!.push(r);
    }
    indexes.set(sample, index);
  }
  const ix = Math.floor(q[0] / binSize),
    iy = Math.floor(q[1] / binSize);
  const found: Reflection[] = [];
  for (let x = ix - 1; x <= ix + 1; x++)
    for (let y = iy - 1; y <= iy + 1; y++) {
      const bin = index.get(x + "," + y);
      if (bin) found.push(...bin);
    }
  return found;
}
export function braggAngle(phase: Phase, hkl: Vec, wavelength: number) {
  const sine = (Math.hypot(...reciprocalVector(phase, hkl)) * wavelength) / (4 * Math.PI);
  if (sine <= 0 || sine > 1) throw Error("この反射は指定波長の Ewald 球に到達しません。");
  return (2 * Math.asin(sine)) / rad;
}
