import { builtinFactor, crystals } from "./builtin-crystals.ts";
import { cifStructureFactor, orientedBasis, parseCrystalCif, type CifCrystal } from "./cif.ts";
import { cross, dot, scale, type Vec } from "./geometry.ts";

export type BuiltinPhase = "STO" | "SRO" | "LCO" | "Si";
export interface FilmLayer {
  id: string;
  name: string;
  source: { builtin: BuiltinPhase } | { cif: string };
  normal: Vec;
  incident: Vec;
  thicknessNm: number | null;
}
export interface FilmStack {
  kind: "stack";
  name: string;
  layers: FilmLayer[];
}
export type Sample = "film" | "silicon" | FilmStack;

export const MAX_STACK_LAYERS = 16;
const tau = 2 * Math.PI;
// Includes a margin around the largest Cu Kα scattering vector for profile broadening.
export const catalogRadius = 8.2;

export function builtinOrientation(key: BuiltinPhase): { normal: Vec; incident: Vec } {
  return {
    normal: key === "LCO" ? [1, 0, 4] : [1, 0, 0],
    incident: key === "Si" ? [0, 1, -1] : [0, 1, 0],
  };
}
function presetLayer(key: BuiltinPhase, thicknessNm: number | null): FilmLayer {
  return { id: key, name: key, source: { builtin: key }, ...builtinOrientation(key), thicknessNm };
}
export function defaultStack(): FilmStack {
  return {
    kind: "stack",
    name: "LCO / SRO / STO",
    layers: [presetLayer("LCO", 80), presetLayer("SRO", 25), presetLayer("STO", null)],
  };
}
const film = defaultStack();
const silicon: FilmStack = { kind: "stack", name: "Si (100)", layers: [presetLayer("Si", null)] };
function asStack(sample: Sample) {
  return sample === "film" ? film : sample === "silicon" ? silicon : sample;
}
export function sampleName(sample: Sample) {
  return asStack(sample).name;
}
export function samplePhases(sample: Sample): string[] {
  // Keep the default phase selection of existing film and silicon sessions.
  return sample === "film" ? ["STO", "SRO", "LCO"] : asStack(sample).layers.map((l) => l.id);
}
export function phaseName(sample: Sample, id: string) {
  return asStack(sample).layers.find((l) => l.id === id)?.name ?? id;
}
interface CompiledLayer {
  phase: string;
  basis: Vec[];
  limits: Vec;
  volume: number;
  thickness: number;
  domains: number;
  density: number;
  absorption: number;
  factor: (hkl: Vec, q: Vec) => number;
}
function builtinCell(key: BuiltinPhase): CifCrystal {
  const crystal = crystals[key];
  const [a, b, c] = crystal.basis;
  const factor = tau / dot(a, cross(b, c));
  return {
    name: key,
    spaceGroup: "",
    volume: crystal.volume,
    direct: [scale(cross(b, c), factor), scale(cross(c, a), factor), scale(cross(a, b), factor)],
    reciprocal: [a, b, c],
    electronDensity: { STO: 84, SRO: 106, LCO: 138, Si: 112 }[key] / crystal.volume,
    atoms: crystal.atoms.map(([element, x, y, z]) => ({
      element,
      frac: [x, y, z],
      occupancy: 1,
      bIso: 0.35,
    })),
  };
}
const compiled = new WeakMap<FilmStack, CompiledLayer[]>();
export function compiledLayers(sample: Sample) {
  const stack = asStack(sample);
  const known = compiled.get(stack);
  if (known) return known;
  const cells = new Map<string, CifCrystal>();
  let candidateCount = 0,
    atomTerms = 0;
  const layers = stack.layers.map((layer) => {
    const builtin = "builtin" in layer.source ? layer.source.builtin : undefined;
    let crystal: CifCrystal;
    if ("cif" in layer.source) {
      const text = layer.source.cif;
      crystal = cells.get(text) ?? parseCrystalCif(text);
      cells.set(text, crystal);
    } else crystal = builtinCell(layer.source.builtin);
    const basis = orientedBasis(crystal, layer.normal, layer.incident);
    const limits = crystal.direct.map((v) =>
      Math.floor((catalogRadius * Math.hypot(...v)) / tau + 1e-9),
    ) as Vec;
    const box = limits.reduce((n, m) => n * (2 * m + 1), 1);
    const domains = builtin ? crystals[builtin].domains : 1;
    candidateCount += box * domains;
    atomTerms += box * crystal.atoms.length;
    if (candidateCount > 250000 || atomTerms > 20000000)
      throw Error(
        "この積層の反射候補数または原子数がブラウザーの計算上限を超えます。より小さい単位胞を使用してください。",
      );
    return {
      phase: layer.id,
      basis,
      limits,
      volume: crystal.volume,
      thickness: layer.thicknessNm ?? 0,
      domains,
      density: crystal.electronDensity,
      absorption: builtin
        ? { STO: 200000, SRO: 100000, LCO: 150000, Si: 650000 }[builtin]
        : Infinity,
      factor: (hkl: Vec, q: Vec) =>
        builtin
          ? builtinFactor(crystals[builtin], hkl, q)
          : cifStructureFactor(crystal, hkl).squared,
    };
  });
  compiled.set(stack, layers);
  return layers;
}

function indexTriplet(value: unknown): Vec {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    !value.every(Number.isSafeInteger) ||
    value.every((x) => x === 0)
  )
    throw Error("方位にはゼロベクトル以外の整数3成分を指定してください。");
  return [value[0], value[1], value[2]];
}
export function validateStack(value: unknown): FilmStack {
  if (
    !value ||
    typeof value !== "object" ||
    !("kind" in value) ||
    value.kind !== "stack" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !value.name.trim() ||
    value.name.length > 200 ||
    !("layers" in value) ||
    !Array.isArray(value.layers) ||
    !value.layers.length ||
    value.layers.length > MAX_STACK_LAYERS
  )
    throw Error("試料名と積層構成（基板を含めて1～16層）を確認してください。");
  const rows = value.layers as unknown[];
  const ids = new Set<string>();
  let cifCharacters = 0;
  const layers = rows.map((row, i): FilmLayer => {
    if (
      !row ||
      typeof row !== "object" ||
      !("id" in row) ||
      typeof row.id !== "string" ||
      !row.id.trim() ||
      row.id.length > 150 ||
      row.id === "all" ||
      ids.has(row.id) ||
      !("name" in row) ||
      typeof row.name !== "string" ||
      !row.name.trim() ||
      row.name.length > 200 ||
      !("source" in row) ||
      !row.source ||
      typeof row.source !== "object" ||
      !("normal" in row) ||
      !("incident" in row) ||
      !("thicknessNm" in row)
    )
      throw Error("層の識別子・名称・方位・材料を確認してください。");
    ids.add(row.id);
    let source: FilmLayer["source"];
    if (
      "builtin" in row.source &&
      !("cif" in row.source) &&
      typeof row.source.builtin === "string" &&
      Object.hasOwn(crystals, row.source.builtin)
    )
      source = { builtin: row.source.builtin as BuiltinPhase };
    else if (
      "cif" in row.source &&
      !("builtin" in row.source) &&
      typeof row.source.cif === "string" &&
      row.source.cif.trim()
    ) {
      cifCharacters += row.source.cif.length;
      if (row.source.cif.length > 2_000_000 || cifCharacters > 8_000_000)
        throw Error("CIFが読み込み上限を超えます。");
      source = { cif: row.source.cif };
    } else throw Error("各層に材料またはCIFを指定してください。");
    const t = row.thicknessNm;
    if (
      t === null
        ? i !== rows.length - 1
        : i === rows.length - 1 ||
          typeof t !== "number" ||
          !Number.isFinite(t) ||
          t <= 0 ||
          !Number.isFinite((10 * t) ** 2)
    )
      throw Error("最後の層を半無限基板とし、上の各層には正の有限な膜厚（nm）を指定してください。");
    return {
      id: row.id,
      name: row.name.trim(),
      source,
      normal: indexTriplet(row.normal),
      incident: indexTriplet(row.incident),
      thicknessNm: t as number | null,
    };
  });
  const stack: FilmStack = { kind: "stack", name: value.name.trim(), layers };
  compiledLayers(stack);
  // Measurement history and cached reciprocal-space indexes share this snapshot.
  for (const layer of layers) {
    Object.freeze(layer.normal);
    Object.freeze(layer.incident);
    Object.freeze(layer.source);
    Object.freeze(layer);
  }
  Object.freeze(layers);
  return Object.freeze(stack);
}
