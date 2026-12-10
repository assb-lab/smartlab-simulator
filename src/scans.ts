import {
  axes,
  asinDeg,
  flat,
  geometry,
  K_ALPHA1,
  rad,
  rotZ,
  type Axis,
  type Pose,
  type Vec,
  validatePose,
} from "./geometry.ts";
import { braggAngle, reciprocalVector, type Phase, type Sample } from "./crystal.ts";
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
export interface Optics {
  inPlane: boolean;
  standardPsa: "open" | "0.5deg";
}
export const opticalTrains = {
  open: { incident: "Soller slit open", receiver: "PSA open" },
  standard: { incident: "Soller slit open", receiver: "PSA 0.5deg" },
  inplane: { incident: "In-plane PSC 0.5deg (short)", receiver: "In-plane PSA 0.5deg" },
} as const;
export type OpticalTrain = keyof typeof opticalTrains;
export function mountedTrain(optics: Optics): OpticalTrain {
  return optics.inPlane ? "inplane" : optics.standardPsa === "0.5deg" ? "standard" : "open";
}
export function opticsForMode(mode: Mode, previous?: Optics): Optics {
  const inPlane =
    mode === "single" || mode === "height"
      ? (previous?.inPlane ?? false)
      : mode === "inplane" || mode === "detector" || mode === "azimuth";
  return { inPlane, standardPsa: previous?.standardPsa ?? "open" };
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
  rows: number;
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
export function preset(mode: Mode, sample: Sample, current: Pose, previousOptics?: Optics): Plan {
  const silicon = sample === "silicon",
    phase = silicon ? "Si" : "STO";
  const peak = braggAngle(phase, silicon ? [4, 0, 0] : [2, 0, 0], K_ALPHA1);
  const planePeak = braggAngle(phase, silicon ? [0, 2, 2] : [0, 0, 2], K_ALPHA1);
  let base = { ...flat },
    start = peak - 2.2,
    end = peak + 2.2,
    points = 241;
  switch (mode) {
    case "symmetric":
      base.twoTheta = peak;
      base.omega = peak / 2;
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
      base = { ...flat, omega: 0.3, twoTheta: 0.3, twoThetaChi: planePeak, phi: planePeak / 2 };
      start = planePeak - 2;
      end = planePeak + 2;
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
      start = -0.24;
      end = 0.24;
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
    rows: 31,
  };
}
export function planPoints(plan: Plan) {
  const { mode, base, start, end, points, rows, omegaSpan } = plan;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end)
    throw Error("開始と終了には異なる有限数を指定してください。");
  if (!Number.isInteger(points) || points < 2 || points > 4001)
    throw Error("点数は 2 ～ 4001 の整数です。");
  if (
    mode === "rsm" &&
    (!Number.isInteger(rows) ||
      rows < 2 ||
      !(omegaSpan > 0) ||
      !Number.isFinite(omegaSpan) ||
      rows * points > 25000)
  )
    throw Error("RSM は正の ω 半幅、2 行以上、合計 25000 点以内で指定してください。");
  const result: { x: number; row: number; pose: Pose }[] = [];
  const nrows = mode === "rsm" ? rows : 1;
  for (let row = 0; row < nrows; row++)
    for (let i = 0; i < points; i++) {
      const x = start + ((end - start) * i) / (points - 1);
      const p = { ...base, [plan.axis]: x };
      if (mode === "symmetric" || mode === "xrr")
        p.omega = x / 2 + (base.omega - base.twoTheta / 2);
      if (mode === "inplane") p.phi = base.phi + (x - base.twoThetaChi) / 2;
      if (mode === "rsm")
        p.omega =
          x / 2 + (base.omega - base.twoTheta / 2) + ((2 * row) / (rows - 1) - 1) * omegaSpan;
      validatePose(p);
      result.push({ x, row, pose: p });
    }
  return result;
}
export function measure(
  point: { x: number; row: number; pose: Pose },
  sample: Sample,
  spectrum: Spectrum,
): ScanPoint {
  const g = geometry(point.pose);
  return {
    ...point,
    q: g.q,
    alpha: g.alpha,
    beta: g.beta,
    rate: intensity(point.pose, sample, spectrum),
  };
}
// Exact flat-mount inverse with equal incident and exit angles. Resolve both detector branches.
export function bisectReflection(phase: Phase, hkl: Vec): Pose {
  const q = reciprocalVector(phase, hkl);
  braggAngle(phase, hkl, K_ALPHA1);
  const k = (2 * Math.PI) / K_ALPHA1,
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
      if (Math.hypot(...geometry(p).q.map((n, i) => n - q[i])) < 1e-7) return p;
    }
  }
  throw Error("可動範囲内でこの反射に到達できません。");
}
export function csv(scan: Scan) {
  const keys = Object.keys(axes) as Axis[];
  const parts = opticalTrains[mountedTrain(scan.plan.optics ?? opticsForMode(scan.plan.mode))];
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
    ].join(","),
    ...scan.data.map((d) =>
      [
        scan.sample,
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
        parts.receiver,
      ].join(","),
    ),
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
