// Laboratory coordinates: +X is the zero-angle beam and +Z points up.
export type Vec = [number, number, number];
export const rad = Math.PI / 180;
export const scale = (v: Vec, k: number): Vec => [v[0] * k, v[1] * k, v[2] * k];
export const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const unit = (v: Vec): Vec => scale(v, 1 / (Math.hypot(...v) || 1));
export const asinDeg = (x: number) => Math.asin(Math.min(1, Math.max(-1, x))) / rad;
export function rotX([x, y, z]: Vec, degrees: number): Vec {
  const t = degrees * rad;
  return [x, y * Math.cos(t) - z * Math.sin(t), y * Math.sin(t) + z * Math.cos(t)];
}
export function rotY([x, y, z]: Vec, degrees: number): Vec {
  const t = degrees * rad;
  return [x * Math.cos(t) + z * Math.sin(t), y, -x * Math.sin(t) + z * Math.cos(t)];
}
export function rotZ([x, y, z]: Vec, degrees: number): Vec {
  const t = degrees * rad;
  return [x * Math.cos(t) - y * Math.sin(t), x * Math.sin(t) + y * Math.cos(t), z];
}
export const axes = {
  omega: { symbol: "ω", name: "入射角", min: -5, max: 90, unit: "°" },
  twoTheta: { symbol: "2θ", name: "面外角", min: -10, max: 160, unit: "°" },
  twoThetaChi: { symbol: "2θχ", name: "面内受光角", min: -110, max: 110, unit: "°" },
  phi: { symbol: "φ", name: "試料面内回転", min: -360, max: 360, unit: "°" },
  chi: { symbol: "χ", name: "試料傾斜", min: -5, max: 90, unit: "°" },
  z: { symbol: "Z", name: "試料高さ", min: -2, max: 4, unit: "mm" },
  rx: { symbol: "Rx", name: "あおり X", min: -5, max: 5, unit: "°" },
  ry: { symbol: "Ry", name: "あおり Y", min: -5, max: 5, unit: "°" },
} as const;
export type Axis = keyof typeof axes;
export type Pose = Record<Axis, number>;
export type CoupledAxis = "twoThetaTheta" | "twoThetaOmega" | "twoThetaChiPhi";
export function coupledPose(kind: CoupledAxis, value: number, base: Pose): Pose {
  if (kind === "twoThetaTheta")
    return { ...base, twoTheta: value, omega: Number((value / 2).toFixed(6)) };
  if (kind === "twoThetaOmega")
    return {
      ...base,
      twoTheta: value,
      omega: Number((base.omega + (value - base.twoTheta) / 2).toFixed(6)),
    };
  return {
    ...base,
    twoThetaChi: value,
    phi: Number((base.phi + (value - base.twoThetaChi) / 2).toFixed(6)),
  };
}
/** Nominal Z position (mm) where the specimen surface bisects the direct beam. */
export const Z_HALF_CUT = 1;
export interface SampleMount {
  /** Z position (mm) where the mounted specimen surface bisects the direct beam. */
  z: number;
  /** Physical mounting tilt around X (°), compensated by Rx. */
  rx: number;
  /** Physical mounting tilt around Y (°), compensated by Ry. */
  ry: number;
  /** Crystal miscut around Y relative to the physical surface (°). */
  miscutY: number;
}
export const alignedMount: SampleMount = { z: Z_HALF_CUT, rx: 0, ry: 0, miscutY: 0 };
export const flat: Pose = {
  omega: 0,
  twoTheta: 0,
  twoThetaChi: 0,
  phi: 0,
  chi: 0,
  z: Z_HALF_CUT,
  rx: 0,
  ry: 0,
};
export function surfacePose(p: Pose, mount: SampleMount = alignedMount): Pose {
  if (mount.rx === 0 && mount.ry === 0) return p;
  return { ...p, rx: p.rx + mount.rx, ry: p.ry + mount.ry };
}
export function crystalPose(p: Pose, mount: SampleMount = alignedMount): Pose {
  if (mount.rx === 0 && mount.ry === 0 && mount.miscutY === 0) return p;
  return { ...p, rx: p.rx + mount.rx, ry: p.ry + mount.ry + mount.miscutY };
}
export function validatePose(p: Pose) {
  for (const key of Object.keys(axes) as Axis[]) {
    const a = axes[key];
    if (!Number.isFinite(p[key]) || p[key] < a.min || p[key] > a.max)
      throw Error(`${a.symbol} の入力範囲は ${a.min} ～ ${a.max} ${a.unit} です。`);
  }
  const elevation = p.twoTheta - p.omega;
  if (elevation < -5 || elevation > 100)
    throw Error("受光アーム θd = 2θ − ω がモデル範囲（−5 ～ 100°）を超えます。");
}
export function sampleToLab(v: Vec, p: Pose): Vec {
  return rotX(rotZ(rotY(rotX(v, p.rx), p.ry), -p.phi), p.chi);
}
export function labToSample(v: Vec, p: Pose): Vec {
  return rotX(rotY(rotZ(rotX(v, -p.chi), p.phi), -p.ry), -p.rx);
}
export type ReciprocalFrame = "sample" | "lab";
export type Mat3 = readonly [Vec, Vec, Vec];
export function sampleRotationMatrix(p: Pose, mount: SampleMount = alignedMount): Mat3 {
  const cp = crystalPose(p, mount);
  return [sampleToLab([1, 0, 0], cp), sampleToLab([0, 1, 0], cp), sampleToLab([0, 0, 1], cp)];
}
export function applyRotation(m: Mat3, [x, y, z]: Vec): Vec {
  return [
    m[0][0] * x + m[1][0] * y + m[2][0] * z,
    m[0][1] * x + m[1][1] * y + m[2][1] * z,
    m[0][2] * x + m[1][2] * y + m[2][2] * z,
  ];
}
export function toReciprocalFrame(
  q: Vec,
  p: Pose,
  frame: ReciprocalFrame,
  mount: SampleMount = alignedMount,
): Vec {
  return frame === "lab" ? sampleToLab(q, crystalPose(p, mount)) : q;
}
export const K_ALPHA1 = 1.540593;
export const K_ALPHA2 = 1.544427;
export function geometry(p: Pose, lambda = K_ALPHA1, mount: SampleMount = alignedMount) {
  const thetaS = p.omega,
    thetaD = p.twoTheta - p.omega;
  const ki = rotY([1, 0, 0], thetaS);
  // The in-plane arm rides on theta_d. Its scan plane tilts with theta_d.
  const kf = rotY(rotZ([1, 0, 0], -p.twoThetaChi), -thetaD);
  const normal = sampleToLab([0, 0, 1], surfacePose(p, mount));
  const qLab = scale(add(kf, scale(ki, -1)), (2 * Math.PI) / lambda);
  const q = labToSample(qLab, crystalPose(p, mount));
  const alpha = asinDeg(-dot(ki, normal)),
    beta = asinDeg(dot(kf, normal));
  const scatteringAngle = 2 * asinDeg(Math.hypot(...add(kf, scale(ki, -1))) / 2);
  return {
    thetaS,
    thetaD,
    ki,
    kf,
    normal,
    qLab,
    q,
    alpha,
    beta,
    scatteringAngle,
    qParallel: Math.hypot(q[0], q[1]),
  };
}
export type Geometry = ReturnType<typeof geometry>;

// The incident ray runs from −kᵢ to O, the exit ray from O to k_f, and Q from
// O to k_f − kᵢ. The Ewald centre is −kᵢ, expressed in sample or lab coordinates.
export function scatteringTriangle(
  p: Pose,
  wavelength: number,
  frame: ReciprocalFrame = "sample",
  mount: SampleMount = alignedMount,
) {
  const g = geometry(p, wavelength, mount),
    k = (2 * Math.PI) / wavelength;
  if (frame === "lab") {
    const incident = scale(g.ki, k),
      outgoing = scale(g.kf, k);
    return {
      incident,
      outgoing,
      centre: scale(incident, -1),
      q: g.qLab,
      angle: g.scatteringAngle,
      k,
    };
  }
  const cp = crystalPose(p, mount);
  const incident = scale(labToSample(g.ki, cp), k),
    outgoing = scale(labToSample(g.kf, cp), k);
  return { incident, outgoing, centre: scale(incident, -1), q: g.q, angle: g.scatteringAngle, k };
}
export type ScatteringTriangle = ReturnType<typeof scatteringTriangle>;
