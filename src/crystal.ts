import { add, cross, dot, rad, rotZ, scale, type Vec } from "./geometry.ts";
import { crystals } from "./builtin-crystals.ts";
import {
  compiledLayers,
  catalogRadius,
  type BuiltinPhase,
  type Sample,
  type FilmStack,
} from "./stack.ts";
export { crystals };
export type { Sample };
export type Phase = string;

function domainOf(phase: string, sample: Exclude<Sample, string>, domain: number) {
  const row = compiledLayers(sample).find((l) => l.phase === phase);
  if (!row) throw Error("指定した結晶相はこの試料にありません。");
  const entry = row.domains[domain];
  if (!entry) throw Error("指定した配向ドメインはこの層にありません。");
  return { row, entry };
}
function basisFor(phase: string, sample?: Sample, domain = 0) {
  if (sample && typeof sample === "object") return domainOf(phase, sample, domain).entry.basis;
  if (!Object.hasOwn(crystals, phase)) throw Error("結晶相が見つかりません。");
  if (domain !== 0) throw Error("指定した配向ドメインはこの層にありません。");
  return crystals[phase as BuiltinPhase].basis;
}
/** Reciprocal vector of (hkl) in the sample frame; `domain` selects an orientation domain (default: primary). */
export function reciprocalVector(phase: Phase, hkl: Vec, sample?: Sample, domain = 0): Vec {
  const [u, v, w] = basisFor(phase, sample, domain);
  return add(add(scale(u, hkl[0]), scale(v, hkl[1])), scale(w, hkl[2]));
}
export function hklAt(phase: Phase, q: Vec, sample?: Sample, domain = 0): Vec {
  const [u, v, w] = basisFor(phase, sample, domain);
  const det = dot(u, cross(v, w));
  return scale([dot(q, cross(v, w)), dot(q, cross(w, u)), dot(q, cross(u, v))], 1 / det);
}
export function reflectionInfo(sample: Sample, phase: Phase, hkl: Vec, domain = 0) {
  if (!hkl.every(Number.isSafeInteger) || hkl.every((i) => i === 0))
    throw Error("hkl はゼロベクトル以外の整数で指定してください。");
  const layer = compiledLayers(sample).find((l) => l.phase === phase);
  if (!layer) throw Error("指定した結晶相はこの試料にありません。");
  if (!layer.domains[domain]) throw Error("指定した配向ドメインはこの層にありません。");
  const q = reciprocalVector(phase, hkl, sample, domain);
  return { d: (2 * Math.PI) / Math.hypot(...q), fSquared: layer.factor(hkl, q) };
}
export interface ReflectionGrade {
  qBottom: Vec;
  qTop: Vec;
  rBottom: number;
  rTop: number;
  mosaicMaxRad: number;
}
export interface Reflection {
  phase: Phase;
  hkl: Vec;
  q: Vec;
  amplitude: number;
  fSquared: number;
  thickness: number;
  mosaicRad: number;
  relaxation: number;
  grade?: ReflectionGrade;
  /** Orientation-domain index within the layer; present only for layers that declare domains. */
  domain?: number;
  /** Orientation-domain display label (e.g. "c", "a1", "D2"); present with `domain`. */
  domainLabel?: string;
  /** Normalized volume fraction of that domain; present with `domain`. */
  domainFraction?: number;
}
function combine(basis: Vec[], hkl: Vec): Vec {
  return add(add(scale(basis[0], hkl[0]), scale(basis[1], hkl[1])), scale(basis[2], hkl[2]));
}
const presetCatalogs = new Map<string, Reflection[]>();
const stackCatalogs = new WeakMap<FilmStack, Reflection[]>();
export function reflections(sample: Sample) {
  const cached =
    typeof sample === "string" ? presetCatalogs.get(sample) : stackCatalogs.get(sample);
  if (cached) return cached;
  const points: Reflection[] = [];
  for (const cr of compiledLayers(sample)) {
    const [mh, mk, ml] = cr.limits;
    const thicknessScale = cr.thickness ? (cr.thickness * 10) ** 2 : 350000;
    const f2ByMetric = new Array<number | undefined>(cr.metricCount);
    for (let h = -mh; h <= mh; h++)
      for (let k = -mk; k <= mk; k++)
        for (let l = -ml; l <= ml; l++) {
          const hkl: Vec = [h, k, l];
          f2ByMetric.fill(undefined);
          for (const dom of cr.domains) {
            const [u, v, w] = dom.basis;
            const q = add(add(scale(u, h), scale(v, k)), scale(w, l));
            const len = Math.hypot(...q);
            if (len < 0.001 || len > catalogRadius) continue;
            // Domains sharing a strained metric share |Q| and hence |F|²; rigid rotations do not change it.
            let f2 = f2ByMetric[dom.metric];
            if (f2 === undefined) f2ByMetric[dom.metric] = f2 = cr.factor(hkl, q);
            if (f2 < 1e-8) continue;
            // Incoherent domain sum: each domain scatters in proportion to its volume fraction.
            const amplitude =
              (((f2 / dom.volume ** 2) * thicknessScale) / cr.variants) * dom.weight;
            const qBotRaw = dom.grade ? combine(dom.grade.basisBottom, hkl) : undefined;
            const qTopRaw = dom.grade ? combine(dom.grade.basisTop, hkl) : undefined;
            const tag =
              dom.label !== undefined
                ? { domain: dom.index, domainLabel: dom.label, domainFraction: dom.weight }
                : {};
            for (let d = 0; d < cr.variants; d++)
              points.push({
                phase: cr.phase,
                hkl,
                q: rotZ(q, 90 * d),
                amplitude,
                fSquared: f2,
                thickness: cr.thickness,
                mosaicRad: cr.mosaicRad,
                relaxation: cr.relaxation,
                ...(dom.grade && qBotRaw && qTopRaw
                  ? {
                      grade: {
                        qBottom: rotZ(qBotRaw, 90 * d),
                        qTop: rotZ(qTopRaw, 90 * d),
                        rBottom: dom.grade.rBottom,
                        rTop: dom.grade.rTop,
                        mosaicMaxRad: dom.grade.mosaicMaxRad,
                      },
                    }
                  : {}),
                ...tag,
              });
          }
        }
  }
  if (typeof sample === "string") presetCatalogs.set(sample, points);
  else stackCatalogs.set(sample, points);
  return points;
}
// Index xy so a scan only sums reflections within its angular resolution.
interface SpatialIndex {
  bins: Map<string, Reflection[]>;
  hasGraded: boolean;
}
const presetIndexes = new Map<string, SpatialIndex>();
const stackIndexes = new WeakMap<FilmStack, SpatialIndex>();
const binSize = 0.1;
export function nearby(sample: Sample, q: Vec, span = 1) {
  let index = typeof sample === "string" ? presetIndexes.get(sample) : stackIndexes.get(sample);
  if (!index) {
    const bins = new Map<string, Reflection[]>();
    let hasGraded = false;
    const addToBin = (bx: number, by: number, r: Reflection) => {
      const key = bx + "," + by;
      let list = bins.get(key);
      if (!list) {
        list = [];
        bins.set(key, list);
      }
      list.push(r);
    };
    for (const r of reflections(sample)) {
      if (r.grade) {
        hasGraded = true;
        const minX = Math.floor(Math.min(r.q[0], r.grade.qBottom[0], r.grade.qTop[0]) / binSize);
        const maxX = Math.floor(Math.max(r.q[0], r.grade.qBottom[0], r.grade.qTop[0]) / binSize);
        const minY = Math.floor(Math.min(r.q[1], r.grade.qBottom[1], r.grade.qTop[1]) / binSize);
        const maxY = Math.floor(Math.max(r.q[1], r.grade.qBottom[1], r.grade.qTop[1]) / binSize);
        for (let bx = minX; bx <= maxX; bx++)
          for (let by = minY; by <= maxY; by++) addToBin(bx, by, r);
      } else {
        addToBin(Math.floor(r.q[0] / binSize), Math.floor(r.q[1] / binSize), r);
      }
    }
    index = { bins, hasGraded };
    if (typeof sample === "string") presetIndexes.set(sample, index);
    else stackIndexes.set(sample, index);
  }
  const ix = Math.floor(q[0] / binSize),
    iy = Math.floor(q[1] / binSize);
  const r = Math.max(1, Math.ceil(span));
  const found: Reflection[] = [];
  const seen = index.hasGraded ? new Set<Reflection>() : undefined;
  for (let x = ix - r; x <= ix + r; x++)
    for (let y = iy - r; y <= iy + r; y++) {
      const bin = index.bins.get(x + "," + y);
      if (!bin) continue;
      if (seen) {
        for (const item of bin) {
          if (!seen.has(item)) {
            seen.add(item);
            found.push(item);
          }
        }
      } else {
        found.push(...bin);
      }
    }
  return found;
}
export function braggAngle(phase: Phase, hkl: Vec, wavelength: number, sample?: Sample) {
  const sine = (Math.hypot(...reciprocalVector(phase, hkl, sample)) * wavelength) / (4 * Math.PI);
  if (sine <= 0 || sine > 1) throw Error("この反射は指定波長の Ewald 球に到達しません。");
  return (2 * Math.asin(sine)) / rad;
}
