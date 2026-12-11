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
import { sampleName, type FilmStack } from "./stack.ts";
import { reflections, braggAngle, reciprocalVector, type Phase, type Sample } from "./crystal.ts";
import { intensity, type Spectrum } from "./intensity.ts";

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
  single: { name: "任意軸", label: "1軸", axis: "omega" },
} as const;
export type Mode = keyof typeof modes;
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

export type RsmScan =
  | "omegaStepTwoTheta"
  | "omegaStepTwoThetaOmega"
  | "twoThetaStepOmega"
  | "twoThetaOmegaStepOmega";
export const rsmScans: Record<RsmScan, string> = {
  omegaStepTwoTheta: "ωステップ, 2θスキャン",
  omegaStepTwoThetaOmega: "ωステップ, 2θ/ωスキャン",
  twoThetaStepOmega: "2θステップ, ωスキャン",
  twoThetaOmegaStepOmega: "2θ/ωステップ, ωスキャン",
};

export function supports1D(mode: Mode): boolean {
  return mode === "rsm" || mode === "symmetric" || mode === "grazing";
}
export function supports1DSingle(mode: Mode): boolean {
  return mode === "rsm";
}
export function is1DAcquisition(acquisition: Plan["acquisition"]): boolean {
  return acquisition === "1d" || acquisition === "1d-single";
}
export function rsmScanKind(plan: Pick<Plan, "rsmScan">): RsmScan {
  return plan.rsmScan ?? "omegaStepTwoTheta";
}
export function isCoupledRsm(plan: Pick<Plan, "rsmScan">): boolean {
  const kind = rsmScanKind(plan);
  return kind === "omegaStepTwoThetaOmega" || kind === "twoThetaOmegaStepOmega";
}
export function isOmegaScanRsm(plan: Pick<Plan, "rsmScan" | "acquisition">): boolean {
  const kind = rsmScanKind(plan);
  return (
    plan.acquisition === "1d-single" ||
    kind === "twoThetaStepOmega" ||
    kind === "twoThetaOmegaStepOmega"
  );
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
export function rsmExpectedAxis(plan: Pick<Plan, "rsmScan" | "acquisition">): Axis {
  return isOmegaScanRsm(plan) ? "omega" : "twoTheta";
}
export function rsmStepAxis(plan: Pick<Plan, "rsmScan" | "acquisition">): "omega" | "twoTheta" {
  return isOmegaScanRsm(plan) ? "twoTheta" : "omega";
}
/** Resolve RSM step-axis bounds (absolute angles & deltas relative to plan.base) with legacy fallback. */
export function rsmStepBounds(plan: Plan) {
  const axis = rsmStepAxis(plan);
  const mode: "absolute" | "relative" = plan.stepRange ?? "relative";
  const fallbackSpan = axis === "twoTheta" ? rsmTwoThetaSpan(plan) : plan.omegaSpan;
  const rawStart = plan.stepStart ?? -fallbackSpan;
  const rawEnd = plan.stepEnd ?? fallbackSpan;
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
}
export const opticalTrains = {
  outOfPlane: { incident: "Soller slit open", receiving: ["PSA open", "Soller slit 2.5 deg"] },
  inPlane: {
    incident: "In-plane PSC 0.5deg (short)",
    receiving: ["PSA open", "In-plane PSA 0.5deg"],
  },
} as const;
export type OpticalTrain = keyof typeof opticalTrains;
export function mountedTrain(optics: Optics): OpticalTrain {
  return optics.inPlane ? "inPlane" : "outOfPlane";
}
export function opticsForMode(mode: Mode, previous?: Optics): Optics {
  const inPlane =
    mode === "single" || mode === "height"
      ? (previous?.inPlane ?? false)
      : mode === "inplane" || mode === "detector" || mode === "azimuth";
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
  acquisition: "continuous" | "step" | "1d" | "1d-single";
  detectorWindow?: number;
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
    points = 241;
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
    case "rsm":
      base.omega = peak / 2;
      base.twoTheta = peak;
      start = peak - 0.4;
      end = peak + 0.4;
      points = 61;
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
    omegaSpan: 0.3,
    twoThetaSpan: mode === "rsm" ? 0.4 : undefined,
    rsmScan: mode === "rsm" ? "omegaStepTwoTheta" : undefined,
    stepRange: mode === "rsm" ? "relative" : undefined,
    stepStart: mode === "rsm" ? -0.3 : undefined,
    stepEnd: mode === "rsm" ? 0.3 : undefined,
    rows: 31,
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
  const rsmScan =
    plan.mode === "rsm" ? (plan.rsmScan ?? ("omegaStepTwoTheta" as const)) : plan.rsmScan;
  const migrated = {
    ...plan,
    acquisition,
    rsmScan:
      acquisition === "1d-single"
        ? ("twoThetaStepOmega" as const)
        : rsmScan,
    twoThetaSpan: plan.mode === "rsm" ? (plan.twoThetaSpan ?? 0.4) : plan.twoThetaSpan,
    stepRange: plan.mode === "rsm" ? (plan.stepRange ?? ("relative" as const)) : plan.stepRange,
    stepStart:
      plan.mode === "rsm"
        ? (plan.stepStart ??
          -(isOmegaScanRsm({ rsmScan, acquisition }) ? (plan.twoThetaSpan ?? 0.4) : plan.omegaSpan))
        : plan.stepStart,
    stepEnd:
      plan.mode === "rsm"
        ? (plan.stepEnd ??
          (isOmegaScanRsm({ rsmScan, acquisition }) ? (plan.twoThetaSpan ?? 0.4) : plan.omegaSpan))
        : plan.stepEnd,
    detectorWindow: is1DAcquisition(acquisition)
      ? (plan.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW)
      : plan.detectorWindow,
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

/** Switch between the 4 SmartLab RSM scan sequences while preserving independent absolute/relative & asymmetric bounds. */
export function switchRsmScan(plan: Plan, nextKind: RsmScan, pose: Pose): Plan {
  if (plan.mode !== "rsm") return plan;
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

/** Switch acquisition mode while adapting RSM parameters cleanly between 0D, 1D continuous and 1D single exposure. */
export function switchAcquisition(
  plan: Plan,
  acquisition: Plan["acquisition"],
  pose: Pose,
): Plan {
  if (acquisition === "1d" && !supports1D(plan.mode)) return plan;
  if (acquisition === "1d-single" && !supports1DSingle(plan.mode)) return plan;
  const base: Plan = {
    ...plan,
    acquisition,
    detectorWindow: is1DAcquisition(acquisition)
      ? (plan.detectorWindow ?? HYPIX_1D_DEFAULT_WINDOW)
      : plan.detectorWindow,
  };
  if (plan.mode === "rsm") {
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
    !["continuous", "step", "1d", "1d-single"].includes(acquisition) ||
    !["absolute", "relative"].includes(range)
  )
    throw Error("スキャンモードと範囲指定を確認してください。");
  if (plan.stepRange !== undefined && !["absolute", "relative"].includes(plan.stepRange))
    throw Error("ステップ軸の範囲指定を確認してください。");
  if (acquisition === "1d" && !supports1D(mode))
    throw Error("このスキャン軸では 1D モードを使用できません。");
  if (acquisition === "1d-single" && !supports1DSingle(mode))
    throw Error("1D シングル露光は RSM（逆格子マップ）でのみ使用できます。");
  if (mode === "rsm" && is1DAcquisition(acquisition) && isCoupledRsm(plan))
    throw Error("1D モードの RSM では ωステップ 2θスキャン または 2θステップ ωスキャンを選択してください。");
  if (![speed, dwell, slit].every((n) => Number.isFinite(n) && n > 0))
    throw Error("スピード・計数時間・入射スリットには正の有限数を指定してください。");
  const oneDim = is1DAcquisition(acquisition);
  const windowDeg = oneDim ? detectorWindowDeg(plan) : 0;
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
  const rsmKind = rsmScanKind(plan);
  const oneDimSingle = acquisition === "1d-single";
  const oneDimOmegaRsm = is1DOmegaRsm(plan);
  const oneDimTwoThetaRsm = is1DTwoThetaRsm(plan);
  const stepBounds = mode === "rsm" ? rsmStepBounds(plan) : undefined;
  if (stepBounds) {
    const stepAxisName =
      rsmKind === "twoThetaOmegaStepOmega"
        ? "2θ/ω"
        : stepBounds.axis === "twoTheta"
          ? "2θ"
          : "ω";
    if (!Number.isFinite(stepBounds.start) || !Number.isFinite(stepBounds.end) || stepBounds.span <= 0)
      throw Error(`RSM の ${stepAxisName} 開始と終了には異なる有限数を指定してください。`);
  }
  const bands = oneDimOmegaRsm ? rsm1DBandCount(stepBounds!.span, windowDeg) : 1;
  const bandSpan = oneDimOmegaRsm ? rsm1DBandSpan(stepBounds!.span, windowDeg, bands) : windowDeg;
  const channels = oneDim ? detectorChannelCount(bandSpan) : 1;
  const rows = oneDimOmegaRsm ? bands * points : mode === "rsm" ? plan.rows : 1;
  const totalPoints = oneDimOmegaRsm ? bands * points * channels : points * rows;
  if (
    !Number.isInteger(points) ||
    points < 2 ||
    !Number.isSafeInteger(totalPoints) ||
    totalPoints > 25000
  )
    throw Error(
      oneDimOmegaRsm && Number.isInteger(points) && points >= 2 && totalPoints > 25000
        ? `1D-RSM は合計25,000点以内で指定してください（現在 2θ ${bands} スキャン × ω ${points} × ${channels} ch = ${totalPoints.toLocaleString("ja-JP")} 点）。`
        : "1行に2点以上、1走査は合計25,000点以内で指定してください。",
    );
  if (Math.abs(intervals - (points - 1)) > 1e-7)
    throw Error("開始から終了までがステップ幅の整数倍になるように設定してください。");
  if (mode === "rsm" && !oneDimOmegaRsm) {
    const stepAxisName =
      rsmKind === "twoThetaOmegaStepOmega"
        ? "2θ/ω"
        : stepBounds!.axis === "twoTheta"
          ? "2θ"
          : "ω";
    if (!Number.isInteger(rows) || rows < 2)
      throw Error(`RSM の ${stepAxisName} 行数は2行以上を指定してください。`);
  }
  const intervalSeconds = acquisition === "step" || oneDimSingle ? dwell : (60 * step) / speed;
  // 1D-TDI scans sweep an extra W overrun (W/2 on each end) so edge bins receive full integration.
  const oneDimTdi = acquisition === "1d" && !oneDimOmegaRsm;
  const seconds =
    acquisition === "step"
      ? totalPoints * dwell
      : oneDimSingle
        ? bands * points * dwell
        : oneDimOmegaRsm
          ? ((60 * span) / speed) * bands
          : oneDimTdi
            ? ((60 * (span + windowDeg)) / speed) * rows
            : ((60 * span) / speed) * rows;
  // Fixed-ω 1D-TDI (ω-step 2θ RSM and grazing 2θ) integrates all channels across W;
  // 1D single exposure exposes every channel for dwell seconds; coupled 2θ/ω stays rocking-limited.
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
  if (is1DOmegaRsm(plan)) {
    const stepRow = Math.floor(index / summary.channels);
    if (plan.acquisition === "1d-single") return (stepRow + 1) * summary.intervalSeconds;
    const band = Math.floor(stepRow / summary.points);
    const localStep = stepRow % summary.points;
    const bandDuration = (summary.points - 1) * summary.intervalSeconds;
    return band * bandDuration + localStep * summary.intervalSeconds;
  }
  if (plan.acquisition === "step") return (index + 1) * summary.intervalSeconds;
  if (is1DTwoThetaRsm(plan)) {
    const row = Math.floor(index / summary.points);
    const col = index % summary.points;
    const rowDuration = summary.seconds / summary.rows;
    return row * rowDuration + col * summary.intervalSeconds;
  }
  return (index - Math.floor(index / summary.points)) * summary.intervalSeconds;
}

export function scanPoseAt(plan: Plan, x: number, row = 0, channelOffsetDeg = 0): Pose {
  const { mode, base, rows } = plan;
  if (mode === "rsm") {
    const kind = rsmScanKind(plan);
    const bounds = rsmStepBounds(plan);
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
  if (is1DOmegaRsm(plan)) {
    for (let band = 0; band < bands; band++) {
      for (let i = 0; i < points; i++) {
        const omega = i === points - 1 ? end : start + i * increment;
        const row = band * points + i;
        for (let ch = 0; ch < channels; ch++) {
          const delta = -bandSpan / 2 + (bandSpan * ch) / (channels - 1);
          result.push({ x: omega, row, pose: scanPoseAt(plan, omega, band, delta) });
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
export function measure(
  point: { x: number; row: number; pose: Pose },
  sample: Sample,
  spectrum: Spectrum,
  slit = 0.1,
  mount: SampleMount = alignedMount,
): ScanPoint {
  const g = geometry(point.pose, K_ALPHA1, mount);
  return {
    ...point,
    q: g.q,
    alpha: g.alpha,
    beta: g.beta,
    rate: intensity(point.pose, sample, spectrum, slit, mount),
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
      const col = oneDimOmegaRsm ? d.row % summary.points : i % summary.points;
      const lastCol = summary.points - 1;
      // Continuous samples at each row's endpoints cover half a bin; fixed-ω 1D-TDI
      // (ω-step 2θ RSM and grazing 2θ) integrates across the full detector window.
      const exposure =
        plan.acquisition === "1d-single"
          ? summary.intervalSeconds
          : oneDimTwoThetaRsm || (plan.acquisition === "1d" && plan.mode === "grazing")
            ? summary.effectiveExposureSeconds
            : (plan.acquisition === "continuous" || plan.acquisition === "1d") &&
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
        is1DAcquisition(plan.acquisition) ? summary.detectorWindow : "",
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
