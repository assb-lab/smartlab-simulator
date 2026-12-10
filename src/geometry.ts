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
  z: { symbol: "Z", name: "試料高さ", min: -2, max: 2, unit: "mm" },
  rx: { symbol: "Rx", name: "あおり X", min: -5, max: 5, unit: "°" },
  ry: { symbol: "Ry", name: "あおり Y", min: -5, max: 5, unit: "°" },
} as const;
export type Axis = keyof typeof axes;
export type Pose = Record<Axis, number>;
export const flat: Pose = {
  omega: 0,
  twoTheta: 0,
  twoThetaChi: 0,
  phi: 0,
  chi: 0,
  z: 0,
  rx: 0,
  ry: 0,
};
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
export const K_ALPHA1 = 1.540593;
export const K_ALPHA2 = 1.544427;
export function geometry(p: Pose, lambda = K_ALPHA1) {
  const thetaS = p.omega,
    thetaD = p.twoTheta - p.omega;
  const ki = rotY([1, 0, 0], thetaS);
  // The in-plane arm rides on theta_d. Its scan plane tilts with theta_d.
  const kf = rotY(rotZ([1, 0, 0], -p.twoThetaChi), -thetaD);
  const normal = sampleToLab([0, 0, 1], p);
  const qLab = scale(add(kf, scale(ki, -1)), (2 * Math.PI) / lambda);
  const q = labToSample(qLab, p);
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

// In sample coordinates the incident ray runs from −kᵢ to O, the exit ray
// from O to k_f, and Q from O to k_f − kᵢ. The Ewald centre is −kᵢ.
export function scatteringTriangle(p: Pose, wavelength: number) {
  const g = geometry(p, wavelength),
    k = (2 * Math.PI) / wavelength;
  const incident = scale(labToSample(g.ki, p), k),
    outgoing = scale(labToSample(g.kf, p), k);
  return { incident, outgoing, centre: scale(incident, -1), q: g.q, angle: g.scatteringAngle, k };
}
export type ScatteringTriangle = ReturnType<typeof scatteringTriangle>;
