import { builtinFactor, crystals } from "./builtin-crystals.ts";
import { cifStructureFactor, orientedBasis, parseCrystalCif, type CifCrystal } from "./cif.ts";
import { add, cross, dot, rad, rotX, rotY, rotZ, scale, unit, type Vec } from "./geometry.ts";

export type BuiltinPhase = "STO" | "SRO" | "LCO" | "PTO" | "PTO_TET" | "Si";
export const DEFAULT_POISSON = 0.3;
export const DEFAULT_MOSAIC_MAX_DEG = 0.35;
/** Upper bound of orientation domains per layer (protects the reflection catalog size). */
export const MAX_LAYER_DOMAINS = 8;
/** Largest accepted |tilt| (deg) about laboratory X or Y for one orientation domain. */
export const MAX_DOMAIN_TILT_DEG = 45;
export const MAX_DOMAIN_LABEL_LENGTH = 40;

/**
 * One orientation domain (variant) coexisting inside a single film layer.
 * Domains scatter incoherently: each contributes intensity in proportion to its volume fraction.
 */
export interface OrientationDomain {
  /** Plane (hkl) of this domain that lies parallel to the sample surface (+Z). */
  normal: Vec;
  /** In-plane direct-lattice direction [uvw] of this domain along laboratory +X (hu + kv + lw = 0). */
  incident: Vec;
  /** Relative volume fraction (positive, finite). validateStack normalizes a layer's fractions to sum to 1. */
  fraction: number;
  /** Optional short name shown in tooltips and reflection lists (default D1, D2, …). */
  label?: string;
  /** Extra rigid rotation about the sample normal +Z (deg), applied before the tilts. */
  azimuthDeg?: number;
  /** Out-of-plane tilt (twin / domain tilt) about laboratory X (deg). */
  tiltXDeg?: number;
  /** Out-of-plane tilt (twin / domain tilt) about laboratory Y (deg), applied after tiltXDeg. */
  tiltYDeg?: number;
}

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
  /** Surface-normal (hkl) of the layer; mirrors domains[0].normal when domains are present. */
  normal: Vec;
  /** In-plane incident direction [uvw]; mirrors domains[0].incident when domains are present. */
  incident: Vec;
  thicknessNm: number | null;
  /** Set to false to temporarily exclude this film layer from diffraction, reflectivity and maps. */
  enabled?: boolean;
  strain?: LayerStrain;
  /**
   * Optional orientation domains mixed inside this layer. When present it lists every domain
   * (the first one is the primary orientation) and the fractions sum to 1 after validation.
   * Omitted for an ordinary single-orientation layer.
   */
  domains?: OrientationDomain[];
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
  if (key === "PTO" || key === "PTO_TET") return { normal: [0, 0, 1], incident: [1, 0, 0] };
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
export function ptoCaStack(thicknessNm = 40): FilmStack {
  return validateStack({
    kind: "stack",
    name: "PbTiO₃ / SrTiO₃ (001) c/a ドメイン",
    layers: [
      {
        id: "PTO",
        name: "PTO",
        source: { builtin: "PTO_TET" },
        normal: [0, 0, 1],
        incident: [1, 0, 0],
        thicknessNm,
        domains: caDomainSet({ builtin: "PTO_TET" }),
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
export function withLayerEnabled(
  sample: Sample,
  layerId: string,
  enabled: boolean,
): FilmStack {
  const stack = asStack(sample);
  const found = stack.layers.some((l) => l.id === layerId);
  if (!found) throw Error("指定した層が見つかりません。");
  return validateStack({
    ...stack,
    layers: stack.layers.map((layer) => {
      if (layer.id !== layerId) return layer;
      const { enabled: _, ...rest } = layer;
      return enabled ? rest : { ...rest, enabled: false };
    }),
  });
}
/** Non-substrate film layers of a sample with their current temporary enabled state. */
export function sampleFilmLayers(
  sample: Sample,
): { id: string; name: string; enabled: boolean }[] {
  return asStack(sample)
    .layers.filter((l) => l.thicknessNm !== null)
    .map((l) => ({ id: l.id, name: l.name, enabled: l.enabled !== false }));
}
export function samplePhases(sample: Sample): string[] {
  // Keep the default phase selection of existing film and silicon sessions.
  if (sample === "film") return ["STO", "SRO", "LCO"];
  return asStack(sample)
    .layers.filter((l) => l.enabled !== false)
    .map((l) => l.id);
}
export function phaseName(sample: Sample, id: string) {
  return asStack(sample).layers.find((l) => l.id === id)?.name ?? id;
}
/** Number of declared orientation domains of a layer (1 for an ordinary layer or a preset phase). */
export function phaseDomainCount(sample: Sample, id: string) {
  return asStack(sample).layers.find((l) => l.id === id)?.domains?.length ?? 1;
}
/** Metadata of declared orientation domains for a multi-domain layer (empty for single-domain layers). */
export function phaseDomainInfos(
  sample: Sample,
  id: string,
): { index: number; label: string; fraction: number }[] {
  const layer = asStack(sample).layers.find((l) => l.id === id);
  if (!layer?.domains?.length || layer.domains.length < 2) return [];
  const weights = normalizedWeights(layer.domains);
  return layer.domains.map((d, index) => ({
    index,
    label: domainLabel(d, index),
    fraction: weights[index],
  }));
}
interface CompiledLayerGrade {
  basisBottom: Vec[];
  basisTop: Vec[];
  rBottom: number;
  rTop: number;
  mosaicMaxRad: number;
}
/** One orientation domain of a compiled layer, already strained and rotated into the sample frame. */
export interface CompiledDomain {
  index: number;
  /** Display label; only set for layers that declare explicit `domains`. */
  label?: string;
  /** Normalized volume fraction (1 for a single-orientation layer). */
  weight: number;
  basis: Vec[];
  volume: number;
  /** Electron density of the (strained) domain cell (e⁻/Å³). */
  density: number;
  /** Index of the domain group sharing the same strained metric (|Q| per hkl), for structure-factor reuse. */
  metric: number;
  grade?: CompiledLayerGrade;
  strainMetrics?: LayerStrainMetrics;
}
interface CompiledLayer {
  phase: string;
  /** Primary (first) domain basis, kept for single-orientation callers. */
  basis: Vec[];
  limits: Vec;
  volume: number;
  thickness: number;
  /** Built-in equal-weight 90° rotational twin variants (SRO, LCO) applied to every domain. */
  variants: number;
  density: number;
  absorption: number;
  mosaicRad: number;
  relaxation: number;
  grade?: CompiledLayerGrade;
  strainMetrics?: LayerStrainMetrics;
  domains: CompiledDomain[];
  metricCount: number;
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
    electronDensity: { STO: 84, SRO: 106, LCO: 138, PTO: 128, PTO_TET: 128, Si: 112 }[key] / crystal.volume,
    atoms: crystal.atoms.map(([element, x, y, z]) => ({
      element,
      frac: [x, y, z],
      occupancy: 1,
      bIso: 0.35,
    })),
  };
}
function sourceCrystal(source: FilmLayer["source"], cells?: Map<string, CifCrystal>): CifCrystal {
  if ("cif" in source) {
    const text = source.cif;
    const hit = cells?.get(text) ?? parseCrystalCif(text);
    cells?.set(text, hit);
    return hit;
  }
  return builtinCell(source.builtin);
}
/** Orientation domains of a layer; a plain layer is one implicit domain with fraction 1. */
export function layerDomains(layer: Pick<FilmLayer, "normal" | "incident" | "domains">): OrientationDomain[] {
  return layer.domains?.length
    ? layer.domains
    : [{ normal: layer.normal, incident: layer.incident, fraction: 1 }];
}
/** Display label of domain `index` (user label, otherwise D1, D2, …). */
export function domainLabel(domain: Pick<OrientationDomain, "label"> | undefined, index: number) {
  return domain?.label?.trim() || `D${index + 1}`;
}
function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a;
}
function primitiveTriplet([a, b, c]: Vec): Vec {
  const g = gcd(gcd(a, b), c) || 1;
  return [a / g, b / g, c / g];
}
function reciprocalMetricKey(basis: readonly Vec[]): string {
  return [
    dot(basis[0], basis[0]),
    dot(basis[1], basis[1]),
    dot(basis[2], basis[2]),
    dot(basis[0], basis[1]),
    dot(basis[0], basis[2]),
    dot(basis[1], basis[2]),
  ]
    .map((v) => Math.round(v * 1e9))
    .join(",");
}
/** Smallest integer triplet parallel to fractional coordinates `f`, if one exists with |index| ≤ maxIndex. */
function integerDirection(f: Vec, maxIndex = 12): Vec | undefined {
  const largest = Math.max(...f.map(Math.abs));
  if (!(largest > 1e-12)) return undefined;
  for (let m = 1; m <= maxIndex; m++) {
    const k = m / largest;
    const candidate = f.map((x) => Math.round(x * k)) as Vec;
    if (candidate.every((n) => n === 0)) continue;
    if (f.every((x, i) => Math.abs(x * k - candidate[i]) < 1e-6 * m)) {
      const g = gcd(gcd(candidate[0], candidate[1]), candidate[2]) || 1;
      return candidate.map((n) => (n / g === 0 ? 0 : n / g)) as Vec;
    }
  }
  return undefined;
}
/**
 * A copy of `domain` rotated by 90° about the sample normal. Uses an integer in-plane
 * direction [uvw] when the lattice provides one (e.g. cubic [100] → [010]); otherwise
 * keeps the indices and adds −90° to the domain azimuth. Fraction and label are left to the caller.
 */
export function quarterTurnDomain(
  source: FilmLayer["source"],
  domain: Pick<OrientationDomain, "normal" | "incident" | "azimuthDeg">,
): Omit<OrientationDomain, "fraction"> {
  const crystal = sourceCrystal(source);
  orientedBasis(crystal, domain.normal, domain.incident); // validates hkl ⟂ uvw
  const ez = unit(combineVec(crystal.reciprocal, domain.normal));
  const ex = unit(combineVec(crystal.direct, domain.incident));
  // The crystal direction now along +Y moves to +X: a −90° rigid rotation about +Z.
  const ey = cross(ez, ex);
  const fractional = crystal.reciprocal.map((r) => dot(ey, r) / tau) as Vec;
  const incident = integerDirection(fractional);
  if (incident)
    return {
      normal: [...domain.normal] as Vec,
      incident,
      ...(domain.azimuthDeg ? { azimuthDeg: domain.azimuthDeg } : {}),
    };
  const azimuth = (((domain.azimuthDeg ?? 0) - 90 + 540) % 360) - 180;
  return {
    normal: [...domain.normal] as Vec,
    incident: [...domain.incident] as Vec,
    ...(azimuth ? { azimuthDeg: azimuth } : {}),
  };
}
/** Bulk twin tilt θ = 2·arctan(c/a) − 90° (deg) of (101)-twinned tetragonal c/a domains; 0 for cubic cells. */
export function caTwinTiltDeg(source: FilmLayer["source"]): number {
  const crystal = sourceCrystal(source);
  const a = Math.hypot(...crystal.direct[0]);
  const c = Math.hypot(...crystal.direct[2]);
  const theta = (2 * Math.atan(c / a)) / rad - 90;
  const rounded = Math.round(theta * 1000) / 1000;
  return Math.abs(rounded) < 1e-3 ? 0 : Math.max(-MAX_DOMAIN_TILT_DEG, Math.min(MAX_DOMAIN_TILT_DEG, rounded));
}
/**
 * Perovskite / PbTiO₃-type c/a polydomain set: c (001)[100] plus in-plane-polarized
 * a1 (100)[001] (c ∥ X) and a2 (010)[100] (c ∥ Y). For tetragonal cells (c ≠ a),
 * includes symmetric ±twin variants (a1+, a1− tilted about Y in Qx–Qz, and a2+, a2−
 * tilted about X in Qy–Qz) matching coherent {101} 90° domain walls.
 */
export function caDomainSet(
  source: FilmLayer["source"],
  fractions: [number, number, number] = [0.6, 0.2, 0.2],
): OrientationDomain[] {
  const tilt = caTwinTiltDeg(source);
  if (!tilt) {
    return [
      { normal: [0, 0, 1], incident: [1, 0, 0], fraction: fractions[0], label: "c" },
      { normal: [1, 0, 0], incident: [0, 0, 1], fraction: fractions[1], label: "a1" },
      { normal: [0, 1, 0], incident: [1, 0, 0], fraction: fractions[2], label: "a2" },
    ];
  }
  return [
    { normal: [0, 0, 1], incident: [1, 0, 0], fraction: fractions[0], label: "c" },
    { normal: [1, 0, 0], incident: [0, 0, 1], fraction: fractions[1] / 2, label: "a1+", tiltYDeg: tilt },
    { normal: [1, 0, 0], incident: [0, 0, 1], fraction: fractions[1] / 2, label: "a1-", tiltYDeg: -tilt },
    { normal: [0, 1, 0], incident: [1, 0, 0], fraction: fractions[2] / 2, label: "a2+", tiltXDeg: tilt },
    { normal: [0, 1, 0], incident: [1, 0, 0], fraction: fractions[2] / 2, label: "a2-", tiltXDeg: -tilt },
  ];
}
function domainRotated(v: Vec, d: OrientationDomain): Vec {
  let out = v;
  if (d.azimuthDeg) out = rotZ(out, d.azimuthDeg);
  if (d.tiltXDeg) out = rotX(out, d.tiltXDeg);
  if (d.tiltYDeg) out = rotY(out, d.tiltYDeg);
  return out;
}
function hasDomainRotation(d: OrientationDomain) {
  return Boolean(d.azimuthDeg || d.tiltXDeg || d.tiltYDeg);
}
function normalizedWeights(domains: readonly OrientationDomain[]) {
  const total = domains.reduce((s, d) => s + d.fraction, 0);
  if (domains.length === 1) return [1];
  if (!(total > 0) || !Number.isFinite(total))
    throw Error("配向ドメインの体積分率には正の有限な値を指定してください。");
  return domains.map((d) => d.fraction / total);
}
const compiled = new WeakMap<FilmStack, CompiledLayer[]>();
export function compiledLayers(sample: Sample) {
  const stack = asStack(sample);
  const known = compiled.get(stack);
  if (known) return known;
  const cells = new Map<string, CifCrystal>();
  const substrateLayer = stack.layers[stack.layers.length - 1];
  const substrateCrystal = sourceCrystal(substrateLayer.source, cells);
  const substrateInPlaneA = Math.hypot(
    ...combineVec(substrateCrystal.direct, primitiveTriplet(substrateLayer.incident)),
  );

  let candidateCount = 0,
    atomTerms = 0;
  const activeLayers = stack.layers.filter((layer) => layer.enabled !== false);
  const layers = activeLayers.map((layer): CompiledLayer => {
    const builtin = "builtin" in layer.source ? layer.source.builtin : undefined;
    const crystal = sourceCrystal(layer.source, cells);
    const declared = layer.domains?.length ? layer.domains : undefined;
    const domainList = layerDomains(layer);
    if (domainList.length > MAX_LAYER_DOMAINS)
      throw Error(`1つの層に設定できる配向ドメインは ${MAX_LAYER_DOMAINS} 個までです。`);
    const weights = normalizedWeights(domainList);
    let mosaicRad = 0;
    let relaxation = 0;
    let scaleBound = 1;
    const metricKeys: string[] = [];
    const domains = domainList.map((d, index): CompiledDomain => {
      let basis: Vec[] = orientedBasis(crystal, d.normal, d.incident);
      let volume = crystal.volume;
      let density = crystal.electronDensity;
      let grade: CompiledLayerGrade | undefined;
      let strainMetrics: LayerStrainMetrics | undefined;
      let metricKey = "unstrained";
      if (layer.strain) {
        // Biaxial strain is imposed in the sample frame of each domain: its own primitive
        // in-plane spacing along [uvw] and plane spacing of (hkl) set the coherent misfit.
        const bulkInPlaneA = Math.hypot(
          ...combineVec(crystal.direct, primitiveTriplet(d.incident)),
        );
        const bulkOutOfPlaneA =
          tau / Math.hypot(...combineVec(crystal.reciprocal, primitiveTriplet(d.normal)));
        const misfit = layer.strain.misfit ?? (substrateInPlaneA - bulkInPlaneA) / bulkInPlaneA;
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
        metricKey = reciprocalMetricKey(basis);
        scaleBound = Math.max(scaleBound, bot.sPar, bot.sPerp, top.sPar, top.sPerp);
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
      if (hasDomainRotation(d)) {
        // Rigid rotation of the (strained) domain lattice: azimuth about +Z, then tilts about X and Y.
        basis = basis.map((v) => domainRotated(v, d));
        if (grade)
          grade = {
            ...grade,
            basisBottom: grade.basisBottom.map((v) => domainRotated(v, d)),
            basisTop: grade.basisTop.map((v) => domainRotated(v, d)),
          };
      }
      let metric = metricKeys.indexOf(metricKey);
      if (metric < 0) metric = metricKeys.push(metricKey) - 1;
      return {
        index,
        ...(declared ? { label: domainLabel(declared[index], index) } : {}),
        weight: weights[index],
        basis,
        volume,
        density,
        metric,
        ...(grade ? { grade } : {}),
        ...(strainMetrics ? { strainMetrics } : {}),
      };
    });
    const primary = domains[0];
    const limits = crystal.direct.map((v) =>
      Math.floor((catalogRadius * Math.hypot(...v) * scaleBound) / tau + 1e-9),
    ) as Vec;
    const box = limits.reduce((n, m) => n * (2 * m + 1), 1);
    const variants = builtin ? crystals[builtin].domains : 1;
    candidateCount += box * variants * domains.length;
    atomTerms += box * crystal.atoms.length * metricKeys.length;
    if (candidateCount > 250000 || atomTerms > 20000000)
      throw Error(
        "この積層の反射候補数または原子数がブラウザーの計算上限を超えます。より小さい単位胞または少ない配向ドメインを使用してください。",
      );
    // Electron density for specular reflectivity: volume-fraction weighted over domains.
    const density =
      domains.length === 1
        ? primary.density
        : domains.reduce((sum, dom) => sum + dom.weight * dom.density, 0);
    return {
      phase: layer.id,
      basis: primary.basis,
      limits,
      volume: primary.volume,
      thickness: layer.thicknessNm ?? 0,
      variants,
      density,
      absorption: builtin
        ? { STO: 200000, SRO: 100000, LCO: 150000, PTO: 60000, PTO_TET: 60000, Si: 650000 }[builtin]
        : Infinity,
      mosaicRad,
      relaxation,
      ...(primary.grade ? { grade: primary.grade } : {}),
      strainMetrics: primary.strainMetrics,
      domains,
      metricCount: metricKeys.length,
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
const sameVec = (a: Vec, b: Vec) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
function optionalAngle(raw: Record<string, unknown>, key: string, limit: number, what: string) {
  const v = raw[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > limit)
    throw Error(`${what}は -${limit}° ～ +${limit}° の範囲で指定してください。`);
  return v === 0 ? undefined : v;
}
function validateDomains(value: unknown, layerName: string): OrientationDomain[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_LAYER_DOMAINS)
    throw Error(`層「${layerName}」の配向ドメインは 1 ～ ${MAX_LAYER_DOMAINS} 個で指定してください。`);
  const parsed = value.map((entry, j): OrientationDomain => {
    const where = `層「${layerName}」のドメイン ${j + 1}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw Error(`${where}の設定を確認してください。`);
    const raw = entry as Record<string, unknown>;
    let normal: Vec, incident: Vec;
    try {
      normal = indexTriplet(raw.normal);
      incident = indexTriplet(raw.incident);
    } catch {
      throw Error(`${where}の面法線 (hkl) と入射方向 [uvw] にはゼロベクトル以外の整数3成分を指定してください。`);
    }
    if (dot(normal, incident) !== 0)
      throw Error(`${where}の入射方向 [uvw] は面 (hkl) 内の方向（hu+kv+lw=0）を選んでください。`);
    if (raw.fraction !== undefined && raw.weight !== undefined)
      throw Error(`${where}には fraction と weight のどちらか一方だけを指定してください。`);
    const fraction = raw.fraction ?? raw.weight;
    if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0 || fraction > 1e6)
      throw Error(`${where}の体積分率には正の有限な値を指定してください。`);
    const label = raw.label;
    if (label !== undefined && (typeof label !== "string" || label.trim().length > MAX_DOMAIN_LABEL_LENGTH))
      throw Error(`${where}のラベルは ${MAX_DOMAIN_LABEL_LENGTH} 文字以内の文字列で指定してください。`);
    const azimuthDeg = optionalAngle(raw, "azimuthDeg", 360, `${where}の面内回転`);
    const tiltXDeg = optionalAngle(raw, "tiltXDeg", MAX_DOMAIN_TILT_DEG, `${where}のあおり X`);
    const tiltYDeg = optionalAngle(raw, "tiltYDeg", MAX_DOMAIN_TILT_DEG, `${where}のあおり Y`);
    return {
      normal,
      incident,
      fraction,
      ...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}),
      ...(azimuthDeg !== undefined ? { azimuthDeg } : {}),
      ...(tiltXDeg !== undefined ? { tiltXDeg } : {}),
      ...(tiltYDeg !== undefined ? { tiltYDeg } : {}),
    };
  });
  // Normalize volume fractions to sum to 1 (kept as-is when already normalized, so re-validation is stable).
  const total = parsed.reduce((sum, d) => sum + d.fraction, 0);
  if (Math.abs(total - 1) > 1e-12) for (const d of parsed) d.fraction /= total;
  return parsed;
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
      (!("domains" in row && row.domains !== undefined) && (!("normal" in row) || !("incident" in row))) ||
      !("thicknessNm" in row)
    )
      throw Error("層の識別子・名称・方位・材料を確認してください。");
    ids.add(row.id);
    const domains =
      "domains" in row && row.domains !== undefined
        ? validateDomains(row.domains, row.name.trim())
        : undefined;
    // With domains, the layer orientation may be omitted and then mirrors the first domain.
    const orientationOf = (key: "normal" | "incident"): Vec =>
      domains && (!(key in row) || (row as Record<string, unknown>)[key] === undefined)
        ? domains[0][key]
        : indexTriplet((row as Record<string, unknown>)[key]);
    const normal = orientationOf("normal");
    const incident = orientationOf("incident");
    if (domains && (!sameVec(normal, domains[0].normal) || !sameVec(incident, domains[0].incident)))
      throw Error(
        `層「${row.name.trim()}」の面法線・入射方向は 1 番目の配向ドメインと一致させてください。`,
      );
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
    let enabled: false | undefined;
    if ("enabled" in row && row.enabled !== undefined) {
      if (typeof row.enabled !== "boolean")
        throw Error("層の有効状態には真偽値を指定してください。");
      if (row.enabled === false) {
        if (t === null) throw Error("基板層は無効化できません。");
        enabled = false;
      }
    }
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
      normal,
      incident,
      thicknessNm: t as number | null,
      ...(enabled === false ? { enabled: false } : {}),
      ...(strain ? { strain } : {}),
      ...(domains ? { domains } : {}),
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
    if (layer.domains) {
      for (const d of layer.domains) {
        Object.freeze(d.normal);
        Object.freeze(d.incident);
        Object.freeze(d);
      }
      Object.freeze(layer.domains);
    }
    Object.freeze(layer);
  }
  Object.freeze(layers);
  return Object.freeze(stack);
}
