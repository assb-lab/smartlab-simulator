import { builtinFactor, crystals } from "./builtin-crystals.ts";
import { cifStructureFactor, orientedBasis, parseCrystalCif, type CifCrystal } from "./cif.ts";
import { add, cross, dot, scale, type Vec } from "./geometry.ts";

export type BuiltinPhase = "STO" | "SRO" | "LCO" | "PTO" | "Si";
export const DEFAULT_POISSON = 0.3;
export const DEFAULT_MOSAIC_MAX_DEG = 0.35;

export interface LayerStrain {
  /** Surface (or uniform) lattice relaxation degree R in [0, 1]: 0 = fully coherent to substrate, 1 = fully relaxed bulk. */
  relaxation: number;
  /** Poisson's ratio ν in [0, 0.49]: ε⊥ = -(2ν / (1 - ν)) ε∥. */
  poisson: number;
  /** Optional explicit coherent in-plane misfit (a_sub - a_film0) / a_film0; auto-computed from substrate when omitted. */
  misfit?: number;
  /** Transverse mosaic FWHM (deg) at full relaxation R = 1 (default 0.35°). */
  mosaicMaxDeg?: number;
  /**
   * Depth-graded relaxation spread in [0, 1] (default 0 = uniform strain).
   * When > 0, relaxation varies continuously with depth from
   * R_interface = R * (1 - gradient) at the substrate interface to R_surface = R at the top.
   */
  gradient?: number;
}
export interface LayerStrainMetrics {
  layerId: string;
  layerName: string;
  relaxation: number;
  gradient: number;
  relaxationBottom: number;
  relaxationTop: number;
  poisson: number;
  mosaicMaxDeg: number;
  mosaicFwhmDeg: number;
  misfit: number;
  inPlaneStrain: number;
  outOfPlaneStrain: number;
  substrateInPlaneA: number;
  bulkInPlaneA: number;
  inPlaneA: number;
  inPlaneABottom: number;
  inPlaneATop: number;
  bulkOutOfPlaneA: number;
  outOfPlaneA: number;
  outOfPlaneABottom: number;
  outOfPlaneATop: number;
}
export interface FilmLayer {
  id: string;
  name: string;
  source: { builtin: BuiltinPhase } | { cif: string };
  normal: Vec;
  incident: Vec;
  thicknessNm: number | null;
  strain?: LayerStrain;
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
  if (key === "PTO") return { normal: [0, 0, 1], incident: [1, 0, 0] };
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
export function ptoStack(
  relaxation = 0,
  poisson = DEFAULT_POISSON,
  thicknessNm = 40,
  mosaicMaxDeg = DEFAULT_MOSAIC_MAX_DEG,
  gradient = 0,
): FilmStack {
  return validateStack({
    kind: "stack",
    name: "PbTiO₃ / SrTiO₃ (001)",
    layers: [
      {
        id: "PTO",
        name: "PTO",
        source: { builtin: "PTO" },
        normal: [0, 0, 1],
        incident: [1, 0, 0],
        thicknessNm,
        strain: {
          relaxation,
          poisson,
          mosaicMaxDeg,
          ...(gradient > 0 ? { gradient } : {}),
        },
      },
      {
        id: "STO",
        name: "STO",
        source: { builtin: "STO" },
        normal: [0, 0, 1],
        incident: [1, 0, 0],
        thicknessNm: null,
      },
    ],
  });
}
export function withLayerStrain(
  stack: FilmStack,
  layerId: string,
  patch: Partial<LayerStrain>,
): FilmStack {
  return validateStack({
    ...stack,
    layers: stack.layers.map((layer) => {
      if (layer.id !== layerId) return layer;
      const base: LayerStrain = layer.strain ?? {
        relaxation: 0,
        poisson: DEFAULT_POISSON,
        mosaicMaxDeg: DEFAULT_MOSAIC_MAX_DEG,
      };
      return {
        ...layer,
        strain: { ...base, ...patch },
      };
    }),
  });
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
interface CompiledLayerGrade {
  basisBottom: Vec[];
  basisTop: Vec[];
  rBottom: number;
  rTop: number;
  mosaicMaxRad: number;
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
  mosaicRad: number;
  relaxation: number;
  grade?: CompiledLayerGrade;
  strainMetrics?: LayerStrainMetrics;
  factor: (hkl: Vec, q: Vec) => number;
}
function combineVec(vectors: Vec[], coeffs: Vec): Vec {
  return add(
    add(scale(vectors[0], coeffs[0]), scale(vectors[1], coeffs[1])),
    scale(vectors[2], coeffs[2]),
  );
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
    electronDensity: { STO: 84, SRO: 106, LCO: 138, PTO: 128, Si: 112 }[key] / crystal.volume,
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
  const resolveCrystal = (source: FilmLayer["source"]): CifCrystal => {
    if ("cif" in source) {
      const text = source.cif;
      const hit = cells.get(text) ?? parseCrystalCif(text);
      cells.set(text, hit);
      return hit;
    }
    return builtinCell(source.builtin);
  };
  const substrateLayer = stack.layers[stack.layers.length - 1];
  const substrateCrystal = resolveCrystal(substrateLayer.source);
  const substrateInPlaneA = Math.hypot(...combineVec(substrateCrystal.direct, substrateLayer.incident));

  let candidateCount = 0,
    atomTerms = 0;
  const layers = stack.layers.map((layer) => {
    const builtin = "builtin" in layer.source ? layer.source.builtin : undefined;
    const crystal = resolveCrystal(layer.source);
    let basis = orientedBasis(crystal, layer.normal, layer.incident);
    let volume = crystal.volume;
    let density = crystal.electronDensity;
    let mosaicRad = 0;
    let relaxation = 0;
    let grade: CompiledLayerGrade | undefined;
    let strainMetrics: LayerStrainMetrics | undefined;
    let scaleBound = 1;
    if (layer.strain) {
      const bulkInPlaneA = Math.hypot(...combineVec(crystal.direct, layer.incident));
      const bulkOutOfPlaneA = tau / Math.hypot(...combineVec(crystal.reciprocal, layer.normal));
      const misfit =
        layer.strain.misfit ?? (substrateInPlaneA - bulkInPlaneA) / bulkInPlaneA;
      const rTop = layer.strain.relaxation;
      const gradient = layer.strain.gradient ?? 0;
      const rBottom = rTop * (1 - gradient);
      const rMid = (rBottom + rTop) / 2;
      relaxation = rMid;
      const poisson = layer.strain.poisson;
      const scalesAt = (rVal: number) => {
        const epsPar = (1 - rVal) * misfit;
        const epsPerp = -((2 * poisson) / (1 - poisson)) * epsPar;
        const sPar = 1 + epsPar;
        const sPerp = 1 + epsPerp;
        if (!(sPar > 0.5 && sPar < 2 && sPerp > 0.5 && sPerp < 2)) {
          throw Error("格子歪み量が有効範囲を超えています。ミスマッチまたはポアソン比を確認してください。");
        }
        return { epsPar, epsPerp, sPar, sPerp };
      };
      const bot = scalesAt(rBottom);
      const mid = scalesAt(rMid);
      const top = scalesAt(rTop);
      const unstrainedBasis = basis;
      const scaleBasis = (sPar: number, sPerp: number) =>
        unstrainedBasis.map(([x, y, z]) => [x / sPar, y / sPar, z / sPerp]) as [Vec, Vec, Vec];
      basis = scaleBasis(mid.sPar, mid.sPerp);
      const volScale = mid.sPar * mid.sPar * mid.sPerp;
      volume = crystal.volume * volScale;
      density = crystal.electronDensity / volScale;
      scaleBound = Math.max(1, bot.sPar, bot.sPerp, top.sPar, top.sPerp);
      const mosaicMaxDeg = layer.strain.mosaicMaxDeg ?? DEFAULT_MOSAIC_MAX_DEG;
      const mosaicMaxRad = (mosaicMaxDeg / 2.355) * (Math.PI / 180);
      const mosaicFwhmDeg = mosaicMaxDeg * rTop;
      mosaicRad = mosaicMaxRad * rTop;
      if (gradient > 1e-6 && rTop - rBottom > 1e-6 && Math.abs(misfit) > 1e-6) {
        grade = {
          basisBottom: scaleBasis(bot.sPar, bot.sPerp),
          basisTop: scaleBasis(top.sPar, top.sPerp),
          rBottom,
          rTop,
          mosaicMaxRad,
        };
      }
      strainMetrics = {
        layerId: layer.id,
        layerName: layer.name,
        relaxation: rTop,
        gradient,
        relaxationBottom: rBottom,
        relaxationTop: rTop,
        poisson,
        mosaicMaxDeg,
        mosaicFwhmDeg,
        misfit,
        inPlaneStrain: top.epsPar,
        outOfPlaneStrain: top.epsPerp,
        substrateInPlaneA,
        bulkInPlaneA,
        inPlaneA: bulkInPlaneA * top.sPar,
        inPlaneABottom: bulkInPlaneA * bot.sPar,
        inPlaneATop: bulkInPlaneA * top.sPar,
        bulkOutOfPlaneA,
        outOfPlaneA: bulkOutOfPlaneA * top.sPerp,
        outOfPlaneABottom: bulkOutOfPlaneA * bot.sPerp,
        outOfPlaneATop: bulkOutOfPlaneA * top.sPerp,
      };
    }
    const limits = crystal.direct.map((v) =>
      Math.floor((catalogRadius * Math.hypot(...v) * scaleBound) / tau + 1e-9),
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
      volume,
      thickness: layer.thicknessNm ?? 0,
      domains,
      density,
      absorption: builtin
        ? { STO: 200000, SRO: 100000, LCO: 150000, PTO: 60000, Si: 650000 }[builtin]
        : Infinity,
      mosaicRad,
      relaxation,
      ...(grade ? { grade } : {}),
      strainMetrics,
      factor: (hkl: Vec, q: Vec) =>
        builtin
          ? builtinFactor(crystals[builtin], hkl, q)
          : cifStructureFactor(crystal, hkl, q).squared,
    };
  });
  compiled.set(stack, layers);
  return layers;
}
export function layerStrainMetrics(sample: Sample, layerId?: string): LayerStrainMetrics | undefined {
  const layers = compiledLayers(sample);
  const target = layerId
    ? layers.find((l) => l.phase === layerId)
    : layers.find((l) => l.strainMetrics);
  return target?.strainMetrics;
}
export function hasStrainedLayer(sample: Sample): boolean {
  return compiledLayers(sample).some((l) => l.strainMetrics !== undefined);
}
export function strainLabel(sample: Sample): string {
  const m = layerStrainMetrics(sample);
  if (!m) return "";
  const rPct = Math.round(m.relaxation * 100);
  const gPct = Math.round(m.gradient * 100);
  return gPct > 0 && rPct > 0 ? `R=${rPct}% · 勾配${gPct}%` : `R=${rPct}%`;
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
    let strain: LayerStrain | undefined;
    if ("strain" in row && row.strain !== undefined) {
      if (t === null) throw Error("基板層には格子歪み・緩和を設定できません。");
      const raw = row.strain as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw Error("格子歪み・緩和の設定を確認してください。");
      const r = raw.relaxation;
      const p = raw.poisson;
      if (typeof r !== "number" || !Number.isFinite(r) || r < 0 || r > 1)
        throw Error("緩和率 R は 0 ～ 1（0 ～ 100%）で指定してください。");
      if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 0.49)
        throw Error("ポアソン比 ν は 0 ～ 0.49 の範囲で指定してください。");
      const m = raw.misfit;
      if (m !== undefined && (typeof m !== "number" || !Number.isFinite(m) || m < -0.25 || m > 0.25))
        throw Error("格子ミスマッチは -25% ～ +25% の範囲で指定してください。");
      const mosaic = raw.mosaicMaxDeg;
      if (
        mosaic !== undefined &&
        (typeof mosaic !== "number" || !Number.isFinite(mosaic) || mosaic < 0 || mosaic > 5)
      )
        throw Error("緩和モザイク幅は 0 ～ 5° の範囲で指定してください。");
      const grad = raw.gradient;
      if (
        grad !== undefined &&
        (typeof grad !== "number" || !Number.isFinite(grad) || grad < 0 || grad > 1)
      )
        throw Error("緩和勾配は 0 ～ 1（0 ～ 100%）の範囲で指定してください。");
      strain = {
        relaxation: r,
        poisson: p,
        ...(m !== undefined ? { misfit: m } : {}),
        ...(mosaic !== undefined ? { mosaicMaxDeg: mosaic } : {}),
        ...(grad !== undefined ? { gradient: grad } : {}),
      };
    }
    return {
      id: row.id,
      name: row.name.trim(),
      source,
      normal: indexTriplet(row.normal),
      incident: indexTriplet(row.incident),
      thicknessNm: t as number | null,
      ...(strain ? { strain } : {}),
    };
  });
  const stack: FilmStack = { kind: "stack", name: value.name.trim(), layers };
  compiledLayers(stack);
  // Measurement history and cached reciprocal-space indexes share this snapshot.
  for (const layer of layers) {
    Object.freeze(layer.normal);
    Object.freeze(layer.incident);
    Object.freeze(layer.source);
    if (layer.strain) Object.freeze(layer.strain);
    Object.freeze(layer);
  }
  Object.freeze(layers);
  return Object.freeze(stack);
}
