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
  rows: number;
  acquisition: "continuous" | "step";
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
  const migrated = {
    ...plan,
    acquisition: plan.acquisition === undefined ? ("continuous" as const) : plan.acquisition,
    range: plan.range === undefined ? ("absolute" as const) : plan.range,
    speed: plan.speed === undefined ? (plan.axis === "z" ? 0.1 : 3) : plan.speed,
    dwell: plan.dwell === undefined ? 1 : plan.dwell,
    slit: plan.slit === undefined ? 0.1 : plan.slit,
  };
  const { points, step } = planSummary(migrated);
  return { ...migrated, points, step };
}

export function planSummary(plan: Plan) {
  const { mode, speed, dwell, slit, acquisition, range } = plan;
  if (!["continuous", "step"].includes(acquisition) || !["absolute", "relative"].includes(range))
    throw Error("スキャンモードと範囲指定を確認してください。");
  if (![speed, dwell, slit].every((n) => Number.isFinite(n) && n > 0))
    throw Error("スピード・計数時間・入射スリットには正の有限数を指定してください。");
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
  const rows = mode === "rsm" ? plan.rows : 1;
  const totalPoints = points * rows;
  if (
    !Number.isInteger(points) ||
    points < 2 ||
    !Number.isSafeInteger(totalPoints) ||
    totalPoints > 25000
  )
    throw Error("1行に2点以上、1走査は合計25,000点以内で指定してください。");
  if (Math.abs(intervals - (points - 1)) > 1e-7)
    throw Error("開始から終了までがステップ幅の整数倍になるように設定してください。");
  if (
    mode === "rsm" &&
    (!Number.isInteger(rows) ||
      rows < 2 ||
      !(plan.omegaSpan > 0) ||
      !Number.isFinite(plan.omegaSpan))
  )
    throw Error("RSM は正の ω 半幅と2行以上を指定してください。");
  const intervalSeconds = acquisition === "step" ? dwell : (60 * step) / speed;
  const seconds = acquisition === "step" ? totalPoints * dwell : ((60 * span) / speed) * rows;
  if (
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    !Number.isFinite(intervalSeconds) ||
    intervalSeconds <= 0
  )
    throw Error("測定所要時間を計算できません。ステップ・スピード・計数時間を確認してください。");
  return { start, end, step, points, rows, totalPoints, intervalSeconds, seconds };
}

export function pointTimeSeconds(
  plan: Plan,
  summary: ReturnType<typeof planSummary>,
  index: number,
) {
  if (plan.acquisition === "step") return (index + 1) * summary.intervalSeconds;
  return (index - Math.floor(index / summary.points)) * summary.intervalSeconds;
}

export function scanPoseAt(plan: Plan, x: number, row = 0): Pose {
  const { mode, base, rows, omegaSpan } = plan;
  const p = { ...base, [plan.axis]: x };
  if (mode === "symmetric" || mode === "xrr" || mode === "rsm")
    p.omega = x / 2 + (base.omega - base.twoTheta / 2);
  if (mode === "inplane") p.phi = base.phi + (x - base.twoThetaChi) / 2;
  if (mode === "rsm") p.omega += ((2 * row) / (rows - 1) - 1) * omegaSpan;
  validatePose(p);
  return p;
}

export function planPoints(plan: Plan) {
  const { start, end, step, points, rows } = planSummary(plan);
  const result: { x: number; row: number; pose: Pose }[] = [];
  const increment = Math.sign(end - start) * step;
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
      "stack_json",
    ].join(","),
    ...scan.data.map((d, i) => {
      const col = i % summary.points;
      // Continuous samples at each row's endpoints cover half a bin.
      const exposure =
        plan.acquisition === "continuous" && (col === 0 || col === summary.points - 1)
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
        plan.acquisition === "continuous" ? plan.speed : "",
        plan.acquisition === "step" ? plan.dwell : "",
        plan.slit,
        "none",
        pointTimeSeconds(plan, summary, i),
        exposure,
        d.rate * exposure,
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
