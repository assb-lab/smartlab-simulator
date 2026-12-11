import test from "node:test";
import assert from "node:assert/strict";
import {
  geometry,
  coupledPose,
  flat,
  rad,
  sampleToLab,
  labToSample,
  K_ALPHA1,
  K_ALPHA2,
  Z_HALF_CUT,
  validatePose,
  type Vec,
} from "../src/geometry.ts";
import { braggAngle, reciprocalVector, hklAt, type Phase } from "../src/crystal.ts";
import {
  bisectReflection,
  csv,
  isRsmMode,
  measure,
  modes,
  mountedTrain,
  planPoints,
  preset,
  type Mode,
} from "../src/scans.ts";
import { intensity, reflectivity } from "../src/intensity.ts";

function close(actual: number, target: number, tol = 1e-9) {
  assert.ok(Math.abs(actual - target) < tol, `${actual} differs from ${target}`);
}

test("in-plane presets install both collimators and independent moves retain the fitted train", () => {
  const normal = { inPlane: false };
  for (const mode of ["inplane", "detector", "azimuth"] as const) {
    const inPlane = preset(mode, "film", flat, normal).optics;
    assert.equal(mountedTrain(inPlane), "inPlane");
    assert.equal(mountedTrain(preset("single", "film", flat, inPlane).optics), "inPlane");
    assert.equal(mountedTrain(preset("height", "film", flat, inPlane).optics), "inPlane");
    for (const mode of ["symmetric", "grazing", "rocking", "xrr", "rsm"] as const) {
      assert.equal(mountedTrain(preset(mode, "film", flat, inPlane).optics), "outOfPlane");
    }
  }
  assert.equal(mountedTrain(preset("symmetric", "film", flat).optics), "outOfPlane");
});
test("independent arms leave a flat specimen horizontal in a symmetric scan", () => {
  for (const angle of [0, 0.3, 25, 65]) {
    const g = geometry({ ...flat, omega: angle, twoTheta: 2 * angle });
    close(g.thetaD, angle);
    close(g.alpha, angle);
    close(g.beta, angle);
    close(g.scatteringAngle, 2 * angle);
    close(g.qParallel, 0);
    close(g.q[2], (4 * Math.PI * Math.sin(angle * rad)) / K_ALPHA1);
    assert.deepEqual(g.normal, [0, 0, 1]);
  }
});
test("2θχ rotates on the θd arm as in Rigaku Journal figure 11", () => {
  for (const gamma of [0, 30, 60, 90, 100]) {
    const p = { ...flat, omega: 0.3, twoTheta: 0.3, twoThetaChi: gamma };
    close(geometry(p).beta, 0);
    close(geometry(p).alpha, 0.3);
    const inclined = geometry({ ...p, twoTheta: 20.3 });
    close(Math.sin(inclined.beta * rad), Math.sin(20 * rad) * Math.cos(gamma * rad));
  }
});
test("χφZ and crossed tilts preserve sample/lab round trip", () => {
  const p = { ...flat, chi: 37, phi: 93, rx: 1.5, ry: -2, z: 0.5 };
  for (const v of [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ] as Vec[]) {
    labToSample(sampleToLab(v, p), p).forEach((x, i) => close(x, v[i]));
  }
  close(geometry({ ...flat, chi: 90 }).normal[1], -1);
  close(geometry({ ...flat, z: 0.5 }).qParallel, 0);
  assert.notEqual(geometry({ ...flat, ry: 1 }).alpha, geometry(flat).alpha);
});
test("Si radial and offset azimuth reproduce both in-plane examples from guide p.8", () => {
  const plan = preset("inplane", "silicon", flat),
    peak = braggAngle("Si", [0, 2, 2], K_ALPHA1);
  close(peak, 47.303, 0.003);
  for (const [target, offset, expected] of [
    [peak, 0, 47.303],
    [braggAngle("Si", [0, 0, 4], K_ALPHA1), 45, 69.13],
  ]) {
    close(target, expected, 0.004);
    const p = { ...plan.base, phi: target / 2 + offset, twoThetaChi: target };
    const scan = {
      ...plan,
      base: p,
      start: target - 0.5,
      end: target + 0.5,
      step: undefined,
      points: 101,
    };
    const ds = planPoints(scan).map((pt) => measure(pt, "silicon", "ka1"));
    close(ds.reduce((a, b) => (a.rate > b.rate ? a : b)).x, target, 0.02);
    assert.ok(ds[50].rate > 30 * ds[0].rate);
    ds.forEach((pt) => close(pt.pose.phi, pt.x / 2 + offset));
  }
});
test("98-degree corner is finite and 2θχ alone leaves φ fixed", () => {
  const p = preset("detector", "silicon", flat);
  for (const pt of planPoints({ ...p, start: 85, end: 98, points: 11 })) {
    close(pt.pose.phi, p.base.phi);
    assert.ok(geometry(pt.pose).q.every(Number.isFinite));
  }
});
test("Cu doublet adds the longer-wavelength shoulder and Si systematic absences", () => {
  const a = braggAngle("Si", [4, 0, 0], K_ALPHA2),
    p = { ...flat, twoTheta: a, omega: a / 2 };
  assert.ok(intensity(p, "silicon", "doublet") > 5 * intensity(p, "silicon", "ka1"));
  const forbidden = braggAngle("Si", [2, 0, 0], K_ALPHA1);
  assert.ok(
    intensity({ ...flat, twoTheta: forbidden, omega: forbidden / 2 }, "silicon", "ka1") < 3,
  );
});
test("orientation matrix and inverse pose agree for surface and asymmetric reflections", () => {
  for (const phase of ["STO", "SRO", "LCO", "Si"] as Phase[]) {
    for (const hkl of [
      [1, 1, 0],
      [1, 0, 4],
      [2, 0, 0],
    ] as Vec[]) {
      const q = reciprocalVector(phase, hkl);
      hklAt(phase, q).forEach((x, i) => close(x, hkl[i]));
    }
  }
  for (const [phase, hkl] of [
    ["STO", [2, 0, 0]],
    ["Si", [2, 2, 0]],
    ["LCO", [1, 0, 4]],
  ] as [Phase, Vec][]) {
    const p = bisectReflection(phase, hkl);
    geometry(p).q.forEach((x, i) => close(x, reciprocalVector(phase, hkl)[i], 1e-7));
  }
  assert.throws(() => bisectReflection("Si", [0, 0, 0]));
});
test("all presets preflight and scans reject invalid bounds without mutating motors", () => {
  for (const key of Object.keys(modes) as Mode[]) {
    const p = preset(key, "film", flat),
      base = structuredClone(p.base);
    const pts = planPoints(p);
    assert.equal(pts.length, p.points * (isRsmMode(key) ? p.rows : 1));
    assert.deepEqual(p.base, base);
    assert.ok(measure(pts[0], "film", "doublet").rate >= 2);
  }
  const q = preset("symmetric", "film", flat);
  for (const override of [{ start: NaN }, { step: undefined, points: 1.5 }, { end: 300 }])
    assert.throws(() => planPoints({ ...q, ...override }));
  assert.throws(() => validatePose({ ...flat, omega: 30, twoTheta: 0 }));
});
test("RSM independent rocking rows, CSV coordinates and acquisition order", () => {
  const p = { ...preset("rsm", "silicon", flat), points: 3, rows: 3 };
  const data = planPoints(p).map((v) => measure(v, "silicon", "doublet"));
  assert.equal(data.length, 9);
  close(data[0].x, data[6].x);
  close(data[6].pose.omega - data[0].pose.omega, 2 * p.omegaSpan);
  const lines = csv({
    plan: p,
    data,
    sample: "silicon",
    spectrum: "doublet",
    complete: true,
  }).split("\n");
  assert.equal(lines.length, 10);
  const columns = lines[0].split(",");
  for (const line of lines.slice(1)) {
    const values = line.split(",");
    assert.equal(values.length, columns.length);
    assert.equal(values[columns.indexOf("receiving_unit_1")], "PSA open");
    assert.equal(values[columns.indexOf("receiving_unit_2")], "Soller slit 2.5 deg");
  }
});
test("Parratt reflectivity and knife-edge illumination respond to angle and height", () => {
  for (const s of ["silicon", "film"] as const) {
    const r1 = reflectivity(0.1, K_ALPHA1, s),
      r2 = reflectivity(2, K_ALPHA1, s);
    assert.ok(1 >= r1 && r1 > r2 && r2 >= 0);
    assert.ok(
      intensity({ ...flat, z: Z_HALF_CUT - 0.2 }, s, "ka1") >
        100 * intensity({ ...flat, z: Z_HALF_CUT + 0.2 }, s, "ka1"),
    );
    const fullBeam = intensity({ ...flat, z: Z_HALF_CUT - 0.5 }, s, "ka1");
    const halfBeam = intensity({ ...flat, z: Z_HALF_CUT }, s, "ka1");
    close(halfBeam / fullBeam, 0.5, 0.01);
  }
});

test("coupledPose implements 2θ/θ symmetric, 2θ/ω offset-preserving, and 2θχ/φ in-plane moves", () => {
  const base = { ...flat, twoTheta: 40, omega: 25, twoThetaChi: 30, phi: 18 };
  const sym = coupledPose("twoThetaTheta", 50, base);
  close(sym.twoTheta, 50);
  close(sym.omega, 25);
  close(sym.twoThetaChi, 30);

  const om = coupledPose("twoThetaOmega", 50, base);
  close(om.twoTheta, 50);
  close(om.omega, 30); // preserves +5° offset (25 - 40/2)

  const ip = coupledPose("twoThetaChiPhi", 44, base);
  close(ip.twoThetaChi, 44);
  close(ip.phi, 25); // 18 + (44 - 30) / 2
});
