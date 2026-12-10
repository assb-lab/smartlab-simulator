import assert from "node:assert/strict";
import test from "node:test";
import {
  add,
  applyRotation,
  dot,
  flat,
  geometry,
  K_ALPHA1,
  K_ALPHA2,
  labToSample,
  sampleRotationMatrix,
  sampleToLab,
  scale,
  scatteringTriangle,
  toReciprocalFrame,
  validatePose,
  type Vec,
} from "../src/geometry.ts";
import { braggAngle, reflectionInfo, reflections } from "../src/crystal.ts";
import {
  accessibleReflections,
  axisTrace,
  coplanarBlind,
  identifyPeak,
  isOnOpticalPlane,
  isOnSampleSection,
  isSampleHorizontal,
  measuredTrace,
  plannedTrace,
  projectQ,
  qLimit,
  reflectionPose,
} from "../src/reciprocal.ts";
import { measure, planPoints, preset, type ScanPoint } from "../src/scans.ts";

const near = (a: Vec, b: Vec) => assert.ok(Math.hypot(...a.map((x, i) => x - b[i])) < 1e-7);
test("Cu Kα map shows only upper-surface reflections reached by the modeled arms at each wavelength", () => {
  for (const wavelength of [K_ALPHA1, K_ALPHA2]) {
    const bound = qLimit(wavelength);
    assert.ok(bound < (4 * Math.PI) / wavelength);
    assert.ok(
      Math.abs(
        bound - Math.hypot(...geometry({ ...flat, omega: 80, twoTheta: 160 }, wavelength).q),
      ) < 1e-10,
    );
    for (const sample of ["film", "silicon"] as const) {
      const points = accessibleReflections(sample, wavelength);
      assert.ok(points.some((r) => Math.hypot(...r.q) > 5.4));
      assert.ok(points.length < reflections(sample).length);
      for (const r of points) {
        assert.ok(r.q[2] >= -1e-9 && Math.hypot(...r.q) <= bound + 1e-9);
        const p = reflectionPose(r, wavelength);
        validatePose(p);
        near(geometry(p, wavelength).q, r.q);
      }
    }
  }
  assert.ok(qLimit(K_ALPHA2) < qLimit(K_ALPHA1));
});
test("relative scan trajectory, full coupled axis and RSM rows agree with motor poses", () => {
  const plan = {
    ...preset("inplane", "silicon", flat),
    range: "relative" as const,
    start: -0.32,
    end: 0.32,
    step: 0.016,
  };
  const preview = plannedTrace(plan, K_ALPHA2);
  const poses = planPoints(plan);
  assert.equal(preview.error, "");
  preview.rows[0].forEach((q, i) => near(q, geometry(poses[i].pose, K_ALPHA2).q));
  assert.ok(axisTrace(plan, K_ALPHA1)[0].length > 100);
  const rsm = { ...preset("rsm", "film", flat), points: 5, step: undefined, rows: 3 };
  const grid = planPoints(rsm),
    planned = plannedTrace(rsm, K_ALPHA1);
  const measured = measuredTrace(
    grid.map((p) => ({ ...p, q: geometry(p.pose).q }) as ScanPoint),
    K_ALPHA2,
  );
  assert.equal(planned.rows.length, 3);
  assert.equal(measured.length, 3);
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 5; col++) {
      near(planned.rows[row][col], geometry(grid[row * 5 + col].pose).q);
      near(measured[row][col], geometry(grid[row * 5 + col].pose, K_ALPHA2).q);
    }
  assert.deepEqual(projectQ([3, 4, 5], "radial"), [5, 5]);
  assert.deepEqual(projectQ([3, 4, 5], "xz"), [3, 5]);
});

test("incident wavevector ends at O, exit wavevector starts at O, and Q lies on the Ewald sphere", () => {
  for (const wave of [K_ALPHA1, K_ALPHA2])
    for (const pose of [
      flat,
      { ...flat, omega: 18, twoTheta: 57, phi: 33, chi: 25, rx: 2, ry: -1 },
      { ...flat, omega: 0.3, twoTheta: 0.3, twoThetaChi: -72, phi: -36 },
    ]) {
      const t = scatteringTriangle(pose, wave),
        g = geometry(pose, wave);
      const k = (2 * Math.PI) / wave;
      near(t.incident, scale(labToSample(g.ki, pose), k));
      near(t.outgoing, scale(labToSample(g.kf, pose), k));
      near(add(t.q, t.incident), t.outgoing);
      near(add(t.centre, t.incident), [0, 0, 0]);
      near(add(t.centre, t.outgoing), g.q);
      assert.ok(
        Math.abs(Math.hypot(...t.incident) - k) < 1e-10 &&
          Math.abs(Math.hypot(...t.outgoing) - k) < 1e-10,
      );
      assert.ok(
        Math.abs(dot(t.incident, t.outgoing) / k ** 2 - Math.cos((t.angle * Math.PI) / 180)) <
          1e-10,
      );
      for (const plane of ["xz", "xy"] as const) {
        const i = projectQ(t.incident, plane),
          v = projectQ(t.outgoing, plane),
          q = projectQ(t.q, plane);
        assert.ok(Math.hypot(q[0] + i[0] - v[0], q[1] + i[1] - v[1]) < 1e-9);
      }
    }
});
test("coplanar blind semicircles follow the wavelength and are clipped to upper reflectance and modeled angle", () => {
  const k1 = (2 * Math.PI) / K_ALPHA1,
    k2 = (2 * Math.PI) / K_ALPHA2;
  for (const wave of [K_ALPHA1, K_ALPHA2]) {
    const k = (2 * Math.PI) / wave;
    for (const sign of [-1, 1]) {
      assert.equal(coplanarBlind(sign * k, k - 1e-4, wave), true);
      assert.equal(coplanarBlind(sign * k, k, wave), false);
      assert.equal(coplanarBlind(sign * k, k + 1e-4, wave), false);
      assert.equal(coplanarBlind(sign * k, -0.2, wave), false);
      assert.equal(coplanarBlind(sign * (qLimit(wave) + 1e-6), 0, wave), false);
      assert.equal(coplanarBlind(sign * k2, (k1 + k2) / 2, wave), wave === K_ALPHA1);
    }
    assert.equal(coplanarBlind(0, 1, wave), false);
  }
});

test("Live lab-frame mode rotates 3D reciprocal lattice points with sample axes while keeping Ewald vectors in lab coordinates", () => {
  const silicon = accessibleReflections("silicon", K_ALPHA1);
  const si220 = silicon.find((r) => r.hkl.join(",") === "2,2,0")!;
  assert.ok(si220);
  // At flat pose, sample and lab frames coincide.
  near(toReciprocalFrame(si220.q, flat, "lab"), si220.q);
  assert.equal(isSampleHorizontal(flat), true);
  assert.equal(isSampleHorizontal({ ...flat, phi: 45 }), true);
  assert.equal(isSampleHorizontal({ ...flat, chi: 10 }), false);
  assert.equal(isSampleHorizontal({ ...flat, ry: 0.5 }), false);

  // Under combined 3D rotations (phi, chi, rx, ry), the cached 3x3 matrix matches sampleToLab
  // and keeps lab scattering vectors aligned with rotated 3D lattice coordinates.
  for (const pose of [
    { ...flat, omega: 18, twoTheta: 57, phi: 33, chi: 25, rx: 2, ry: -1 },
    { ...flat, omega: 0.3, twoTheta: 0.3, twoThetaChi: 47.3, phi: 45 },
    reflectionPose(si220, K_ALPHA1),
  ]) {
    const rot = sampleRotationMatrix(pose);
    const labTri = scatteringTriangle(pose, K_ALPHA1, "lab");
    const sampleTri = scatteringTriangle(pose, K_ALPHA1, "sample");
    const g = geometry(pose, K_ALPHA1);
    const k = (2 * Math.PI) / K_ALPHA1;
    near(labTri.incident, scale(g.ki, k));
    near(labTri.outgoing, scale(g.kf, k));
    near(labTri.q, g.qLab);
    near(add(labTri.centre, labTri.outgoing), labTri.q);
    near(applyRotation(rot, sampleTri.q), labTri.q);
    near(applyRotation(rot, sampleTri.incident), labTri.incident);
    near(applyRotation(rot, sampleTri.outgoing), labTri.outgoing);
    for (const r of silicon.slice(0, 25)) {
      const rotated = applyRotation(rot, r.q);
      near(rotated, sampleToLab(r.q, pose));
      near(rotated, toReciprocalFrame(r.q, pose, "lab"));
      assert.ok(Math.abs(Math.hypot(...rotated) - Math.hypot(...r.q)) < 1e-10);
    }
  }

  // When moved to the exact Bragg pose for Si (220), the rotated 3D lattice point meets Q_lab.
  const braggPose = reflectionPose(si220, K_ALPHA1);
  const labTri = scatteringTriangle(braggPose, K_ALPHA1, "lab");
  near(toReciprocalFrame(si220.q, braggPose, "lab"), labTri.q);

  // Rotating phi moves an in-plane reflection from +Y into the XZ plane (Qy -> 0).
  const si022 = silicon.find((r) => r.hkl.join(",") === "0,2,2")!;
  const si02m2 = silicon.find((r) => r.hkl.join(",") === "0,2,-2")!;
  const si400 = silicon.find((r) => r.hkl.join(",") === "4,0,0")!;
  assert.ok(si022 && si02m2 && si400);
  assert.ok(Math.abs(si022.q[0]) < 1e-8 && si022.q[1] > 3);
  const phiRotated = toReciprocalFrame(si022.q, { ...flat, phi: 90 }, "lab");
  assert.ok(phiRotated[0] > 3 && Math.abs(phiRotated[1]) < 1e-8);

  // Tilting chi=90 brings the in-plane +Y reflection up onto laboratory +Z.
  const chiRotated = toReciprocalFrame(si022.q, { ...flat, chi: 90 }, "lab");
  assert.ok(chiRotated[2] > 3 && Math.abs(chiRotated[1]) < 1e-8);

  // Live optical-plane filtering plots only reflections on the active scattering plane.
  // Out-of-plane (xz, Qy = 0): at phi=0, (400) and (02-2) lie on the plane while (220) and (022) do not.
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si400.q, flat, "lab"), "xz", false), true);
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si02m2.q, flat, "lab"), "xz", false), true);
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si220.q, flat, "lab"), "xz", false), false);
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si022.q, flat, "lab"), "xz", false), false);

  // Rotating phi=45 brings Si (220) onto the Qy=0 optical plane and moves (02-2) off it.
  const phi45 = { ...flat, phi: 45 };
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si220.q, phi45, "lab"), "xz", false), true);
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si02m2.q, phi45, "lab"), "xz", false), false);

  // Tilting Rx moves the (400) out-of-plane peak off the Qy=0 optical plane.
  assert.equal(
    isOnOpticalPlane(toReciprocalFrame(si400.q, { ...flat, rx: 2 }, "lab"), "xz", false),
    false,
  );
  // Tilting chi=90 brings the in-plane +Y reflection (022) onto the Qy=0 optical plane.
  assert.equal(isOnOpticalPlane(chiRotated, "xz", false), true);

  // In-plane (xy, Qz = 0): only Qz≈0 reflections appear; tilting chi moves them off the plane.
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si022.q, flat, "lab"), "xy", true), true);
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si400.q, flat, "lab"), "xy", true), false);
  assert.equal(isOnOpticalPlane(toReciprocalFrame(si220.q, flat, "lab"), "xy", true), false);
  assert.equal(
    isOnOpticalPlane(toReciprocalFrame(si022.q, { ...flat, chi: 10 }, "lab"), "xy", true),
    false,
  );

  // Sample-frame planar sections: Qx-Qz shows only |Qy| <= tol; Qx-Qy shows only |Qz| <= tol; radial keeps all.
  assert.equal(isOnSampleSection(si400.q, "xz"), true);
  assert.equal(isOnSampleSection(si02m2.q, "xz"), true);
  assert.equal(isOnSampleSection(si022.q, "xz"), false); // Qy != 0 (out of Qx-Qz plane)
  assert.equal(isOnSampleSection(si220.q, "xz"), false); // Qy != 0 (out of Qx-Qz plane)
  assert.equal(isOnSampleSection(si022.q, "xy"), true);
  assert.equal(isOnSampleSection(si400.q, "xy"), false); // Qz != 0 (out of Qx-Qy plane)
  assert.equal(isOnSampleSection(si022.q, "radial"), true);
  assert.equal(isOnSampleSection(si400.q, "radial"), true);
});

test("reflections carry |F(hkl)|^2 and identifyPeak resolves Bragg peaks vs background", () => {
  const sto200 = accessibleReflections("film", K_ALPHA1).find(
    (r) => r.phase === "STO" && r.hkl.join(",") === "2,0,0",
  )!;
  assert.ok(sto200);
  const info = reflectionInfo("film", "STO", [2, 0, 0]);
  assert.ok(Math.abs(sto200.fSquared - info.fSquared) < 1e-6);

  const angleKa1 = braggAngle("STO", [2, 0, 0], K_ALPHA1);
  const angleKa2 = braggAngle("STO", [2, 0, 0], K_ALPHA2);
  const ptKa1 = measure(
    { x: angleKa1, row: 0, pose: { ...flat, twoTheta: angleKa1, omega: angleKa1 / 2 } },
    "film",
    "doublet",
  );
  const foundKa1 = identifyPeak(ptKa1, "film", "doublet");
  assert.ok(foundKa1);
  assert.equal(foundKa1.reflection.phase, "STO");
  assert.deepEqual(foundKa1.reflection.hkl, [2, 0, 0]);
  assert.equal(foundKa1.line, "ka1");
  assert.ok(Math.abs(foundKa1.reflection.fSquared - info.fSquared) < 1e-6);

  const ptKa2 = measure(
    { x: angleKa2, row: 0, pose: { ...flat, twoTheta: angleKa2, omega: angleKa2 / 2 } },
    "film",
    "doublet",
  );
  const foundKa2 = identifyPeak(ptKa2, "film", "doublet");
  assert.ok(foundKa2);
  assert.equal(foundKa2.reflection.phase, "STO");
  assert.equal(foundKa2.line, "ka2");

  const lcoAngle = braggAngle("LCO", [1, 0, 4], K_ALPHA1);
  const ptLco = measure(
    { x: lcoAngle, row: 0, pose: { ...flat, twoTheta: lcoAngle, omega: lcoAngle / 2 } },
    "film",
    "ka1",
  );
  const foundLco = identifyPeak(ptLco, "film", "ka1");
  assert.ok(foundLco);
  assert.equal(foundLco.reflection.phase, "LCO");
  assert.deepEqual(foundLco.reflection.hkl, [1, 0, 4]);

  const ptBg = measure(
    { x: 35, row: 0, pose: { ...flat, twoTheta: 35, omega: 17.5 } },
    "film",
    "doublet",
  );
  assert.equal(identifyPeak(ptBg, "film", "doublet"), undefined);

  const ptDirect = measure({ x: 1, row: 0, pose: flat }, "film", "doublet");
  assert.equal(identifyPeak(ptDirect, "film", "doublet"), undefined);
});
