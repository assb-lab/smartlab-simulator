import { nearby, reflections, type Reflection, type Sample } from "./crystal.ts";
import { compiledLayers, hasStrainedLayer, phaseDomainCount, phaseName } from "./stack.ts";
import {
  alignedMount,
  asinDeg,
  axes,
  crystalPose,
  flat,
  geometry,
  K_ALPHA1,
  K_ALPHA2,
  rad,
  rotX,
  rotY,
  scale,
  validatePose,
  type Pose,
  type SampleMount,
  type Vec,
} from "./geometry.ts";
import type { ResolutionBroadening, Spectrum } from "./intensity.ts";
import {
  bisectVector,
  detector2DChiWindow,
  detector2DTwoThetaWindow,
  detectorDistanceMm,
  detectorWindowDeg,
  is1DAcquisition,
  is1DOmegaRsm,
  is2DAcquisition,
  is2DRsm,
  isRsmMode,
  planSummary,
  rsm2DPixelDeltaTwoTheta,
  rsmStepBounds,
  scanPoseAt,
  type Plan,
  type ScanPoint,
} from "./scans.ts";

// ki · kf = cos(2θ) cos(2θχ). The smallest product allowed by these two axes
// occurs at (160°, 0°); ω = 80° also satisfies the individual arm limits.
export function qLimit(wavelength: number) {
  return ((4 * Math.PI) / wavelength) * Math.sin((axes.twoTheta.max * rad) / 2);
}

const layerColors = ["#435ea5", "#b8480d", "#00798a", "#874b83", "#394b70", "#946b16", "#377a44"];
const domainPalette = ["#00798a", "#2a7b4f", "#874b83", "#b07a14", "#c24163", "#0f6e99", "#6b5b95"];
const presetColors: Record<string, string> = {
  Si: "#435ea5",
  STO: "#435ea5",
  SRO: "#b8480d",
  PTO: "#b8480d",
  PTO_TET: "#b8480d",
  LCO: "#00798a",
};
export function phaseColor(sample: Sample, id: string) {
  if (Object.hasOwn(presetColors, id)) return presetColors[id];
  if (typeof sample === "string") return layerColors[0];
  const index = sample.layers.findIndex((layer) => layer.id === id);
  return layerColors[Math.max(index, 0) % layerColors.length];
}
/** Distinct color per orientation domain inside a multi-domain layer (domain 0 keeps phaseColor). */
export function domainColor(sample: Sample, id: string, domain?: number) {
  const base = phaseColor(sample, id);
  if (domain === undefined || domain <= 0 || phaseDomainCount(sample, id) <= 1) return base;
  const choices = domainPalette.filter((c) => c !== base);
  return choices[(domain - 1) % choices.length];
}
/**
 * Human-readable reflection name, e.g. "PTO 1 0 3" or "PTO 1 0 3（a1 ドメイン）" for
 * multi-domain layers ("PTO 1 0 3 · a1" when `compact`, for canvas labels).
 */
export function reflectionName(
  sample: Sample,
  r: Pick<Reflection, "phase" | "hkl" | "domainLabel">,
  compact = false,
): string {
  const base = `${phaseName(sample, r.phase)} ${r.hkl.join(" ")}`;
  if (!r.domainLabel) return base;
  return compact ? `${base} · ${r.domainLabel}` : `${base}（${r.domainLabel} ドメイン）`;
}
export interface StrainGuide {
  hklLabel: string;
  subQ: [number, number];
  coherentStart: [number, number];
  coherentEnd: [number, number];
  relaxStart: [number, number];
  relaxEnd: [number, number];
}
/**
 * For samples with a strained epitaxial layer, return coherent (R=0%, vertical Qx=const)
 * and fully relaxed (R=100%, radial Qx/Qz=const) reference guide segments through the
 * substrate's primary asymmetric reflection (e.g. 103).
 */
export function strainRelaxationGuide(sample: Sample, wavelength: number): StrainGuide | undefined {
  if (!hasStrainedLayer(sample)) return undefined;
  const layers = compiledLayers(sample);
  const sub = layers[layers.length - 1];
  if (!sub) return undefined;
  const limit = qLimit(wavelength);
  let best: { r: Reflection; score: number } | undefined;
  for (const r of accessibleReflections(sample, wavelength)) {
    if (r.phase !== sub.phase) continue;
    const [qx, qy, qz] = r.q;
    if (qx < 0.5 || Math.abs(qy) > 1e-4 || qz < 1) continue;
    if (coplanarBlind(qx, qz, wavelength)) continue;
    const is103 = r.hkl[0] === 1 && r.hkl[1] === 0 && r.hkl[2] === 3;
    const score = (is103 ? 100 : 0) + Math.log10(1 + r.amplitude);
    if (!best || score > best.score) best = { r, score };
  }
  if (!best) return undefined;
  const qx = best.r.q[0],
    qz = best.r.q[2];
  const qMag = Math.hypot(qx, qz);
  const zLow = Math.max(0.2, qz * 0.78);
  const zHigh = Math.min(Math.sqrt(Math.max(0, limit * limit - qx * qx)), qz * 1.12);
  const sLow = 0.78;
  const sHigh = Math.min(limit / qMag, 1.12);
  return {
    hklLabel: best.r.hkl.join(" "),
    subQ: [qx, qz],
    coherentStart: [qx, zLow],
    coherentEnd: [qx, zHigh],
    relaxStart: [qx * sLow, qz * sLow],
    relaxEnd: [qx * sHigh, qz * sHigh],
  };
}
export function accessibleReflections(sample: Sample, wavelength: number) {
  const limit = qLimit(wavelength);
  const seen = new Set<string>();
  return reflections(sample).filter((r) => {
    if (Math.hypot(...r.q) > limit + 1e-9 || r.q[2] < -1e-9) return false;
    // Keep physically distinct domain directions and equivalent HKLs, while
    // collapsing duplicates where the same domain's built-in variant rotation leaves Q unchanged.
    const key = [r.phase, r.domain ?? "", ...r.hkl, ...r.q.map((x) => Math.round(x * 1e8))].join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Bragg diffraction angle 2θ_B (degrees) from 2 d sin θ_B = λ for |Q| = 2π / d. */
export function braggTwoTheta(qMagnitude: number, wavelength: number): number | undefined {
  const sine = (qMagnitude * wavelength) / (4 * Math.PI);
  if (!Number.isFinite(sine) || sine <= 0 || sine > 1) return undefined;
  return (2 * Math.asin(sine)) / rad;
}

export type ReflectionMoveMode = "coplanar" | "bisect";
export type ReflectionMoveMethod = "coplanar" | "bisect" | "chiPhi";
export type CoplanarFallbackReason = "blind" | "limits";
export interface ResolvedReflectionPose {
  pose: Pose;
  method: ReflectionMoveMethod;
  fallbackReason?: CoplanarFallbackReason;
}
export interface ReflectionPoseOptions {
  /** Base pose whose Z/Rx/Ry alignment (and default preferred φ) are preserved. */
  base?: Pose;
  /** Sample mount offset/miscut so Q lands accurately on aligned/tilted specimens. */
  mount?: SampleMount;
  /** Preferred azimuth φ (°) when choosing between equivalent coplanar branches. */
  preferredPhi?: number;
}

const normalizePhi = (deg: number) => ((((deg + 180) % 360) + 360) % 360) - 180;

function nearestEquivalentPhi(targetDeg: number, referenceDeg: number): number {
  let best = normalizePhi(targetDeg);
  let bestDist = Math.abs(best - referenceDeg);
  for (const offset of [-360, 360]) {
    const candidate = best + offset;
    if (candidate < axes.phi.min || candidate > axes.phi.max) continue;
    const dist = Math.abs(candidate - referenceDeg);
    if (dist < bestDist) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

/**
 * Coplanar out-of-plane Bragg pose using ω and 2θ (plus φ only when Q does not
 * already lie on the current scattering azimuth), keeping 2θχ = 0 and χ = 0.
 * When both azimuth branches are equidistant from `preferredPhi` (e.g. az = ±90°
 * from φ = 0), prefers the grazing-incidence branch (ω = θ − τ).
 * Throws if Q is inside the coplanar blind region (ω < 0 or θd < 0) or outside
 * the modeled goniometer limits.
 */
export function coplanarPose(q: Vec, wavelength: number, preferredPhi = 0): Pose {
  const [x, y, z] = q;
  const length = Math.hypot(x, y, z);
  if (!(length > 0) || z < -1e-9 || length > qLimit(wavelength) + 1e-9)
    throw Error("この反射はモデルの到達範囲外です。");
  const xy = Math.hypot(x, y);
  const clampedZ = Math.max(0, z);
  if (coplanarBlind(xy, clampedZ, wavelength))
    throw Error("この反射は面外共面のブラインド領域内です。");
  const theta = asinDeg((length * wavelength) / (4 * Math.PI));
  const twoTheta = 2 * theta;
  if (xy < 1e-8) {
    const phi =
      Number.isFinite(preferredPhi) &&
      preferredPhi >= axes.phi.min &&
      preferredPhi <= axes.phi.max
        ? preferredPhi
        : 0;
    const pose: Pose = { ...flat, omega: theta, twoTheta, phi };
    validatePose(pose);
    return pose;
  }
  const tau = Math.atan2(xy, clampedZ) / rad;
  const az = Math.atan2(y, x) / rad;
  const candidates = [
    { phi: nearestEquivalentPhi(az + 180, preferredPhi), omega: theta - tau },
    { phi: nearestEquivalentPhi(az, preferredPhi), omega: theta + tau },
  ].sort((a, b) => {
    const diff = Math.abs(a.phi - preferredPhi) - Math.abs(b.phi - preferredPhi);
    if (Math.abs(diff) > 1e-7) return diff;
    return a.omega - b.omega;
  });
  for (const cand of candidates) {
    const omega = cand.omega < 0 && cand.omega > -1e-7 ? 0 : cand.omega;
    const thetaD = twoTheta - omega;
    if (omega < 0 || thetaD < -1e-7) continue;
    const pose: Pose = {
      ...flat,
      omega,
      twoTheta,
      phi: cand.phi,
    };
    try {
      validatePose(pose);
    } catch {
      continue;
    }
    if (Math.hypot(...geometry(pose, wavelength).q.map((n, i) => n - q[i])) < 1e-7) return pose;
  }
  throw Error("面外共面（ω・2θ）の可動範囲内でこの反射に到達できません。");
}

export function resolveReflectionPose(
  r: Reflection,
  wavelength: number,
  mode: ReflectionMoveMode = "bisect",
  options: ReflectionPoseOptions = {},
): ResolvedReflectionPose {
  const base = options.base ?? flat;
  const mount = options.mount ?? alignedMount;
  const preferredPhi = options.preferredPhi ?? base.phi;
  const cp = crystalPose(base, mount);
  const qEff =
    cp.rx === 0 && cp.ry === 0 ? r.q : rotY(rotX(r.q, cp.rx), cp.ry);
  const [x, y, z] = qEff;
  const length = Math.hypot(x, y, z);
  if (!(length > 0) || z < -1e-9 || length > qLimit(wavelength) + 1e-9)
    throw Error("この反射はモデルの到達範囲外です。");
  const withAlignment = (solved: Pose): Pose => {
    const pose: Pose = { ...solved, z: base.z, rx: base.rx, ry: base.ry };
    validatePose(pose);
    return pose;
  };
  let fallbackReason: CoplanarFallbackReason | undefined;
  if (mode === "coplanar") {
    const xy = Math.hypot(x, y);
    if (coplanarBlind(xy, Math.max(0, z), wavelength)) {
      fallbackReason = "blind";
    } else {
      try {
        return { pose: withAlignment(coplanarPose(qEff, wavelength, preferredPhi)), method: "coplanar" };
      } catch {
        fallbackReason = "limits";
      }
    }
  }
  try {
    return { pose: withAlignment(bisectVector(qEff, wavelength)), method: "bisect", fallbackReason };
  } catch {
    // Outside the flat-mount angular limits, align this domain's Q with laboratory +Z
    // using χ and φ, then use symmetric coplanar diffraction.
  }
  const omega = Math.asin(Math.min(1, (length * wavelength) / (4 * Math.PI))) / rad;
  const xy = Math.hypot(x, y);
  const pose = withAlignment({
    ...flat,
    omega,
    twoTheta: 2 * omega,
    chi: Math.atan2(xy, Math.max(0, z)) / rad,
    phi: xy > 1e-9 ? ((Math.atan2(y, x) / rad + 450) % 360) - 180 : 0,
  });
  return { pose, method: "chiPhi", fallbackReason };
}

export function reflectionPose(
  r: Reflection,
  wavelength: number,
  mode: ReflectionMoveMode = "bisect",
  preferredPhi = 0,
): Pose {
  return resolveReflectionPose(r, wavelength, mode, { preferredPhi }).pose;
}

export type QRows = Vec[][];
const EMPTY_VEC: Vec[] = [];
const EMPTY_REGIONS: Vec[][] = [];
const maxColumns = 250,
  maxRows = 100;
export function plannedTrace(plan: Plan, wavelength: number, mount: SampleMount = alignedMount) {
  const rows: QRows = [];
  const region: Vec[] = [];
  const regions: Vec[][] = [];
  try {
    const summary = planSummary(plan);
    if (is2DRsm(plan)) {
      const dist = detectorDistanceMm(plan);
      const wGamma = detector2DChiWindow(dist);
      const edgeU = 25;
      const edgeV = Math.min(summary.points, 25);
      for (let band = 0; band < summary.bands; band++) {
        // Guide centerline along 2θ/ω for each χ step.
        const centerLine: Vec[] = [];
        for (let i = 0; i < edgeV; i++) {
          const x = summary.start + ((summary.end - summary.start) * i) / (edgeV - 1);
          centerLine.push(geometry(scanPoseAt(plan, x, band, 0), wavelength, mount).q);
        }
        rows.push(centerLine);
        // Closed fan sector polygon per χ step: start arc -> +Wγ/2 edge -> end arc -> -Wγ/2 edge.
        const poly: Vec[] = [];
        for (let j = 0; j < edgeU; j++) {
          const gamma = -wGamma / 2 + (wGamma * j) / (edgeU - 1);
          poly.push(geometry(scanPoseAt(plan, summary.start, band, gamma), wavelength, mount).q);
        }
        for (let i = 1; i < edgeV; i++) {
          const x = summary.start + ((summary.end - summary.start) * i) / (edgeV - 1);
          poly.push(geometry(scanPoseAt(plan, x, band, wGamma / 2), wavelength, mount).q);
        }
        for (let j = edgeU - 2; j >= 0; j--) {
          const gamma = -wGamma / 2 + (wGamma * j) / (edgeU - 1);
          poly.push(geometry(scanPoseAt(plan, summary.end, band, gamma), wavelength, mount).q);
        }
        for (let i = edgeV - 2; i >= 1; i--) {
          const x = summary.start + ((summary.end - summary.start) * i) / (edgeV - 1);
          poly.push(geometry(scanPoseAt(plan, x, band, -wGamma / 2), wavelength, mount).q);
        }
        regions.push(poly);
      }
      return { rows, region: regions[0] ?? EMPTY_VEC, regions, error: "" };
    }
    if (is1DOmegaRsm(plan)) {
      const bounds = rsmStepBounds(plan);
      const min2t = bounds.min;
      const max2t = bounds.max;
      const total2t = max2t - min2t;
      const guideRows = Math.min(summary.points, 9);
      const arcSteps = Math.min(summary.bands * summary.channels, 49);
      const poseAt = (omega: number, twoTheta: number) => {
        const p: Pose = { ...plan.base, omega, twoTheta };
        validatePose(p);
        return p;
      };
      for (let i = 0; i < guideRows; i++) {
        const omega =
          guideRows === 1
            ? summary.start
            : summary.start + ((summary.end - summary.start) * i) / (guideRows - 1);
        const line: Vec[] = [];
        for (let j = 0; j < arcSteps; j++) {
          const twoTheta = min2t + (total2t * j) / (arcSteps - 1);
          line.push(geometry(poseAt(omega, twoTheta), wavelength, mount).q);
        }
        rows.push(line);
      }
      const edgeU = Math.min(summary.bands * summary.channels, 49);
      const edgeV = Math.min(summary.points, 33);
      for (let j = 0; j < edgeU; j++) {
        const twoTheta = min2t + (total2t * j) / (edgeU - 1);
        region.push(geometry(poseAt(summary.start, twoTheta), wavelength, mount).q);
      }
      for (let i = 1; i < edgeV; i++) {
        const omega = summary.start + ((summary.end - summary.start) * i) / (edgeV - 1);
        region.push(geometry(poseAt(omega, max2t), wavelength, mount).q);
      }
      for (let j = edgeU - 2; j >= 0; j--) {
        const twoTheta = min2t + (total2t * j) / (edgeU - 1);
        region.push(geometry(poseAt(summary.end, twoTheta), wavelength, mount).q);
      }
      for (let i = edgeV - 2; i >= 1; i--) {
        const omega = summary.start + ((summary.end - summary.start) * i) / (edgeV - 1);
        region.push(geometry(poseAt(omega, min2t), wavelength, mount).q);
      }
      if (region.length >= 3) regions.push(region);
      return { rows, region, regions, error: "" };
    }
    const count = Math.min(summary.rows, maxRows);
    for (let i = 0; i < count; i++) {
      const row = count === 1 ? 0 : Math.round((i * (summary.rows - 1)) / (count - 1));
      const line: Vec[] = [];
      const columns = Math.min(summary.points, maxColumns);
      for (let j = 0; j < columns; j++) {
        const index = Math.round((j * (summary.points - 1)) / (columns - 1));
        const x =
          index === summary.points - 1
            ? summary.end
            : summary.start + Math.sign(summary.end - summary.start) * summary.step * index;
        const p = scanPoseAt(plan, x, row);
        line.push(geometry(p, wavelength, mount).q);
      }
      rows.push(line);
    }
    if (isRsmMode(plan.mode) && rows.length >= 2) {
      const firstRow = rows[0];
      const lastRow = rows[rows.length - 1];
      for (const q of firstRow) region.push(q);
      for (let i = 1; i < rows.length; i++) region.push(rows[i][rows[i].length - 1]);
      for (let j = lastRow.length - 2; j >= 0; j--) region.push(lastRow[j]);
      for (let i = rows.length - 2; i >= 1; i--) region.push(rows[i][0]);
      if (region.length >= 3) regions.push(region);
    }
    return { rows, region, regions, error: "" };
  } catch (e) {
    return {
      rows: [],
      region: EMPTY_VEC,
      regions: EMPTY_REGIONS,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function boundaryPolygon(rows: QRows): Vec[] {
  if (rows.length < 2) return EMPTY_VEC;
  const expected = rows[0].length;
  if (expected < 2) return EMPTY_VEC;
  const completed =
    rows[rows.length - 1].length < expected ? rows.slice(0, -1) : rows;
  const valid = completed.filter((row) => row.length >= 2);
  if (valid.length < 2) return EMPTY_VEC;
  const region: Vec[] = [];
  for (const q of valid[0]) region.push(q);
  for (let i = 1; i < valid.length; i++) region.push(valid[i][valid[i].length - 1]);
  const last = valid[valid.length - 1];
  for (let j = last.length - 2; j >= 0; j--) region.push(last[j]);
  for (let i = valid.length - 2; i >= 1; i--) region.push(valid[i][0]);
  return region;
}

/**
 * Build closed boundary polygons for measured multi-row RSM traces.
 * When `rowsPerBand` is provided (multi-band 1D ω-RSM or multi-χ 2D RSM), each
 * contiguous band is closed independently to avoid diagonal jump artifacts.
 */
export function measuredRegions(rows: QRows, rowsPerBand?: number): Vec[][] {
  if (rows.length < 2) return EMPTY_REGIONS;
  if (!rowsPerBand || rowsPerBand < 2 || rows.length <= rowsPerBand) {
    const poly = boundaryPolygon(rows);
    return poly.length >= 3 ? [poly] : EMPTY_REGIONS;
  }
  const polys: Vec[][] = [];
  for (let start = 0; start < rows.length; start += rowsPerBand) {
    const poly = boundaryPolygon(rows.slice(start, start + rowsPerBand));
    if (poly.length >= 3) polys.push(poly);
  }
  return polys.length ? polys : EMPTY_REGIONS;
}

/** Build the closed boundary polygon of completed multi-row measured RSM traces. */
export function measuredRegion(rows: QRows): Vec[] {
  return boundaryPolygon(rows);
}

/** Instantaneous Ewald-sphere arc seen by the 1D or 2D detector aperture at the given pose. */
export function detectorArc(
  pose: Pose,
  plan: Pick<Plan, "acquisition" | "detectorWindow" | "detectorDistance">,
  wavelength: number,
  mount: SampleMount = alignedMount,
): Vec[] {
  if (is2DAcquisition(plan.acquisition)) {
    const dist = detectorDistanceMm(plan);
    const wGamma = detector2DChiWindow(dist);
    const w2t = detector2DTwoThetaWindow(dist);
    if (!Number.isFinite(wGamma) || wGamma <= 0) return EMPTY_VEC;
    const steps = 32;
    const arc: Vec[] = [];
    const thetaDNominal = pose.twoTheta - pose.omega;
    for (let i = 0; i <= steps; i++) {
      const gamma = -wGamma / 2 + (wGamma * i) / steps;
      const delta2t = rsm2DPixelDeltaTwoTheta(pose.omega, thetaDNominal, gamma, w2t);
      const p: Pose = {
        ...pose,
        twoTheta: pose.twoTheta + delta2t,
        twoThetaChi: gamma,
      };
      try {
        validatePose(p);
      } catch {
        continue;
      }
      arc.push(geometry(p, wavelength, mount).q);
    }
    return arc.length ? arc : EMPTY_VEC;
  }
  if (!is1DAcquisition(plan.acquisition)) return EMPTY_VEC;
  const w = detectorWindowDeg(plan);
  if (!Number.isFinite(w) || w <= 0) return EMPTY_VEC;
  const steps = 32;
  const arc: Vec[] = [];
  for (let i = 0; i <= steps; i++) {
    const delta = -w / 2 + (w * i) / steps;
    const p: Pose = { ...pose, twoTheta: pose.twoTheta + delta };
    try {
      validatePose(p);
    } catch {
      continue;
    }
    arc.push(geometry(p, wavelength, mount).q);
  }
  return arc.length ? arc : EMPTY_VEC;
}

export function axisTrace(plan: Plan, wavelength: number, mount: SampleMount = alignedMount): QRows {
  const { min, max } = axes[plan.axis];
  const rows: QRows = [];
  const values = Array.from({ length: 181 }, (_, i) => min + ((max - min) * i) / 180);
  values.push(plan.base[plan.axis]); // Retain the current coordinate in a very narrow valid interval.
  let line: Vec[] = [];
  const centerRow = is2DRsm(plan)
    ? 0
    : isRsmMode(plan.mode)
      ? (plan.rows - 1) / 2
      : 0;
  for (const x of values.sort((a, b) => a - b)) {
    try {
      const p = scanPoseAt(plan, x, centerRow);
      line.push(geometry(p, wavelength, mount).q);
    } catch {
      if (line.length) rows.push(line);
      line = [];
    }
  }
  if (line.length) rows.push(line);
  return rows;
}

export function measuredTrace(points: ScanPoint[], wavelength: number): QRows {
  const rows: QRows = [];
  let index = 0;
  while (index < points.length) {
    const start = index;
    index++;
    while (index < points.length && points[index].row === points[start].row) index++;
    const last = index - 1;
    const stride = Math.max(1, Math.ceil((last - start) / (maxColumns - 1)));
    const line: Vec[] = [];
    for (let i = start; i < last; i += stride) line.push(scale(points[i].q, K_ALPHA1 / wavelength));
    line.push(scale(points[last].q, K_ALPHA1 / wavelength));
    rows.push(line);
  }
  return rows;
}

export type Projection = "radial" | "xy" | "xz" | "yz";
export const projectionAxes = {
  radial: ["Q∥", "Qz"],
  xy: ["Qx", "Qy"],
  xz: ["Qx", "Qz"],
  yz: ["Qy", "Qz"],
};
export function projectQ([x, y, z]: Vec, plane: Projection): [number, number] {
  return plane === "radial"
    ? [Math.hypot(x, y), z]
    : plane === "xy"
      ? [x, y]
      : plane === "yz"
        ? [y, z]
        : [x, z];
}

export type MapBounds = { xmin: number; xmax: number; ymin: number; ymax: number };
export type MapZoom = "full" | "plan" | MapBounds;
export const vectorColors = { incident: "#ba5400", outgoing: "#007384", q: "#751d83" } as const;

export function isSampleHorizontal(p: Pose, mount: SampleMount = alignedMount) {
  const cp = crystalPose(p, mount);
  return Math.abs(cp.chi) < 1e-6 && Math.abs(cp.rx) < 1e-6 && Math.abs(cp.ry) < 1e-6;
}

/** Half-thickness (Å⁻¹) of the optical scattering-plane slice shown in Live mode. */
export const LIVE_SLICE_TOLERANCE = 0.06;

/**
 * Orthogonal distance (Å⁻¹) from the active optical scattering plane in laboratory
 * coordinates: Qy = 0 for out-of-plane coplanar sections (xz, out-of-plane radial),
 * Qx = 0 for skew χ-tilt sections (yz), and Qz = 0 for in-plane sections (xy, in-plane radial).
 */
export function opticalPlaneDistance(qLab: Vec, plane: Projection, inPlaneOptics = false): number {
  if (plane === "xy" || (plane === "radial" && inPlaneOptics)) return Math.abs(qLab[2]);
  if (plane === "yz") return Math.abs(qLab[0]);
  return Math.abs(qLab[1]);
}

export function isOnOpticalPlane(
  qLab: Vec,
  plane: Projection,
  inPlaneOptics = false,
  tolerance = LIVE_SLICE_TOLERANCE,
): boolean {
  return opticalPlaneDistance(qLab, plane, inPlaneOptics) <= tolerance;
}

/**
 * Whether a specimen-frame reciprocal vector lies on the displayed 2D section:
 * |Qy| <= tolerance for Qx–Qz, |Qx| <= tolerance for Qy–Qz, |Qz| <= tolerance for Qx–Qy,
 * and all azimuths for Q∥–Qz.
 */
export function isOnSampleSection(
  q: Vec,
  plane: Projection,
  tolerance = LIVE_SLICE_TOLERANCE,
): boolean {
  if (plane === "xz") return Math.abs(q[1]) <= tolerance;
  if (plane === "yz") return Math.abs(q[0]) <= tolerance;
  if (plane === "xy") return Math.abs(q[2]) <= tolerance;
  return true;
}

// In the upper coplanar section Qy = 0, an incident or exit direction runs
// through the specimen when Q lies inside either circle of radius k centred at ±k.
export function coplanarBlind(qx: number, qz: number, wavelength: number) {
  const k = (2 * Math.PI) / wavelength;
  return (
    qz >= 0 && Math.hypot(qx, qz) <= qLimit(wavelength) && qx * qx + qz * qz < 2 * k * Math.abs(qx)
  );
}

export interface IdentifiedPeak {
  reflection: Reflection;
  line: "ka1" | "ka2";
  d: number;
  twoThetaB?: number;
  contribution: number;
}

const peakGaussian = (x: number, sigma: number) => Math.exp(-0.5 * (x / sigma) ** 2);

/** Identify the dominant Bragg reflection contributing to a measured scan point, if any. */
export function identifyPeak(
  point: ScanPoint,
  sample: Sample,
  spectrum: Spectrum,
  broadening?: ResolutionBroadening,
): IdentifiedPeak | undefined {
  if (point.alpha <= 0 || point.beta < -0.05 || point.rate < 15) return undefined;
  const grazing = Math.abs(point.pose.twoThetaChi) > 1 && Math.abs(point.beta) < 1;
  const sigmaT = broadening ? Math.max(0.006, broadening.transverse) : 0.006;
  const sigmaZ = broadening
    ? Math.max(grazing ? 0.035 : 0.0025, broadening.axial)
    : grazing
      ? 0.035
      : 0.0025;
  const lines: readonly (readonly ["ka1" | "ka2", number, number])[] =
    spectrum === "doublet"
      ? [
          ["ka1", 2 / 3, 1],
          ["ka2", 1 / 3, K_ALPHA1 / K_ALPHA2],
        ]
      : [["ka1", 1, 1]];
  const maxMosaicRad = compiledLayers(sample).reduce((m, l) => Math.max(m, l.mosaicRad), 0);
  const maxMosaicQ = maxMosaicRad * Math.hypot(point.q[0], point.q[1], point.q[2]);
  const binSpan =
    broadening || maxMosaicQ > 0
      ? Math.max(1, Math.ceil((4 * Math.hypot(sigmaT, maxMosaicQ)) / 0.1))
      : 1;
  let best: IdentifiedPeak | undefined;
  for (const [line, weight, ratio] of lines) {
    const q = ratio === 1 ? point.q : scale(point.q, ratio);
    for (const r of nearby(sample, q, binSpan)) {
      let contribution = 0;
      let refQ = r.q;
      if (r.grade) {
        const { qBottom, qTop, rBottom, rTop, mosaicMaxRad } = r.grade;
        const sx = qTop[0] - qBottom[0],
          sy = qTop[1] - qBottom[1],
          sz = qTop[2] - qBottom[2];
        const segLen2 = sx * sx + sy * sy + sz * sz;
        const ox = q[0] - qBottom[0],
          oy = q[1] - qBottom[1],
          oz = q[2] - qBottom[2];
        const u = segLen2 > 1e-12 ? Math.max(0, Math.min(1, (ox * sx + oy * sy + oz * sz) / segLen2)) : 0;
        const qx = qBottom[0] + u * sx,
          qy = qBottom[1] + u * sy,
          qz = qBottom[2] + u * sz;
        refQ = [qx, qy, qz];
        const qLen = Math.hypot(qx, qy, qz);
        const rLocal = rBottom + (rTop - rBottom) * u;
        const ux = qx / qLen,
          uy = qy / qLen,
          uz = qz / qLen;
        const ldx = q[0] - qx,
          ldy = q[1] - qy,
          ldz = q[2] - qz;
        const qRad = ldx * ux + ldy * uy + ldz * uz;
        const qPerp = Math.hypot(ldx - qRad * ux, ldy - qRad * uy, ldz - qRad * uz);
        const sigmaAng = Math.hypot(sigmaT, qLen * mosaicMaxRad * rLocal);
        const sigmaRad = Math.hypot(
          sigmaZ,
          0.0012 * rLocal * qLen,
          r.thickness ? 2.36 / (r.thickness * 10) : 0,
        );
        const transverse = peakGaussian(qPerp, sigmaAng);
        if (transverse < 1e-6) continue;
        contribution =
          weight * r.amplitude * (sigmaT / sigmaAng) * peakGaussian(qRad, sigmaRad) * transverse;
      } else if (r.mosaicRad > 0 || r.relaxation > 0) {
        const qLen = Math.hypot(r.q[0], r.q[1], r.q[2]);
        const ux = r.q[0] / qLen,
          uy = r.q[1] / qLen,
          uz = r.q[2] / qLen;
        const dx = q[0] - r.q[0],
          dy = q[1] - r.q[1],
          dz = q[2] - r.q[2];
        const qRad = dx * ux + dy * uy + dz * uz;
        const qPerp = Math.hypot(dx - qRad * ux, dy - qRad * uy, dz - qRad * uz);
        const sigmaAng = Math.hypot(sigmaT, qLen * r.mosaicRad);
        const transverse = peakGaussian(qPerp, sigmaAng);
        if (transverse < 1e-6) continue;
        const sigmaRad = Math.hypot(
          sigmaZ,
          0.0012 * r.relaxation * qLen,
          r.thickness ? 2.36 / (r.thickness * 10) : 0,
        );
        contribution =
          weight * r.amplitude * (sigmaT / sigmaAng) * peakGaussian(qRad, sigmaRad) * transverse;
      } else {
        const dx = q[0] - r.q[0],
          dy = q[1] - r.q[1],
          dz = q[2] - r.q[2];
        const transverse = peakGaussian(Math.hypot(dx, dy), sigmaT);
        if (transverse < 1e-6) continue;
        let axial: number;
        if (r.thickness && broadening) {
          const sigmaEffZ = Math.hypot(sigmaZ, 2.36 / (r.thickness * 10));
          axial = peakGaussian(dz, sigmaEffZ);
        } else if (r.thickness) {
          if (Math.abs(dz) > Math.max(0.08, (2 * Math.PI) / (r.thickness * 10))) continue;
          const t = r.thickness * 10;
          const sinc2 = (v: number) => (Math.abs(v) < 1e-8 ? 1 : (Math.sin(v) / v) ** 2);
          axial =
            (sinc2(((dz - sigmaZ) * t) / 2) +
              2 * sinc2((dz * t) / 2) +
              sinc2(((dz + sigmaZ) * t) / 2)) /
            4;
        } else {
          axial = peakGaussian(dz, sigmaZ);
        }
        contribution = weight * r.amplitude * axial * transverse;
      }
      if (contribution >= 15 && (!best || contribution > best.contribution)) {
        const qLen = Math.hypot(...refQ);
        const lambda = line === "ka2" ? K_ALPHA2 : K_ALPHA1;
        best = {
          reflection: r,
          line,
          d: (2 * Math.PI) / qLen,
          twoThetaB: braggTwoTheta(qLen, lambda),
          contribution,
        };
      }
    }
  }
  return best;
}

export function formatStructureFactor(value: number) {
  if (!Number.isFinite(value)) return "—";
  if (value >= 1e5 || (value > 0 && value < 0.01)) return value.toExponential(2);
  return String(Number(value.toPrecision(4)));
}
