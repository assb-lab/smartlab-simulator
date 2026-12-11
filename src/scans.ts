import {
  alignedMount,
  axes,
  asinDeg,
  flat,
  geometry,
  K_ALPHA1,
  rad,
  rotZ,
  Z_HALF_CUT,
  type Axis,
  type Pose,
  type SampleMount,
  type Vec,
  validatePose,
} from "./geometry.ts";
import { compiledLayers, hasStrainedLayer, sampleName, type FilmStack } from "./stack.ts";
import { reflections, braggAngle, reciprocalVector, type Phase, type Sample } from "./crystal.ts";
import { intensity, type ResolutionBroadening, type Spectrum } from "./intensity.ts";

export const modes = {
  symmetric: { name: "面外連動", label: "2θ/ω", axis: "twoTheta" },
  grazing: { name: "固定入射角", label: "2θ", axis: "twoTheta" },
  rocking: { name: "ロッキング", label: "ω", axis: "omega" },
  inplane: { name: "面内連動", label: "2θχ/φ", axis: "twoThetaChi" },
  detector: { name: "面内受光", label: "2θχ", axis: "twoThetaChi" },
  azimuth: { name: "面内方位", label: "φ", axis: "phi" },
  xrr: { name: "反射率", label: "XRR", axis: "twoTheta" },
  height: { name: "高さ合わせ", label: "Z", axis: "z" },
  rsm: { name: "逆格子マップ", label: "RSM", axis: "twoTheta" },
  inplaneRsm: { name: "面内逆格子マップ", label: "In-plane RSM", axis: "twoThetaChi" },
  single: { name: "任意軸", label: "1軸", axis: "omega" },
} as const;
export type Mode = keyof typeof modes;
export function isRsmMode(mode: Mode): boolean {
  return mode === "rsm" || mode === "inplaneRsm";
}
/**
 * HyPix-3000 1D detector defaults (300 mm radius, 100 μm × 385 px ≈ 7.35° max).
 * Flat-detector channel angles atan(x / R) are approximated with uniform angular
 * steps (< 0.1% deviation across ±3.675°).
 */
export const HYPIX_1D_DEFAULT_WINDOW = 3.8;
export const HYPIX_1D_MIN_WINDOW = 0.2;
export const HYPIX_1D_MAX_WINDOW = 7.35;
export const HYPIX_1D_PIXEL_STEP = 0.02;
export const HYPIX_1D_MAX_CHANNELS = 201;

/** HyPix-3000 2D horizontal-mount geometry (77.5 mm transverse × 38.5 mm 2θ active area). */
export const HYPIX_2D_WIDTH_MM = 77.5;
export const HYPIX_2D_HEIGHT_MM = 38.5;
export const HYPIX_2D_DISTANCES = [150, 200, 250, 300] as const;
export const HYPIX_2D_DEFAULT_DISTANCE = 150;

export type OutOfPlaneRsmScan =
  | "omegaStepTwoTheta"
  | "omegaStepTwoThetaOmega"
  | "twoThetaStepOmega"
  | "twoThetaOmegaStepOmega"
  | "chiStepTwoThetaOmega";
export type InPlaneRsmScan =
  | "phiStepTwoThetaChiPhi"
  | "phiStepTwoThetaChi"
  | "twoThetaChiStepPhi"
  | "twoThetaChiPhiStepPhi";
export type RsmScan = OutOfPlaneRsmScan | InPlaneRsmScan;
export const rsmScans: Record<RsmScan, string> = {
  omegaStepTwoTheta: "ωステップ, 2θスキャン",
  omegaStepTwoThetaOmega: "ωステップ, 2θ/ωスキャン",
  twoThetaStepOmega: "2θステップ, ωスキャン",
  twoThetaOmegaStepOmega: "2θ/ωステップ, ωスキャン",
  chiStepTwoThetaOmega: "χステップ, 2θ/ωスキャン",
  phiStepTwoThetaChiPhi: "φステップ, 2θχ/φスキャン",
  phiStepTwoThetaChi: "φステップ, 2θχスキャン",
  twoThetaChiStepPhi: "2θχステップ, φスキャン",
  twoThetaChiPhiStepPhi: "2θχ/φステップ, φスキャン",
};

const IN_PLANE_RSM_SCANS: readonly InPlaneRsmScan[] = [
  "phiStepTwoThetaChiPhi",
  "phiStepTwoThetaChi",
  "twoThetaChiStepPhi",
  "twoThetaChiPhiStepPhi",
];

export function supports1D(mode: Mode): boolean {
  return mode === "rsm" || mode === "symmetric" || mode === "grazing";
}
export function supports1DSingle(mode: Mode): boolean {
  return mode === "rsm";
}
export function supports2D(mode: Mode): boolean {
  return mode === "rsm";
}
export function is1DAcquisition(acquisition: Plan["acquisition"]): boolean {
  return acquisition === "1d" || acquisition === "1d-single";
}
export function is2DAcquisition(acquisition: Plan["acquisition"]): boolean {
  return acquisition === "2d";
}
export function is2DRsm(plan: Pick<Plan, "mode" | "acquisition">): boolean {
  return plan.mode === "rsm" && plan.acquisition === "2d";
}
export function isInPlaneRsm(plan: Pick<Plan, "mode">): boolean {
  return plan.mode === "inplaneRsm";
}
export function rsmScanKind(plan: Pick<Plan, "rsmScan"> & Partial<Pick<Plan, "mode" | "acquisition">>): RsmScan {
  if (plan.mode === "inplaneRsm") {
    return plan.rsmScan && (IN_PLANE_RSM_SCANS as readonly string[]).includes(plan.rsmScan)
      ? (plan.rsmScan as InPlaneRsmScan)
      : "phiStepTwoThetaChiPhi";
  }
  if (plan.acquisition === "2d") return "chiStepTwoThetaOmega";
  const raw = plan.rsmScan;
  if (!raw || (IN_PLANE_RSM_SCANS as readonly string[]).includes(raw) || raw === "chiStepTwoThetaOmega")
    return "omegaStepTwoTheta";
  return raw;
}
export function isCoupledRsm(plan: Pick<Plan, "rsmScan"> & Partial<Pick<Plan, "mode" | "acquisition">>): boolean {
  const kind = rsmScanKind(plan);
  return (
    kind === "omegaStepTwoThetaOmega" ||
    kind === "twoThetaOmegaStepOmega" ||
    kind === "phiStepTwoThetaChiPhi" ||
    kind === "twoThetaChiPhiStepPhi"
  );
}
export function isOmegaScanRsm(
  plan: Pick<Plan, "rsmScan" | "acquisition"> & Partial<Pick<Plan, "mode">>,
): boolean {
  if (plan.mode === "inplaneRsm" || plan.acquisition === "2d") return false;
  const kind = rsmScanKind(plan);
  return (
    plan.acquisition === "1d-single" ||
    kind === "twoThetaStepOmega" ||
    kind === "twoThetaOmegaStepOmega"
  );
}
export function isPhiScanInPlaneRsm(plan: Pick<Plan, "mode" | "rsmScan">): boolean {
  if (plan.mode !== "inplaneRsm") return false;
  const kind = rsmScanKind(plan);
  return kind === "twoThetaChiStepPhi" || kind === "twoThetaChiPhiStepPhi";
}
export function rsmTwoThetaSpan(plan: Pick<Plan, "twoThetaSpan">): number {
  return plan.twoThetaSpan ?? 0.4;
}
export function is1DRsm(plan: Pick<Plan, "mode" | "acquisition">): boolean {
  return plan.mode === "rsm" && is1DAcquisition(plan.acquisition);
}
/** 1D stationary/multi-position 2θ snapshot + ω-axis RSM (high-speed ω-scan or 1D single exposure). */
export function is1DOmegaRsm(plan: Pick<Plan, "mode" | "acquisition" | "rsmScan">): boolean {
  return (
    plan.mode === "rsm" &&
    (plan.acquisition === "1d-single" ||
      (plan.acquisition === "1d" && rsmScanKind(plan) === "twoThetaStepOmega"))
  );
}
/** 1D ω-step 2θ-scan RSM (default 1D RSM): fixed-ω rows with 1D-TDI continuous 2θ scans. */
export function is1DTwoThetaRsm(plan: Pick<Plan, "mode" | "acquisition" | "rsmScan">): boolean {
  return plan.mode === "rsm" && plan.acquisition === "1d" && rsmScanKind(plan) === "omegaStepTwoTheta";
}
export function rsmExpectedAxis(
  plan: Pick<Plan, "rsmScan" | "acquisition"> & Partial<Pick<Plan, "mode">>,
): Axis {
  if (plan.mode === "inplaneRsm") {
    return isPhiScanInPlaneRsm({ mode: "inplaneRsm", rsmScan: plan.rsmScan }) ? "phi" : "twoThetaChi";
  }
  if (plan.acquisition === "2d") return "twoTheta";
  return isOmegaScanRsm(plan) ? "omega" : "twoTheta";
}
export function rsmStepAxis(
  plan: Pick<Plan, "rsmScan" | "acquisition"> & Partial<Pick<Plan, "mode">>,
): "omega" | "twoTheta" | "chi" | "phi" | "twoThetaChi" {
  if (plan.mode === "inplaneRsm") {
    return isPhiScanInPlaneRsm({ mode: "inplaneRsm", rsmScan: plan.rsmScan }) ? "twoThetaChi" : "phi";
  }
  if (plan.acquisition === "2d") return "chi";
  return isOmegaScanRsm(plan) ? "twoTheta" : "omega";
}
export function detectorDistanceMm(plan: Pick<Plan, "detectorDistance">): number {
  return plan.detectorDistance ?? HYPIX_2D_DEFAULT_DISTANCE;
}
/** Transverse (χ / Debye-ring γ) angular aperture (°) of horizontal-mount HyPix-3000 at camera length L. */
export function detector2DChiWindow(distanceMm: number): number {
  return (2 * Math.atan(HYPIX_2D_WIDTH_MM / 2 / distanceMm)) / rad;
}
/** Out-of-plane (2θ) angular aperture (°) of horizontal-mount HyPix-3000 at camera length L. */
export function detector2DTwoThetaWindow(distanceMm: number): number {
  return (2 * Math.atan(HYPIX_2D_HEIGHT_MM / 2 / distanceMm)) / rad;
}
/** Automatic χ step count covering spanChi (°) with ~20% overlap at the narrowest (highest-2θ) end of the scan. */
export function rsm2DChiStepCount(spanChi: number, distanceMm: number, maxTwoTheta: number): number {
  const wGamma = detector2DChiWindow(distanceMm);
  const sinTh = Math.max(0.15, Math.sin((Math.max(15, Math.min(160, maxTwoTheta)) * rad) / 2));
  const frameChi = (2 * Math.atan(Math.tan((wGamma * rad) / 4) / sinTh)) / rad;
  const stride = Math.max(2, frameChi * 0.8);
  if (spanChi <= stride + 1e-9) return 1;
  return Math.max(2, Math.ceil(spanChi / stride) + 1);
}
/** Odd number of transverse γ channels sampled across the 2D detector width (~1.4° pitch). */
export function rsm2DChannelCount(distanceMm: number): number {
  const raw = Math.round(detector2DChiWindow(distanceMm) / 1.4) + 1;
  const clamped = Math.min(25, Math.max(9, raw));
  return clamped % 2 === 0 ? clamped + 1 : clamped;
}
/**
 * Vertical pixel Δ2θ offset (°) where a transverse pixel at angle γ intersects
 * the Q_lab,x = 0 skew plane for arbitrary (ω, θd_nominal), clamped to ±W2θ/2.
 */
export function rsm2DPixelDeltaTwoTheta(
  omegaDeg: number,
  thetaDNominalDeg: number,
  gammaDeg: number,
  window2tDeg: number,
): number {
  if (Math.abs(gammaDeg) < 1e-9) return 0;
  const ratio = Math.cos(omegaDeg * rad) / Math.max(1e-6, Math.cos(gammaDeg * rad));
  const ideal =
    ratio >= 1
      ? -thetaDNominalDeg
      : Math.acos(Math.max(-1, Math.min(1, ratio))) / rad - thetaDNominalDeg;
  const half = window2tDeg / 2;
  return Math.max(-half, Math.min(half, ideal));
}
/** Effective Q-space pixel-bin broadening for 2D wide-area RSM so Bragg spots are never missed between bins. */
export function rsm2DBroadening(plan: Plan): ResolutionBroadening | undefined {
  if (!is2DRsm(plan)) return undefined;
  const dist = detectorDistanceMm(plan);
  const channels = rsm2DChannelCount(dist);
  const dGammaRad = (detector2DChiWindow(dist) / Math.max(1, channels - 1)) * rad;
  const stepDeg =
    plan.step ?? Math.abs(plan.end - plan.start) / Math.max(1, plan.points - 1);
  const k = (2 * Math.PI) / K_ALPHA1;
  return {
    transverse: Math.min(0.06, Math.max(0.025, 0.48 * k * dGammaRad)),
    axial: Math.min(0.04, Math.max(0.015, 0.65 * k * stepDeg * rad)),
  };
}
/** Resolve RSM step-axis bounds (absolute angles & deltas relative to plan.base) with legacy fallback. */
export function rsmStepBounds(plan: Plan) {
  const axis = rsmStepAxis(plan);
  const defaultMode: "absolute" | "relative" = axis === "chi" ? "absolute" : "relative";
  const mode: "absolute" | "relative" = plan.stepRange ?? defaultMode;
  const fallbackSpan =
    axis === "twoTheta" || axis === "twoThetaChi" ? rsmTwoThetaSpan(plan) : plan.omegaSpan;
  const rawStart = plan.stepStart ?? (axis === "chi" ? -5 : -fallbackSpan);
  const rawEnd = plan.stepEnd ?? (axis === "chi" ? 65 : fallbackSpan);
  const anchor = plan.base[axis];
  const offset = mode === "relative" ? anchor : 0;
  const start = rawStart + offset;
  const end = rawEnd + offset;
  return {
    axis,
    mode,
    rawStart,
    rawEnd,
    start,
    end,
    min: Math.min(start, end),
    max: Math.max(start, end),
    deltaStart: start - anchor,
    deltaEnd: end - anchor,
    span: Math.abs(end - start),
  };
}
/** Number of fixed-2θ 1D snapshot positions required to tile totalSpan with aperture windowDeg. */
export function rsm1DBandCount(totalSpan: number, windowDeg: number): number {
  return Math.max(1, Math.ceil(totalSpan / windowDeg - 1e-9));
}
/** Center 2θ angle (°) of a fixed-2θ 1D snapshot band tiling [minTwoTheta, maxTwoTheta]. */
export function rsm1DBandCenter(
  minTwoTheta: number,
  maxTwoTheta: number,
  windowDeg: number,
  band: number,
  bands: number,
): number {
  if (bands <= 1) return (minTwoTheta + maxTwoTheta) / 2;
  const firstCenter = minTwoTheta + windowDeg / 2;
  const lastCenter = maxTwoTheta - windowDeg / 2;
  return firstCenter + ((lastCenter - firstCenter) * band) / (bands - 1);
}
/** Angular span (°) sampled by each 1D snapshot band (clipped to totalSpan when bands === 1). */
export function rsm1DBandSpan(totalSpan: number, windowDeg: number, bands: number): number {
  return bands === 1 ? Math.min(windowDeg, totalSpan) : windowDeg;
}
export function detectorWindowDeg(plan: Pick<Plan, "detectorWindow">): number {
  return plan.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW;
}
export function detectorChannelCount(windowDeg: number): number {
  return Math.min(
    HYPIX_1D_MAX_CHANNELS,
    Math.max(5, Math.round(windowDeg / HYPIX_1D_PIXEL_STEP) + 1),
  );
}
export interface Optics {
  inPlane: boolean;
  twoDim?: boolean;
}
export const opticalTrains = {
  outOfPlane: { incident: "Soller slit open", receiving: ["PSA open", "Soller slit 2.5 deg"] },
  inPlane: {
    incident: "In-plane PSC 0.5deg (short)",
    receiving: ["PSA open", "In-plane PSA 0.5deg"],
  },
  twoDim: {
    incident: "MA（長手制限スリット 0.5 mm）",
    receiving: ["取り外し（受光オープン）", "HyPix-3000 横置き（2D）"],
  },
} as const;
export type OpticalTrain = keyof typeof opticalTrains;
export function mountedTrain(optics: Optics): OpticalTrain {
  return optics.twoDim ? "twoDim" : optics.inPlane ? "inPlane" : "outOfPlane";
}
export function opticsForMode(
  mode: Mode,
  previous?: Optics,
  acquisition?: Plan["acquisition"],
): Optics {
  if (mode === "rsm" && acquisition === "2d") return { inPlane: false, twoDim: true };
  const inPlane =
    mode === "single" || mode === "height"
      ? (previous?.inPlane ?? false)
      : mode === "inplane" || mode === "detector" || mode === "azimuth" || mode === "inplaneRsm";
  return { inPlane };
}
export interface Plan {
  mode: Mode;
  optics: Optics;
  base: Pose;
  axis: Axis;
  start: number;
  end: number;
  points: number;
  omegaSpan: number;
  twoThetaSpan?: number;
  rsmScan?: RsmScan;
  stepRange?: "absolute" | "relative";
  stepStart?: number;
  stepEnd?: number;
  rows: number;
  acquisition: "continuous" | "step" | "1d" | "1d-single" | "2d";
  detectorWindow?: number;
  detectorDistance?: number;
  range: "absolute" | "relative";
  step?: number;
  speed: number;
  dwell: number;
  slit: number;
}
export interface ScanPoint {
  x: number;
  row: number;
  pose: Pose;
  q: Vec;
  alpha: number;
  beta: number;
  rate: number;
}
export interface Scan {
  plan: Plan;
  sample: Sample;
  spectrum: Spectrum;
  data: ScanPoint[];
  complete: boolean;
}
// Choose an allowed, oriented peak near a convenient scan centre. If the
// crystal has no peak on the requested line, show a neutral starting range.
function stackCentres(stack: FilmStack) {
  let peak = 45,
    planePeak = 45,
    azimuth = 0,
    bestZ = Infinity,
    bestXY = Infinity;
  for (const r of reflections(stack)) {
    const [x, y, z] = r.q;
    const q = Math.hypot(x, y, z);
    const angle = (2 * Math.asin(Math.min(1, (q * K_ALPHA1) / (4 * Math.PI)))) / rad;
    const score = Math.abs(angle - 45);
    if (angle < 3 || angle > 157) continue;
    if (z > 0 && Math.hypot(x, y) < 1e-6 && score < bestZ) {
      peak = angle;
      bestZ = score;
    }
    if (Math.abs(z) < 1e-6 && angle < 108 && score < bestXY) {
      planePeak = angle;
      bestXY = score;
      azimuth = ((Math.atan2(y, x) / rad + 270) % 360) - 180;
    }
  }
  return { peak, planePeak, azimuth };
}
function asymmetricRsmCenter(sample: Sample) {
  const layers = compiledLayers(sample);
  const sub = layers[layers.length - 1];
  const film = layers.find((l) => l.strainMetrics);
  if (!sub || !film) return undefined;
  const k = (2 * Math.PI) / K_ALPHA1;
  const toPose = (q: Vec) => {
    const qLen = Math.hypot(q[0], q[1], q[2]);
    const sine = (qLen * K_ALPHA1) / (4 * Math.PI);
    if (sine <= 0 || sine >= 0.96) return undefined;
    const twoTheta = (2 * Math.asin(sine)) / rad;
    const tilt = Math.atan2(q[0], q[2]) / rad;
    const omega = twoTheta / 2 - tilt;
    const beta = twoTheta - omega;
    if (omega < 2 || beta < 2 || twoTheta > 150) return undefined;
    return { twoTheta, omega };
  };
  let best: { q: Vec; score: number } | undefined;
  for (const r of reflections(sample)) {
    if (r.phase !== sub.phase) continue;
    if (r.q[0] < 0.5 || Math.abs(r.q[1]) > 1e-4 || r.q[2] < 1) continue;
    const qLen = Math.hypot(...r.q);
    if (qLen > 1.85 * k) continue;
    const p = toPose(r.q);
    if (!p) continue;
    const is103 = r.hkl[0] === 1 && r.hkl[1] === 0 && r.hkl[2] === 3;
    const score = (is103 ? 100 : 0) + Math.log10(1 + r.amplitude) - Math.abs(p.twoTheta - 75) * 0.05;
    if (!best || score > best.score) best = { q: r.q, score };
  }
  if (!best) return undefined;
  const subPose = toPose(best.q);
  if (!subPose) return undefined;
  // Also find the corresponding film reflection to center between strained & relaxed bounds.
  const m = film.strainMetrics!;
  const sPar0 = 1 + m.misfit;
  const sPerp0 = 1 - ((2 * m.poisson) / (1 - m.poisson)) * m.misfit;
  const filmQ0: Vec = [best.q[0] * (m.substrateInPlaneA / (m.bulkInPlaneA * sPar0)), 0, best.q[2] * (m.substrateInPlaneA / (m.bulkOutOfPlaneA * sPerp0))];
  const filmQ1: Vec = [best.q[0] * (m.substrateInPlaneA / m.bulkInPlaneA), 0, best.q[2] * (m.substrateInPlaneA / m.bulkOutOfPlaneA)];
  const p0 = toPose(filmQ0) ?? subPose;
  const p1 = toPose(filmQ1) ?? subPose;
  const min2t = Math.min(subPose.twoTheta, p0.twoTheta, p1.twoTheta);
  const max2t = Math.max(subPose.twoTheta, p0.twoTheta, p1.twoTheta);
  const minOm = Math.min(subPose.omega, p0.omega, p1.omega);
  const maxOm = Math.max(subPose.omega, p0.omega, p1.omega);
  const center2t = Number(((min2t + max2t) / 2).toFixed(3));
  const centerOm = Number(((minOm + maxOm) / 2).toFixed(3));
  const half2t = Math.max(1.2, Math.min(8, Number(((max2t - min2t) / 2 + 1.0).toFixed(2))));
  const halfOm = Math.max(0.8, Math.min(5, Number(((maxOm - minOm) / 2 + 0.8).toFixed(2))));
  return { center2t, centerOm, half2t, halfOm };
}
function multiDomainRsmCenter(
  sample: Sample,
  subPeakTwoTheta: number,
): { center2t: number; centerOm: number; half2t: number; halfOm: number } | undefined {
  if (typeof sample !== "object") return undefined;
  const layers = compiledLayers(sample);
  const sub = layers[layers.length - 1];
  const hasMulti = layers.slice(0, -1).some((l) => l.domains.length > 1);
  if (!sub || !hasMulti) return undefined;
  const subQz = ((4 * Math.PI) / K_ALPHA1) * Math.sin(((subPeakTwoTheta / 2) * Math.PI) / 180);
  let min2t = subPeakTwoTheta,
    max2t = subPeakTwoTheta,
    minOm = subPeakTwoTheta / 2,
    maxOm = subPeakTwoTheta / 2;
  let foundFilm = 0;
  for (const r of reflections(sample)) {
    if (r.phase === sub.phase) continue;
    const [qx, qy, qz] = r.q;
    if (Math.abs(qy) > 0.06 || qz <= 0) continue;
    if (Math.abs(qx) > 0.65 || Math.abs(qz - subQz) > 0.65) continue;
    const qMag = Math.hypot(qx, qz);
    const sine = (qMag * K_ALPHA1) / (4 * Math.PI);
    if (sine <= 0 || sine >= 1) continue;
    const twoTheta = (2 * Math.asin(sine)) / rad;
    const omega = twoTheta / 2 + Math.atan2(qx, qz) / rad;
    if (omega < 0.5 || twoTheta - omega < 0.5) continue;
    min2t = Math.min(min2t, twoTheta);
    max2t = Math.max(max2t, twoTheta);
    minOm = Math.min(minOm, omega);
    maxOm = Math.max(maxOm, omega);
    foundFilm++;
  }
  if (!foundFilm) return undefined;
  const spread2t = max2t - min2t;
  const spreadOm = maxOm - minOm;
  if (spread2t < 0.35 && spreadOm < 0.35) return undefined;
  const center2t = Number(((min2t + max2t) / 2).toFixed(3));
  const centerOm = Number(((minOm + maxOm) / 2).toFixed(3));
  const half2t = Math.max(0.8, Math.min(6, Number((spread2t / 2 + 0.9).toFixed(2))));
  const halfOm = Math.max(0.6, Math.min(8, Number((spreadOm / 2 + 1.0).toFixed(2))));
  return { center2t, centerOm, half2t, halfOm };
}
export function preset(mode: Mode, sample: Sample, current: Pose, previousOptics?: Optics): Plan {
  const silicon = sample === "silicon",
    phase = silicon ? "Si" : "STO";
  const { peak, planePeak, azimuth } =
    typeof sample === "object"
      ? stackCentres(sample)
      : {
          peak: braggAngle(phase, silicon ? [4, 0, 0] : [2, 0, 0], K_ALPHA1),
          planePeak: braggAngle(phase, silicon ? [0, 2, 2] : [0, 0, 2], K_ALPHA1),
          azimuth: 0,
        };
  let base = { ...flat },
    start = peak - 2.2,
    end = peak + 2.2,
    points = 241,
    rsmOmegaSpan = 0.3,
    rsmTwoThetaSpan = 0.4,
    rsmRows = 31;
  switch (mode) {
    case "symmetric":
      base.twoTheta = peak;
      base.omega = peak / 2;
      start = 10;
      end = 100;
      points = 4501;
      break;
    case "grazing":
      base.omega = 0.3;
      base.twoTheta = peak;
      start = 10;
      end = 80;
      points = 701;
      break;
    case "rocking":
      base.omega = peak / 2;
      base.twoTheta = peak;
      start = peak / 2 - 0.35;
      end = peak / 2 + 0.35;
      break;
    case "inplane":
    case "detector":
    case "azimuth":
      base = {
        ...flat,
        omega: 0.3,
        twoTheta: 0.3,
        twoThetaChi: planePeak,
        phi: planePeak / 2 + azimuth,
      };
      start = planePeak - 2;
      end = planePeak + 2;
      if (mode === "inplane") {
        start = 10;
        end = 100;
        points = 5626;
      }
      if (mode === "azimuth") {
        start = base.phi - 4;
        end = base.phi + 4;
      }
      break;
    case "xrr":
      start = 0.04;
      end = 6;
      base.omega = 0.2;
      base.twoTheta = 0.4;
      points = 401;
      break;
    case "height":
      start = Z_HALF_CUT - 0.5;
      end = Z_HALF_CUT + 0.5;
      points = 101;
      break;
    case "rsm": {
      const targetRsm = hasStrainedLayer(sample)
        ? asymmetricRsmCenter(sample)
        : multiDomainRsmCenter(sample, peak);
      if (targetRsm) {
        base.omega = targetRsm.centerOm;
        base.twoTheta = targetRsm.center2t;
        start = Number((targetRsm.center2t - targetRsm.half2t).toFixed(3));
        end = Number((targetRsm.center2t + targetRsm.half2t).toFixed(3));
        points = Math.max(61, Math.min(121, Math.round((end - start) / 0.05) + 1));
        rsmOmegaSpan = targetRsm.halfOm;
        rsmTwoThetaSpan = targetRsm.half2t;
        rsmRows = Math.max(35, Math.min(55, Math.round((targetRsm.halfOm * 2) / 0.2) + 1));
      } else {
        base.omega = peak / 2;
        base.twoTheta = peak;
        start = peak - 0.4;
        end = peak + 0.4;
        points = 61;
      }
      break;
    }
    case "inplaneRsm":
      base = {
        ...flat,
        omega: 0.3,
        twoTheta: 0.3,
        twoThetaChi: planePeak,
        phi: planePeak / 2 + azimuth,
      };
      start = planePeak - 2;
      end = planePeak + 2;
      points = 51;
      break;
    case "single":
      base = { ...current };
      start = Math.max(-5, base.omega - 0.5);
      end = Math.min(90, base.omega + 0.5);
      break;
  }
  return {
    mode,
    optics: opticsForMode(mode, previousOptics),
    base,
    axis: modes[mode].axis,
    start,
    end,
    points,
    omegaSpan: mode === "inplaneRsm" ? 2 : rsmOmegaSpan,
    twoThetaSpan: isRsmMode(mode) ? (mode === "inplaneRsm" ? 2 : rsmTwoThetaSpan) : undefined,
    rsmScan:
      mode === "rsm"
        ? "omegaStepTwoTheta"
        : mode === "inplaneRsm"
          ? "phiStepTwoThetaChiPhi"
          : undefined,
    stepRange: isRsmMode(mode) ? "relative" : undefined,
    stepStart: isRsmMode(mode) ? (mode === "inplaneRsm" ? -2 : -rsmOmegaSpan) : undefined,
    stepEnd: isRsmMode(mode) ? (mode === "inplaneRsm" ? 2 : rsmOmegaSpan) : undefined,
    rows: mode === "inplaneRsm" ? 21 : rsmRows,
    acquisition: "continuous",
    range: "absolute",
    step:
      mode === "inplane"
        ? 0.016
        : mode === "symmetric"
          ? 0.02
          : mode === "height"
            ? 0.01
            : undefined,
    speed: mode === "height" ? 0.1 : 3,
    dwell: 1,
    slit: 0.1,
  };
}

// In early session files the inclusive endpoints and point count defined the grid.
export function normalizePlan(plan: Plan): Plan {
  const acquisition = plan.acquisition === undefined ? ("continuous" as const) : plan.acquisition;
  const rsmScan = isRsmMode(plan.mode)
    ? rsmScanKind({ ...plan, acquisition })
    : plan.rsmScan;
  const stepAxis = isRsmMode(plan.mode)
    ? rsmStepAxis({ mode: plan.mode, rsmScan, acquisition })
    : undefined;
  const defaultStepRange: "absolute" | "relative" = stepAxis === "chi" ? "absolute" : "relative";
  const fallbackSpan =
    stepAxis === "twoTheta" || stepAxis === "twoThetaChi"
      ? (plan.twoThetaSpan ?? (plan.mode === "inplaneRsm" ? 2 : 0.4))
      : plan.omegaSpan;
  const migrated = {
    ...plan,
    acquisition,
    rsmScan:
      acquisition === "1d-single"
        ? ("twoThetaStepOmega" as const)
        : acquisition === "2d"
          ? ("chiStepTwoThetaOmega" as const)
          : rsmScan,
    twoThetaSpan: isRsmMode(plan.mode)
      ? (plan.twoThetaSpan ?? (plan.mode === "inplaneRsm" ? 2 : 0.4))
      : plan.twoThetaSpan,
    stepRange: isRsmMode(plan.mode) ? (plan.stepRange ?? defaultStepRange) : plan.stepRange,
    stepStart: isRsmMode(plan.mode)
      ? (plan.stepStart ?? (stepAxis === "chi" ? -5 : -fallbackSpan))
      : plan.stepStart,
    stepEnd: isRsmMode(plan.mode)
      ? (plan.stepEnd ?? (stepAxis === "chi" ? 65 : fallbackSpan))
      : plan.stepEnd,
    detectorWindow: is1DAcquisition(acquisition)
      ? (plan.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW)
      : plan.detectorWindow,
    detectorDistance: is2DAcquisition(acquisition)
      ? (plan.detectorDistance ?? HYPIX_2D_DEFAULT_DISTANCE)
      : plan.detectorDistance,
    range: plan.range === undefined ? ("absolute" as const) : plan.range,
    speed: plan.speed === undefined ? (plan.axis === "z" ? 0.1 : 3) : plan.speed,
    dwell: plan.dwell === undefined ? 1 : plan.dwell,
    slit: plan.slit === undefined ? 0.1 : plan.slit,
  };
  const { points, step } = planSummary(migrated);
  return { ...migrated, points, step };
}

function fitBounds(rawStart: number, rawEnd: number, targetStep: number, maxPoints: number) {
  let start = Number(rawStart.toFixed(4));
  let end = Number(rawEnd.toFixed(4));
  if (!Number.isFinite(start) || !Number.isFinite(end) || Math.abs(end - start) < 1e-6) {
    start = -0.4;
    end = 0.4;
  }
  const total = Math.abs(end - start);
  const points = Math.min(maxPoints, Math.max(2, Math.round(total / targetStep) + 1));
  const step = Number((total / (points - 1)).toPrecision(10));
  return { start, end, step, points };
}

/** Switch between SmartLab RSM scan sequences (out-of-plane 0D/1D/2D and in-plane 0D) while preserving independent bounds. */
export function switchRsmScan(plan: Plan, nextKind: RsmScan, pose: Pose): Plan {
  if (!isRsmMode(plan.mode)) return plan;
  if (plan.mode === "inplaneRsm") {
    const currentKind = rsmScanKind(plan);
    if (currentKind === nextKind) return plan;
    const nextIsPhiScan =
      nextKind === "twoThetaChiStepPhi" || nextKind === "twoThetaChiPhiStepPhi";
    const currentIsPhiScan = isPhiScanInPlaneRsm(plan);
    const curStep = rsmStepBounds({ ...plan, base: pose });
    if (nextIsPhiScan === currentIsPhiScan) {
      return {
        ...plan,
        rsmScan: nextKind,
        stepRange: curStep.mode,
        stepStart: curStep.rawStart,
        stepEnd: curStep.rawEnd,
      };
    }
    const rows = Math.max(2, plan.rows >= 2 ? plan.rows : 21);
    const maxPts = Math.max(2, Math.floor(25000 / rows));
    const grid = fitBounds(curStep.rawStart, curStep.rawEnd, 0.08, maxPts);
    return {
      ...plan,
      rsmScan: nextKind,
      axis: nextIsPhiScan ? "phi" : "twoThetaChi",
      range: curStep.mode,
      ...grid,
      stepRange: plan.range,
      stepStart: plan.start,
      stepEnd: plan.end,
      ...(nextIsPhiScan
        ? { twoThetaSpan: Number((Math.abs(plan.end - plan.start) / 2).toFixed(4)) || 2 }
        : { omegaSpan: Number((Math.abs(plan.end - plan.start) / 2).toFixed(4)) || 2 }),
      rows,
    };
  }
  if (nextKind === "chiStepTwoThetaOmega") {
    return switchAcquisition(plan, "2d", pose);
  }
  if (plan.acquisition === "2d") {
    const exited = switchAcquisition(plan, "continuous", pose);
    return switchRsmScan(exited, nextKind, pose);
  }
  const currentKind = rsmScanKind(plan);
  if (currentKind === nextKind && plan.acquisition !== "1d-single") return plan;
  const nextIsOmegaScan =
    nextKind === "twoThetaStepOmega" || nextKind === "twoThetaOmegaStepOmega";
  const currentIsOmegaScan = isOmegaScanRsm(plan);
  // Coupled 2θ/ω RSM sequences are 0D-only (1D strip integration requires fixed ω per 2θ sweep).
  let nextAcquisition = plan.acquisition;
  if (
    (nextKind === "omegaStepTwoThetaOmega" || nextKind === "twoThetaOmegaStepOmega") &&
    is1DAcquisition(nextAcquisition)
  ) {
    nextAcquisition = "continuous";
  } else if (nextKind === "omegaStepTwoTheta" && nextAcquisition === "1d-single") {
    nextAcquisition = "1d";
  }
  const curStep = rsmStepBounds({ ...plan, base: pose });
  // If scan axis and step axis stay the same (e.g. ω-step 2θ <-> ω-step 2θ/ω), keep both ranges intact.
  if (nextIsOmegaScan === currentIsOmegaScan) {
    return {
      ...plan,
      acquisition: nextAcquisition,
      rsmScan: nextKind,
      stepRange: curStep.mode,
      stepStart: curStep.rawStart,
      stepEnd: curStep.rawEnd,
    };
  }
  // Swapping step and scan axes: preserve each axis's own absolute/relative mode and asymmetric bounds.
  const oneDim = is1DAcquisition(nextAcquisition);
  const windowDeg = detectorWindowDeg(plan);
  if (nextIsOmegaScan) {
    // Previous scan axis (2θ) becomes the new step axis; previous step axis (ω) becomes the new scan axis.
    let stepMode = plan.range;
    let stepStart = plan.start;
    let stepEnd = plan.end;
    let span2t = Math.abs(stepEnd - stepStart);
    if (oneDim && span2t < windowDeg) {
      const mid = (stepStart + stepEnd) / 2;
      stepStart = Number((mid - windowDeg / 2).toFixed(4));
      stepEnd = Number((mid + windowDeg / 2).toFixed(4));
      span2t = windowDeg;
    }
    const bands = oneDim ? rsm1DBandCount(span2t, windowDeg) : Math.max(2, plan.rows >= 2 ? plan.rows : 31);
    const channels = oneDim ? detectorChannelCount(rsm1DBandSpan(span2t, windowDeg, bands)) : 1;
    const maxPts = Math.max(2, Math.floor(25000 / (oneDim ? channels * bands : bands)));
    let omStart = curStep.rawStart;
    let omEnd = curStep.rawEnd;
    if (oneDim && Math.abs(omEnd - omStart) < 1) {
      const mid = (omStart + omEnd) / 2;
      omStart = mid - 1;
      omEnd = mid + 1;
    }
    const grid = fitBounds(omStart, omEnd, oneDim ? 0.04 : 0.02, maxPts);
    return {
      ...plan,
      acquisition: nextAcquisition,
      rsmScan: nextKind,
      axis: "omega",
      range: curStep.mode,
      ...grid,
      stepRange: stepMode,
      stepStart,
      stepEnd,
      twoThetaSpan: Number((span2t / 2).toFixed(4)),
      rows: oneDim ? bands : Math.max(2, plan.rows >= 2 ? plan.rows : 31),
      speed: nextAcquisition === "1d" && plan.speed <= 3 ? 10 : plan.speed,
    };
  }
  // Previous scan axis (ω) becomes the new step axis; previous step axis (2θ) becomes the new scan axis.
  const rows = Math.max(2, plan.rows >= 2 ? plan.rows : 31);
  const maxPts = Math.max(2, Math.floor(25000 / rows));
  const grid = fitBounds(curStep.rawStart, curStep.rawEnd, 0.02, maxPts);
  return {
    ...plan,
    acquisition: nextAcquisition,
    rsmScan: nextKind,
    axis: "twoTheta",
    range: curStep.mode,
    ...grid,
    stepRange: plan.range,
    stepStart: plan.start,
    stepEnd: plan.end,
    omegaSpan: Number((Math.abs(plan.end - plan.start) / 2).toFixed(4)) || 0.3,
    rows,
  };
}

/** Switch acquisition mode while adapting RSM parameters cleanly between 0D, 1D and 2D modes. */
export function switchAcquisition(
  plan: Plan,
  acquisition: Plan["acquisition"],
  pose: Pose,
): Plan {
  if (acquisition === "1d" && !supports1D(plan.mode)) return plan;
  if (acquisition === "1d-single" && !supports1DSingle(plan.mode)) return plan;
  if (acquisition === "2d" && !supports2D(plan.mode)) return plan;
  const base: Plan = {
    ...plan,
    acquisition,
    optics: opticsForMode(plan.mode, plan.optics, acquisition),
    detectorWindow: is1DAcquisition(acquisition)
      ? (plan.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW)
      : plan.detectorWindow,
    detectorDistance: is2DAcquisition(acquisition)
      ? (plan.detectorDistance ?? HYPIX_2D_DEFAULT_DISTANCE)
      : plan.detectorDistance,
  };
  if (plan.mode === "rsm") {
    if (acquisition === "2d") {
      if (plan.acquisition === "2d") return base;
      const distance = base.detectorDistance ?? HYPIX_2D_DEFAULT_DISTANCE;
      const start = 20;
      const end = 80;
      const step = 0.3;
      const points = Math.round((end - start) / step) + 1;
      const bands = rsm2DChiStepCount(70, distance, end);
      return {
        ...base,
        rsmScan: "chiStepTwoThetaOmega",
        axis: "twoTheta",
        range: "absolute",
        start,
        end,
        step,
        points,
        stepRange: "absolute",
        stepStart: -5,
        stepEnd: 65,
        rows: bands,
        speed: 20,
        slit: Math.max(plan.slit, 0.5),
      };
    }
    if (plan.acquisition === "2d") {
      // Leaving 2D wide-area mode back to 0D/1D out-of-plane RSM around the current pose.
      const center2t =
        Number.isFinite(pose.twoTheta) && pose.twoTheta >= 5 && pose.twoTheta <= 150
          ? pose.twoTheta
          : 46.4718;
      const exited: Plan = {
        ...plan,
        acquisition: "continuous",
        optics: { inPlane: false },
        rsmScan: "omegaStepTwoTheta",
        axis: "twoTheta",
        range: "absolute",
        start: Number((center2t - 0.4).toFixed(4)),
        end: Number((center2t + 0.4).toFixed(4)),
        step: 0.02,
        points: 41,
        stepRange: "relative",
        stepStart: -0.3,
        stepEnd: 0.3,
        omegaSpan: 0.3,
        twoThetaSpan: 0.4,
        rows: 31,
        speed: 3,
      };
      return acquisition === "continuous" ? exited : switchAcquisition(exited, acquisition, pose);
    }
    const kind = rsmScanKind(plan);
    const curStep = rsmStepBounds({ ...plan, base: pose });
    // Coupled 2θ/ω RSM modes map to their fixed-ω 1D equivalents when switching to 1D.
    if (acquisition === "1d" && kind === "omegaStepTwoThetaOmega") {
      return {
        ...base,
        rsmScan: "omegaStepTwoTheta",
        stepRange: curStep.mode,
        stepStart: curStep.rawStart,
        stepEnd: curStep.rawEnd,
      };
    }
    if (acquisition === "1d-single") {
      const windowDeg = base.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW;
      const wasOmega = isOmegaScanRsm(plan);
      if (!wasOmega) {
        // Keep a non-"1d-single" acquisition during axis swap so switchRsmScan sees the previous 2θ-scan axis.
        const swapped = switchRsmScan(
          {
            ...plan,
            acquisition: "1d",
            rsmScan: "omegaStepTwoTheta",
            detectorWindow: windowDeg,
          },
          "twoThetaStepOmega",
          pose,
        );
        return { ...swapped, acquisition: "1d-single", dwell: plan.dwell > 0 ? plan.dwell : 1 };
      }
      let stepStart = curStep.rawStart;
      let stepEnd = curStep.rawEnd;
      let span2t = Math.abs(stepEnd - stepStart);
      if (span2t < windowDeg) {
        const mid = (stepStart + stepEnd) / 2;
        stepStart = Number((mid - windowDeg / 2).toFixed(4));
        stepEnd = Number((mid + windowDeg / 2).toFixed(4));
        span2t = windowDeg;
      }
      const bands = rsm1DBandCount(span2t, windowDeg);
      const channels = detectorChannelCount(rsm1DBandSpan(span2t, windowDeg, bands));
      const maxPts = Math.max(2, Math.floor(25000 / (channels * bands)));
      const grid = fitBounds(plan.start, plan.end, 0.04, maxPts);
      return {
        ...base,
        rsmScan: "twoThetaStepOmega",
        axis: "omega",
        ...grid,
        stepRange: curStep.mode,
        stepStart,
        stepEnd,
        twoThetaSpan: Number((span2t / 2).toFixed(4)),
        rows: bands,
        dwell: plan.dwell > 0 ? plan.dwell : 1,
      };
    }
    if (kind === "twoThetaStepOmega" || kind === "twoThetaOmegaStepOmega") {
      if (acquisition === "1d" && plan.acquisition !== "1d") {
        const windowDeg = base.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW;
        let stepStart = curStep.rawStart;
        let stepEnd = curStep.rawEnd;
        let span2t = Math.abs(stepEnd - stepStart);
        if (span2t < windowDeg) {
          const mid = (stepStart + stepEnd) / 2;
          stepStart = Number((mid - windowDeg / 2).toFixed(4));
          stepEnd = Number((mid + windowDeg / 2).toFixed(4));
          span2t = windowDeg;
        }
        const bands = rsm1DBandCount(span2t, windowDeg);
        const channels = detectorChannelCount(rsm1DBandSpan(span2t, windowDeg, bands));
        const maxPts = Math.max(2, Math.floor(25000 / (channels * bands)));
        let omStart = plan.start;
        let omEnd = plan.end;
        if (Math.abs(omEnd - omStart) < 1) {
          const mid = (omStart + omEnd) / 2;
          omStart = mid - 1;
          omEnd = mid + 1;
        }
        const grid = fitBounds(omStart, omEnd, 0.04, maxPts);
        return {
          ...base,
          rsmScan: "twoThetaStepOmega",
          axis: "omega",
          ...grid,
          stepRange: curStep.mode,
          stepStart,
          stepEnd,
          twoThetaSpan: Number((span2t / 2).toFixed(4)),
          rows: bands,
          speed: plan.speed <= 3 ? 10 : plan.speed,
        };
      }
      if (!is1DAcquisition(acquisition) && is1DAcquisition(plan.acquisition)) {
        const rows = 31;
        const maxPts = Math.max(2, Math.floor(25000 / rows));
        const grid = fitBounds(plan.start, plan.end, 0.02, maxPts);
        return {
          ...base,
          rsmScan: kind,
          axis: "omega",
          ...grid,
          stepRange: curStep.mode,
          stepStart: curStep.rawStart,
          stepEnd: curStep.rawEnd,
          twoThetaSpan: Number((curStep.span / 2).toFixed(4)) || 0.4,
          rows,
        };
      }
    }
  }
  return base;
}

export function planSummary(plan: Plan) {
  const { mode, speed, dwell, slit, acquisition, range } = plan;
  if (
    !["continuous", "step", "1d", "1d-single", "2d"].includes(acquisition) ||
    !["absolute", "relative"].includes(range)
  )
    throw Error("スキャンモードと範囲指定を確認してください。");
  if (plan.stepRange !== undefined && !["absolute", "relative"].includes(plan.stepRange))
    throw Error("ステップ軸の範囲指定を確認してください。");
  if (acquisition === "1d" && !supports1D(mode))
    throw Error("このスキャン軸では 1D モードを使用できません。");
  if (acquisition === "1d-single" && !supports1DSingle(mode))
    throw Error("1D シングル露光は RSM（逆格子マップ）でのみ使用できます。");
  if (acquisition === "2d" && !supports2D(mode))
    throw Error("2D スキャンは RSM（逆格子マップ）でのみ使用できます。");
  if (mode === "rsm" && is1DAcquisition(acquisition) && isCoupledRsm(plan))
    throw Error("1D モードの RSM では ωステップ 2θスキャン または 2θステップ ωスキャンを選択してください。");
  if (![speed, dwell, slit].every((n) => Number.isFinite(n) && n > 0))
    throw Error("スピード・計数時間・入射スリットには正の有限数を指定してください。");
  const oneDim = is1DAcquisition(acquisition);
  const twoDim = is2DRsm(plan);
  const distanceMm = twoDim ? detectorDistanceMm(plan) : 0;
  if (twoDim && (!Number.isFinite(distanceMm) || distanceMm < 150 || distanceMm > 300))
    throw Error("2D 検出器距離は 150 ～ 300 mm の範囲で指定してください。");
  const windowDeg = oneDim
    ? detectorWindowDeg(plan)
    : twoDim
      ? detector2DTwoThetaWindow(distanceMm)
      : 0;
  const chiWindowDeg = twoDim ? detector2DChiWindow(distanceMm) : 0;
  if (
    oneDim &&
    (!Number.isFinite(windowDeg) ||
      windowDeg < HYPIX_1D_MIN_WINDOW ||
      windowDeg > HYPIX_1D_MAX_WINDOW)
  )
    throw Error(
      `1D 検出器開口幅は ${HYPIX_1D_MIN_WINDOW} ～ ${HYPIX_1D_MAX_WINDOW}° の範囲で指定してください。`,
    );
  const offset = range === "relative" ? plan.base[plan.axis] : 0;
  const start = plan.start + offset,
    end = plan.end + offset;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end)
    throw Error("開始と終了には異なる有限数を指定してください。");
  const span = Math.abs(plan.end - plan.start);
  const step = plan.step === undefined ? span / (plan.points - 1) : plan.step;
  if (!Number.isFinite(step) || step <= 0)
    throw Error("ステップには正の有限数を指定してください。");
  const intervals = span / step;
  const points = plan.step === undefined ? plan.points : Math.round(intervals) + 1;
  const rsm = isRsmMode(mode);
  const rsmKind = rsmScanKind(plan);
  const oneDimSingle = acquisition === "1d-single";
  const oneDimOmegaRsm = is1DOmegaRsm(plan);
  const oneDimTwoThetaRsm = is1DTwoThetaRsm(plan);
  const stepBounds = rsm ? rsmStepBounds(plan) : undefined;
  const stepAxisName =
    rsmKind === "twoThetaOmegaStepOmega"
      ? "2θ/ω"
      : rsmKind === "twoThetaChiPhiStepPhi"
        ? "2θχ/φ"
        : stepBounds
          ? axes[stepBounds.axis].symbol
          : "ω";
  if (stepBounds) {
    if (
      !Number.isFinite(stepBounds.start) ||
      !Number.isFinite(stepBounds.end) ||
      (!twoDim && stepBounds.span <= 0)
    )
      throw Error(`RSM の ${stepAxisName} 開始と終了には異なる有限数を指定してください。`);
  }
  const bands = oneDimOmegaRsm
    ? rsm1DBandCount(stepBounds!.span, windowDeg)
    : twoDim
      ? rsm2DChiStepCount(stepBounds!.span, distanceMm, Math.max(Math.abs(start), Math.abs(end)))
      : 1;
  const bandSpan = oneDimOmegaRsm
    ? rsm1DBandSpan(stepBounds!.span, windowDeg, bands)
    : twoDim
      ? chiWindowDeg
      : windowDeg;
  const channels = oneDim
    ? detectorChannelCount(bandSpan)
    : twoDim
      ? rsm2DChannelCount(distanceMm)
      : 1;
  const multiBand = oneDimOmegaRsm || twoDim;
  const rows = multiBand ? bands * points : rsm ? plan.rows : 1;
  const totalPoints = multiBand ? bands * points * channels : points * rows;
  if (
    !Number.isInteger(points) ||
    points < 2 ||
    !Number.isSafeInteger(totalPoints) ||
    totalPoints > 25000
  )
    throw Error(
      twoDim && Number.isInteger(points) && points >= 2 && totalPoints > 25000
        ? `2D-RSM は合計25,000点以内で指定してください（現在 χ ${bands} ステップ × 2θ/ω ${points} × ${channels} ch = ${totalPoints.toLocaleString("ja-JP")} 点）。`
        : oneDimOmegaRsm && Number.isInteger(points) && points >= 2 && totalPoints > 25000
          ? `1D-RSM は合計25,000点以内で指定してください（現在 2θ ${bands} スキャン × ω ${points} × ${channels} ch = ${totalPoints.toLocaleString("ja-JP")} 点）。`
          : "1行に2点以上、1走査は合計25,000点以内で指定してください。",
    );
  if (Math.abs(intervals - (points - 1)) > 1e-7)
    throw Error("開始から終了までがステップ幅の整数倍になるように設定してください。");
  if (rsm && !multiBand) {
    if (!Number.isInteger(rows) || rows < 2)
      throw Error(`RSM の ${stepAxisName} 行数は2行以上を指定してください。`);
  }
  const intervalSeconds = acquisition === "step" || oneDimSingle ? dwell : (60 * step) / speed;
  // 1D-TDI and 2D-TDI scans sweep an extra W_2θ overrun so edge bins receive full integration.
  const oneDimTdi = acquisition === "1d" && !oneDimOmegaRsm;
  const seconds =
    acquisition === "step"
      ? totalPoints * dwell
      : oneDimSingle
        ? bands * points * dwell
        : oneDimOmegaRsm
          ? ((60 * span) / speed) * bands
          : twoDim
            ? ((60 * (span + windowDeg)) / speed) * bands
            : oneDimTdi
              ? ((60 * (span + windowDeg)) / speed) * rows
              : ((60 * span) / speed) * rows;
  // Coupled 2θ/ω scans (1D symmetric and 2D χ-step 2θ/ω) remain rocking-limited for single crystals,
  // so effectiveExposureSeconds stays intervalSeconds while total seconds includes the W_2θ overrun.
  const effectiveExposureSeconds = oneDimSingle
    ? dwell
    : oneDimTdi && (oneDimTwoThetaRsm || mode === "grazing")
      ? (60 * windowDeg) / speed
      : intervalSeconds;
  if (
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    !Number.isFinite(intervalSeconds) ||
    intervalSeconds <= 0
  )
    throw Error("測定所要時間を計算できません。ステップ・スピード・計数時間を確認してください。");
  return {
    start,
    end,
    step,
    stepStart: stepBounds?.start,
    stepEnd: stepBounds?.end,
    points,
    bands,
    bandSpan,
    rows,
    channels,
    detectorWindow: windowDeg,
    detectorDistance: distanceMm,
    chiWindow: chiWindowDeg,
    totalPoints,
    intervalSeconds,
    effectiveExposureSeconds,
    seconds,
  };
}

export function pointTimeSeconds(
  plan: Plan,
  summary: ReturnType<typeof planSummary>,
  index: number,
) {
  if (is1DOmegaRsm(plan) || is2DRsm(plan)) {
    const stepRow = Math.floor(index / summary.channels);
    if (plan.acquisition === "1d-single") return (stepRow + 1) * summary.intervalSeconds;
    const band = Math.floor(stepRow / summary.points);
    const localStep = stepRow % summary.points;
    if (is2DRsm(plan)) {
      const bandDuration = summary.seconds / summary.bands;
      const overrunHalf = (60 * (summary.detectorWindow / 2)) / plan.speed;
      return band * bandDuration + overrunHalf + localStep * summary.intervalSeconds;
    }
    const bandDuration = (summary.points - 1) * summary.intervalSeconds;
    return band * bandDuration + localStep * summary.intervalSeconds;
  }
  if (plan.acquisition === "step") return (index + 1) * summary.intervalSeconds;
  if (is1DTwoThetaRsm(plan)) {
    const row = Math.floor(index / summary.points);
    const col = index % summary.points;
    const rowDuration = summary.seconds / summary.rows;
    const overrunHalf = (60 * (summary.detectorWindow / 2)) / plan.speed;
    return row * rowDuration + overrunHalf + col * summary.intervalSeconds;
  }
  return (index - Math.floor(index / summary.points)) * summary.intervalSeconds;
}

export function scanPoseAt(plan: Plan, x: number, row = 0, channelOffsetDeg = 0): Pose {
  const { mode, base, rows } = plan;
  if (mode === "inplaneRsm") {
    const kind = rsmScanKind(plan);
    const bounds = rsmStepBounds(plan);
    const t = rows <= 1 ? 0.5 : row / (rows - 1);
    const rowDelta = bounds.deltaStart + (bounds.deltaEnd - bounds.deltaStart) * t;
    if (kind === "phiStepTwoThetaChiPhi") {
      // In-plane RSM: φ-step, 2θχ/φ coupled scan.
      const p = {
        ...base,
        twoThetaChi: x,
        phi: base.phi + (x - base.twoThetaChi) / 2 + rowDelta,
      };
      validatePose(p);
      return p;
    }
    if (kind === "phiStepTwoThetaChi") {
      // In-plane RSM: φ-step, 2θχ scan.
      const p = { ...base, twoThetaChi: x, phi: base.phi + rowDelta };
      validatePose(p);
      return p;
    }
    if (kind === "twoThetaChiPhiStepPhi") {
      // In-plane RSM: 2θχ/φ coupled step, φ scan.
      const p = {
        ...base,
        twoThetaChi: base.twoThetaChi + rowDelta,
        phi: x + rowDelta / 2,
      };
      validatePose(p);
      return p;
    }
    // In-plane RSM: 2θχ-step, φ scan.
    const p = { ...base, twoThetaChi: base.twoThetaChi + rowDelta, phi: x };
    validatePose(p);
    return p;
  }
  if (mode === "rsm") {
    const kind = rsmScanKind(plan);
    const bounds = rsmStepBounds(plan);
    if (is2DRsm(plan)) {
      const dist = detectorDistanceMm(plan);
      const offset = plan.range === "relative" ? base[plan.axis] : 0;
      const maxTwoTheta = Math.max(Math.abs(plan.start + offset), Math.abs(plan.end + offset));
      const bands = rsm2DChiStepCount(bounds.span, dist, maxTwoTheta);
      const chi =
        bands <= 1
          ? (bounds.start + bounds.end) / 2
          : bounds.start + ((bounds.end - bounds.start) * row) / (bands - 1);
      const omega = x / 2 + (base.omega - base.twoTheta / 2);
      const thetaDNominal = x - omega;
      const w2t = detector2DTwoThetaWindow(dist);
      const delta2t = rsm2DPixelDeltaTwoTheta(omega, thetaDNominal, channelOffsetDeg, w2t);
      const p = {
        ...base,
        chi,
        omega,
        twoTheta: x + delta2t,
        twoThetaChi: channelOffsetDeg,
      };
      validatePose(p);
      return p;
    }
    if (is1DOmegaRsm(plan)) {
      const w = detectorWindowDeg(plan);
      const bands = rsm1DBandCount(bounds.span, w);
      const center2t = rsm1DBandCenter(bounds.min, bounds.max, w, row, bands);
      const p = { ...base, omega: x, twoTheta: center2t + channelOffsetDeg };
      validatePose(p);
      return p;
    }
    const t = rows <= 1 ? 0.5 : row / (rows - 1);
    const rowDelta = bounds.deltaStart + (bounds.deltaEnd - bounds.deltaStart) * t;
    if (kind === "omegaStepTwoThetaOmega") {
      // 0D SmartLab RSM: ω-step, 2θ/ω coupled scan.
      const omega = x / 2 + (base.omega - base.twoTheta / 2) + rowDelta;
      const p = { ...base, omega, twoTheta: x + channelOffsetDeg };
      validatePose(p);
      return p;
    }
    if (kind === "twoThetaOmegaStepOmega") {
      // 0D SmartLab RSM: 2θ/ω coupled step, ω scan.
      const p = {
        ...base,
        omega: x + rowDelta / 2,
        twoTheta: base.twoTheta + rowDelta + channelOffsetDeg,
      };
      validatePose(p);
      return p;
    }
    if (kind === "twoThetaStepOmega") {
      const p = { ...base, omega: x, twoTheta: base.twoTheta + rowDelta + channelOffsetDeg };
      validatePose(p);
      return p;
    }
    // Default SmartLab RSM: ω-step 2θ-scan (fixed ω per row, scanning 2θ).
    const p = { ...base, omega: base.omega + rowDelta, twoTheta: x + channelOffsetDeg };
    validatePose(p);
    return p;
  }
  const p = { ...base, [plan.axis]: x };
  if (mode === "symmetric" || mode === "xrr")
    p.omega = x / 2 + (base.omega - base.twoTheta / 2);
  if (mode === "inplane") p.phi = base.phi + (x - base.twoThetaChi) / 2;
  if (channelOffsetDeg !== 0) p.twoTheta += channelOffsetDeg;
  validatePose(p);
  return p;
}

export function planPoints(plan: Plan) {
  const summary = planSummary(plan);
  const { start, end, step, points, bands, bandSpan, rows, channels } = summary;
  const result: { x: number; row: number; pose: Pose }[] = [];
  const increment = Math.sign(end - start) * step;
  if (is1DOmegaRsm(plan) || is2DRsm(plan)) {
    for (let band = 0; band < bands; band++) {
      for (let i = 0; i < points; i++) {
        const coord = i === points - 1 ? end : start + i * increment;
        const row = band * points + i;
        for (let ch = 0; ch < channels; ch++) {
          const delta = -bandSpan / 2 + (bandSpan * ch) / (channels - 1);
          result.push({ x: coord, row, pose: scanPoseAt(plan, coord, band, delta) });
        }
      }
    }
    return result;
  }
  for (let row = 0; row < rows; row++)
    for (let i = 0; i < points; i++) {
      const x = i === points - 1 ? end : start + i * increment;
      result.push({ x, row, pose: scanPoseAt(plan, x, row) });
    }
  return result;
}
/** Sample a non-negative integer from Poisson(lambda) (exact Knuth for small λ, Gaussian approx for λ >= 30). */
export function samplePoisson(lambda: number, rng: () => number = Math.random): number {
  if (!(lambda > 0)) return 0;
  if (lambda < 30) {
    const l = Math.exp(-lambda);
    let k = 0,
      p = 1;
    do {
      k++;
      p *= Math.max(1e-12, rng());
    } while (p > l);
    return k - 1;
  }
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * z));
}

/** Apply realistic photon-counting Poisson shot noise for a given per-point exposure time (seconds). */
export function applyCountingNoise(
  rateCps: number,
  exposureSeconds: number,
  rng: () => number = Math.random,
): number {
  const t = Math.max(1e-3, exposureSeconds);
  return samplePoisson(Math.max(0, rateCps) * t, rng) / t;
}

export function pointExposureSeconds(plan: Plan, summary: ReturnType<typeof planSummary>): number {
  if (plan.acquisition === "1d-single") return summary.intervalSeconds;
  if (is1DTwoThetaRsm(plan) || (plan.acquisition === "1d" && plan.mode === "grazing")) {
    return summary.effectiveExposureSeconds;
  }
  return summary.intervalSeconds;
}

export function measure(
  point: { x: number; row: number; pose: Pose },
  sample: Sample,
  spectrum: Spectrum,
  slit = 0.1,
  mount: SampleMount = alignedMount,
  broadening?: ResolutionBroadening,
  noiseExposureSeconds?: number,
): ScanPoint {
  const g = geometry(point.pose, K_ALPHA1, mount);
  const expected = intensity(point.pose, sample, spectrum, slit, mount, broadening);
  const rate =
    noiseExposureSeconds !== undefined && noiseExposureSeconds > 0
      ? applyCountingNoise(expected, noiseExposureSeconds)
      : expected;
  return {
    ...point,
    q: g.q,
    alpha: g.alpha,
    beta: g.beta,
    rate,
  };
}
// Exact flat-mount inverse with equal incident and exit angles. Resolve both detector branches.
export function bisectReflection(phase: Phase, hkl: Vec, sample?: Sample): Pose {
  braggAngle(phase, hkl, K_ALPHA1, sample);
  return bisectVector(reciprocalVector(phase, hkl, sample));
}
export function bisectVector(q: Vec, wavelength = K_ALPHA1): Pose {
  const length = Math.hypot(...q);
  if (
    !Number.isFinite(wavelength) ||
    wavelength <= 0 ||
    !Number.isFinite(length) ||
    length <= 0 ||
    length * wavelength > 4 * Math.PI
  )
    throw Error("この反射は指定波長の Ewald 球に到達しません。");
  const k = (2 * Math.PI) / wavelength,
    alpha = asinDeg(q[2] / (2 * k));
  if (alpha < 0 || alpha >= 89.99) throw Error("この反射は上面の対称入出射配置に入りません。");
  const xy = Math.hypot(q[0], q[1]),
    w = alpha * rad;
  if (xy < 1e-8) {
    const p = { ...flat, omega: alpha, twoTheta: 2 * alpha };
    validatePose(p);
    return p;
  }
  const targetX = (-(Math.hypot(...q) ** 2) / (2 * k) + Math.sin(w) * q[2]) / Math.cos(w);
  if (Math.abs(targetX) > xy + 1e-9) throw Error("対称入出射条件に解がありません。");
  for (const sign of [-1, 1]) {
    const y = sign * Math.sqrt(Math.max(0, xy ** 2 - targetX ** 2));
    const phi = Math.atan2(q[1], q[0]) / rad - Math.atan2(y, targetX) / rad;
    const lab = rotZ(q, -phi);
    const out: Vec = [Math.cos(w) + lab[0] / k, lab[1] / k, -Math.sin(w) + lab[2] / k];
    const delta = -asinDeg(out[1]),
      elevation = Math.atan2(out[2], out[0]) / rad;
    for (const [gamma, thetaD] of [
      [delta, elevation],
      [delta >= 0 ? 180 - delta : -180 - delta, elevation - 180],
    ]) {
      const p = {
        ...flat,
        omega: alpha,
        twoTheta: alpha + thetaD,
        twoThetaChi: gamma,
        phi: ((phi + 540) % 360) - 180,
      };
      try {
        validatePose(p);
      } catch {
        continue;
      }
      if (Math.hypot(...geometry(p, wavelength).q.map((n, i) => n - q[i])) < 1e-7) return p;
    }
  }
  throw Error("可動範囲内でこの反射に到達できません。");
}
export function csv(scan: Scan) {
  const keys = Object.keys(axes) as Axis[];
  const plan = normalizePlan(scan.plan);
  const summary = planSummary(plan);
  const parts = opticalTrains[mountedTrain(plan.optics ?? opticsForMode(plan.mode))];
  // The complete stack is stored once, with embedded newlines JSON-escaped;
  // use standard CSV quoting for arbitrary CIF text and specimen names.
  const stack = typeof scan.sample === "object" ? JSON.stringify(scan.sample) : "";
  const quote = (s: string) => (/[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s);
  return [
    [
      "sample",
      "spectrum",
      "mode",
      "complete",
      "row",
      "scan_coordinate",
      ...keys,
      "alpha_deg",
      "beta_deg",
      "Qx_A-1",
      "Qy_A-1",
      "Qz_A-1",
      "model_cps",
      "incident_collimator",
      "receiving_unit_1",
      "receiving_unit_2",
      "acquisition_mode",
      "range_mode",
      "range_start",
      "range_end",
      "axis_unit",
      "step_width",
      "speed_per_min",
      "dwell_s",
      "incident_slit_mm",
      "attenuator",
      "elapsed_s",
      "exposure_s",
      "model_counts",
      "detector_window_deg",
      "stack_json",
    ].join(","),
    ...scan.data.map((d, i) => {
      const oneDimOmegaRsm = is1DOmegaRsm(plan);
      const oneDimTwoThetaRsm = is1DTwoThetaRsm(plan);
      const twoDimRsm = is2DRsm(plan);
      const col = oneDimOmegaRsm || twoDimRsm ? d.row % summary.points : i % summary.points;
      const lastCol = summary.points - 1;
      // Continuous samples at each row's endpoints cover half a bin; fixed-ω 1D-TDI
      // and 2D-TDI integrate across the detector's 2θ opening.
      const exposure =
        plan.acquisition === "1d-single"
          ? summary.intervalSeconds
          : oneDimTwoThetaRsm || (plan.acquisition === "1d" && plan.mode === "grazing")
            ? summary.effectiveExposureSeconds
            : (plan.acquisition === "continuous" ||
                  plan.acquisition === "1d" ||
                  twoDimRsm) &&
                (col === 0 || col === lastCol)
              ? summary.intervalSeconds / 2
              : summary.intervalSeconds;
      return [
        typeof scan.sample === "string" ? scan.sample : quote(sampleName(scan.sample)),
        scan.spectrum,
        scan.plan.mode,
        scan.complete,
        d.row,
        d.x,
        ...keys.map((k) => d.pose[k]),
        d.alpha,
        d.beta,
        ...d.q,
        d.rate,
        parts.incident,
        ...parts.receiving,
        plan.acquisition,
        plan.range,
        plan.start,
        plan.end,
        axes[plan.axis].unit,
        summary.step,
        plan.acquisition === "step" || plan.acquisition === "1d-single" ? "" : plan.speed,
        plan.acquisition === "step" || plan.acquisition === "1d-single" ? plan.dwell : "",
        plan.slit,
        "none",
        pointTimeSeconds(plan, summary, i),
        exposure,
        d.rate * exposure,
        is1DAcquisition(plan.acquisition) || is2DAcquisition(plan.acquisition)
          ? summary.detectorWindow
          : "",
        i === 0 ? quote(stack) : "",
      ].join(",");
    }),
  ].join("\n");
}

/** Interpolated half-height width around the strongest sampled local maximum. */
export function peakWidth(data: ScanPoint[]) {
  if (data.length < 3) return;
  let index = 0,
    background = data[0].rate;
  for (let i = 1; i < data.length; i++) {
    if (data[i].rate > data[index].rate) index = i;
    background = Math.min(background, data[i].rate);
  }
  if (index === 0 || index === data.length - 1) return;
  const peak = data[index],
    half = (peak.rate + background) / 2;
  const crossing = (step: number) => {
    for (let i = index + step; i >= 0 && i < data.length; i += step) {
      const a = data[i],
        b = data[i - step];
      if (a.rate <= half && b.rate > half)
        return a.x + ((b.x - a.x) * (half - a.rate)) / (b.rate - a.rate);
    }
  };
  const left = crossing(-1),
    right = crossing(1);
  return {
    x: peak.x,
    rate: peak.rate,
    width: left === undefined || right === undefined ? undefined : Math.abs(right - left),
  };
}

export const OVERLAY_COLORS = [
  "#6b7280",
  "#9ca3af",
  "#b8480d",
  "#00798a",
  "#874b83",
  "#377a44",
  "#946b16",
] as const;

export interface OverlayEntry {
  index: number;
  scan: Scan;
  color: string;
  /** True for the up to 2 most recent compatible scans immediately preceding the active scan. */
  defaultVisible: boolean;
}

/** Return compatible non-RSM history scans sharing the active scan's mode and axis for 1D overlay. */
export function compatibleOverlayScans(scans: readonly Scan[], activeIndex: number): OverlayEntry[] {
  const active = scans[activeIndex];
  if (!active || isRsmMode(active.plan.mode)) return [];
  const preceding: { index: number; scan: Scan }[] = [];
  const following: { index: number; scan: Scan }[] = [];
  for (let i = scans.length - 1; i >= 0; i--) {
    if (i === activeIndex) continue;
    const sc = scans[i];
    if (
      !sc.data.length ||
      isRsmMode(sc.plan.mode) ||
      sc.plan.mode !== active.plan.mode ||
      sc.plan.axis !== active.plan.axis
    )
      continue;
    if (i < activeIndex) preceding.push({ index: i, scan: sc });
    else following.push({ index: i, scan: sc });
  }
  const ordered = [...preceding, ...following];
  let defaultCount = 0;
  let accentCount = 0;
  return ordered.map((item) => {
    const isDefault = item.index < activeIndex && defaultCount < 2;
    const color = isDefault
      ? OVERLAY_COLORS[defaultCount++]
      : OVERLAY_COLORS[2 + (accentCount++ % (OVERLAY_COLORS.length - 2))];
    return {
      index: item.index,
      scan: item.scan,
      color,
      defaultVisible: isDefault,
    };
  });
}
