// Preset cell orientations and atomic coordinates from the HUBER thin-film model.
import { add, cross, dot, scale, unit, type Vec } from "./geometry.ts";
import { formFactors } from "./form-factors.ts";
import type { BuiltinPhase } from "./stack.ts";
type Atom = [keyof typeof formFactors, number, number, number];
interface Crystal {
  phase: BuiltinPhase;
  basis: Vec[];
  atoms: Atom[];
  volume: number;
  domains: number;
  thickness: number;
}
const perovskite = (a: "Sr" | "Pb", b: "Ru" | "Ti"): Atom[] => [
  [a, 0, 0, 0],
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
export const crystals: Record<BuiltinPhase, Crystal> = {
  STO: {
    phase: "STO",
    basis: perovBasis(3.905, 3.905, 3.905),
    atoms: perovskite("Sr", "Ti"),
    volume: 3.905 ** 3,
    domains: 1,
    thickness: 0,
  },
  SRO: {
    phase: "SRO",
    basis: perovBasis(3.94, 3.905, 3.905),
    atoms: perovskite("Sr", "Ru"),
    volume: 3.94 * 3.905 ** 2,
    domains: 4,
    thickness: 25,
  },
  PTO: {
    phase: "PTO",
    // Volume-equivalent pseudocubic bulk reference of PbTiO3 (a_pc = (3.899^2 * 4.153)^(1/3) ≈ 3.982 Å).
    basis: perovBasis(3.982, 3.982, 3.982),
    atoms: perovskite("Pb", "Ti"),
    volume: 3.982 ** 3,
    domains: 1,
    thickness: 40,
  },
  PTO_TET: {
    phase: "PTO_TET",
    // Room-temperature ferroelectric tetragonal PbTiO3 (P4mm, a = 3.899 Å, c = 4.153 Å, c/a = 1.065).
    basis: [
      [tau / 3.899, 0, 0],
      [0, tau / 3.899, 0],
      [0, 0, tau / 4.153],
    ],
    atoms: [
      ["Pb", 0, 0, 0],
      ["Ti", 0.5, 0.5, 0.54],
      ["O", 0.5, 0.5, 0.112],
      ["O", 0.5, 0, 0.617],
      ["O", 0, 0.5, 0.617],
    ],
    volume: 3.899 * 3.899 * 4.153,
    domains: 1,
    thickness: 40,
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
export function builtinFactor(crystal: Crystal, hkl: Vec, q: Vec) {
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
