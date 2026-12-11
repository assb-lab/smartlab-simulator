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
  braggTwoTheta,
  coplanarBlind,
  coplanarPose,
  detectorArc,
  identifyPeak,
  isOnOpticalPlane,
  isOnSampleSection,
  isSampleHorizontal,
  measuredRegion,
  measuredRegions,
  measuredTrace,
  opticalPlaneDistance,
  plannedTrace,
  projectQ,
  qLimit,
  reflectionPose,
  resolveReflectionPose,
} from "../src/reciprocal.ts";
import {
  measure,
  planPoints,
  planSummary,
  preset,
  switchAcquisition,
  switchRsmScan,
  type ScanPoint,
} from "../src/scans.ts";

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
  assert.ok(foundKa1.twoThetaB !== undefined && Math.abs(foundKa1.twoThetaB - angleKa1) < 1e-6);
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
  assert.ok(foundKa2.twoThetaB !== undefined && Math.abs(foundKa2.twoThetaB - angleKa2) < 1e-6);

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

test("braggTwoTheta computes 2θB from Bragg's law and rejects out-of-sphere |Q|", () => {
  const si400 = accessibleReflections("silicon", K_ALPHA1).find(
    (r) => r.hkl.join(",") === "4,0,0",
  )!;
  assert.ok(si400);
  const qLen = Math.hypot(...si400.q);
  assert.ok(
    Math.abs(braggTwoTheta(qLen, K_ALPHA1)! - braggAngle("Si", [4, 0, 0], K_ALPHA1)) < 1e-9,
  );
  assert.ok(
    Math.abs(braggTwoTheta(qLen, K_ALPHA2)! - braggAngle("Si", [4, 0, 0], K_ALPHA2)) < 1e-9,
  );
  assert.ok(braggTwoTheta(qLen, K_ALPHA2)! > braggTwoTheta(qLen, K_ALPHA1)!);
  assert.equal(braggTwoTheta(0, K_ALPHA1), undefined);
  assert.equal(braggTwoTheta(-1, K_ALPHA1), undefined);
  assert.equal(braggTwoTheta((4 * Math.PI) / K_ALPHA1 + 0.01, K_ALPHA1), undefined);
});

test("coplanar reflection mode moves non-blind reflections with ω and 2θ only, falling back inside the blind region", () => {
  for (const wavelength of [K_ALPHA1, K_ALPHA2]) {
    for (const sample of ["silicon", "film"] as const) {
      const list = accessibleReflections(sample, wavelength);
      for (const r of list) {
        const pose = reflectionPose(r, wavelength, "coplanar");
        validatePose(pose);
        near(geometry(pose, wavelength).q, r.q);
      }
    }
  }

  const silicon = accessibleReflections("silicon", K_ALPHA1);
  // Find non-blind asymmetric reflections on both +Qx and -Qx sides of Qx-Qz (Qy = 0).
  const asymPos = silicon.find(
    (r) =>
      Math.abs(r.q[1]) < 1e-6 &&
      r.q[0] > 1 &&
      r.q[2] > 1 &&
      !coplanarBlind(Math.hypot(r.q[0], r.q[1]), r.q[2], K_ALPHA1),
  )!;
  const asymNeg = silicon.find(
    (r) =>
      Math.abs(r.q[1]) < 1e-6 &&
      r.q[0] < -1 &&
      r.q[2] > 1 &&
      !coplanarBlind(Math.hypot(r.q[0], r.q[1]), r.q[2], K_ALPHA1),
  )!;
  assert.ok(asymPos && asymNeg);

  const posCoplanar = reflectionPose(asymPos, K_ALPHA1, "coplanar", 0);
  const posBisect = reflectionPose(asymPos, K_ALPHA1, "bisect", 0);
  assert.equal(posCoplanar.twoThetaChi, 0);
  assert.equal(posCoplanar.chi, 0);
  assert.ok(Math.abs(posCoplanar.phi) < 1e-9);
  assert.ok(posCoplanar.omega > posCoplanar.twoTheta / 2);
  assert.ok(posCoplanar.twoTheta - posCoplanar.omega >= 0);
  assert.ok(Math.abs(posCoplanar.twoTheta - braggTwoTheta(Math.hypot(...asymPos.q), K_ALPHA1)!) < 1e-7);
  near(geometry(posCoplanar, K_ALPHA1).q, asymPos.q);
  // Bisect mode uses out-of-plane + in-plane detector rotation (2θχ != 0 or χ != 0) for the same reflection.
  assert.ok(Math.abs(posBisect.twoThetaChi) > 1 || Math.abs(posBisect.chi) > 1);

  const negCoplanar = reflectionPose(asymNeg, K_ALPHA1, "coplanar", 0);
  assert.equal(negCoplanar.twoThetaChi, 0);
  assert.equal(negCoplanar.chi, 0);
  assert.ok(Math.abs(negCoplanar.phi) < 1e-9);
  assert.ok(negCoplanar.omega >= 0 && negCoplanar.omega < negCoplanar.twoTheta / 2);
  near(geometry(negCoplanar, K_ALPHA1).q, asymNeg.q);

  // When already rotated to phi=45°, a non-blind off-axis reflection with ω <= 90° keeps phi=45°,
  // while one whose high-angle branch exceeds ω = 90° (Si 4 4 0, θ+τ ≈ 98.35°) flips φ by 180° to stay coplanar.
  const si620 = silicon.find(
    (r) => r.hkl.join(",") === "6,2,0" && Math.abs(r.q[0] - r.q[1]) < 1e-6 && r.q[0] > 0,
  )!;
  const si440 = silicon.find(
    (r) => r.hkl.join(",") === "4,4,0" && Math.abs(r.q[0] - r.q[1]) < 1e-6 && r.q[0] > 0,
  )!;
  assert.ok(si620 && si440);
  const liveCoplanar = reflectionPose(si620, K_ALPHA1, "coplanar", 45);
  assert.equal(liveCoplanar.twoThetaChi, 0);
  assert.equal(liveCoplanar.chi, 0);
  assert.ok(Math.abs(liveCoplanar.phi - 45) < 1e-7);
  near(geometry(liveCoplanar, K_ALPHA1).q, si620.q);

  const flippedCoplanar = reflectionPose(si440, K_ALPHA1, "coplanar", 45);
  assert.equal(flippedCoplanar.twoThetaChi, 0);
  assert.equal(flippedCoplanar.chi, 0);
  assert.ok(Math.abs(flippedCoplanar.phi - -135) < 1e-7);
  assert.ok(flippedCoplanar.omega >= 0 && flippedCoplanar.omega <= 90);
  assert.ok(flippedCoplanar.twoTheta - flippedCoplanar.omega <= 100);
  near(geometry(flippedCoplanar, K_ALPHA1).q, si440.q);

  // Reflections inside the coplanar blind region reject coplanarPose and report fallbackReason="blind".
  const blindRefl = silicon.find(
    (r) =>
      Math.abs(r.q[1]) < 1e-6 &&
      r.q[2] > 0 &&
      coplanarBlind(Math.hypot(r.q[0], r.q[1]), r.q[2], K_ALPHA1),
  )!;
  assert.ok(blindRefl);
  assert.throws(() => coplanarPose(blindRefl.q, K_ALPHA1));
  const fallback = resolveReflectionPose(blindRefl, K_ALPHA1, "coplanar");
  assert.equal(fallback.fallbackReason, "blind");
  assert.notEqual(fallback.method, "coplanar");
  validatePose(fallback.pose);
  near(geometry(fallback.pose, K_ALPHA1).q, blindRefl.q);
  assert.ok(Math.abs(fallback.pose.twoThetaChi) > 1 || Math.abs(fallback.pose.chi) > 1);

  // Non-blind reflections whose coplanar branches both exceed ω ≤ 90° / θd ≤ 100° report fallbackReason="limits".
  const limitRefl = silicon.find((r) => r.hkl.join(",") === "3,-5,3")!;
  assert.ok(limitRefl);
  assert.equal(coplanarBlind(Math.hypot(limitRefl.q[0], limitRefl.q[1]), limitRefl.q[2], K_ALPHA1), false);
  assert.throws(() => coplanarPose(limitRefl.q, K_ALPHA1));
  const limitResolved = resolveReflectionPose(limitRefl, K_ALPHA1, "coplanar");
  assert.equal(limitResolved.fallbackReason, "limits");
  assert.notEqual(limitResolved.method, "coplanar");
  validatePose(limitResolved.pose);
  near(geometry(limitResolved.pose, K_ALPHA1).q, limitRefl.q);

  // Equidistant φ branches (az = ±90° from φ = 0) deterministically pick the grazing-incidence branch (ω = θ − τ),
  // and nearestEquivalentPhi wraps cleanly near ±300°.
  const tiedPose = coplanarPose([0, 1, 3], K_ALPHA1, 0);
  assert.ok(tiedPose.omega < tiedPose.twoTheta / 2);
  near(geometry(tiedPose, K_ALPHA1).q, [0, 1, 3]);
  const wrappedHigh = coplanarPose(asymPos.q, K_ALPHA1, 300);
  assert.ok(Math.abs(wrappedHigh.phi - 360) < 1e-7 || Math.abs(wrappedHigh.phi - 180) < 1e-7);
  near(geometry(wrappedHigh, K_ALPHA1).q, asymPos.q);
  const wrappedLow = coplanarPose(asymPos.q, K_ALPHA1, -300);
  assert.ok(Math.abs(wrappedLow.phi - -360) < 1e-7 || Math.abs(wrappedLow.phi - -180) < 1e-7);
  near(geometry(wrappedLow, K_ALPHA1).q, asymPos.q);

  // Alignment preservation: resolveReflectionPose keeps base Z/Rx/Ry and compensates mount tilts/miscut.
  const customMount = { z: 1.18, rx: 0.35, ry: 0.22, miscutY: 0.18 };
  const alignedBase = { ...flat, z: 1.18, rx: -0.35, ry: -0.4, phi: 0 };
  const alignedCoplanar = resolveReflectionPose(asymPos, K_ALPHA1, "coplanar", {
    base: alignedBase,
    mount: customMount,
  });
  assert.equal(alignedCoplanar.method, "coplanar");
  assert.equal(alignedCoplanar.pose.z, 1.18);
  assert.equal(alignedCoplanar.pose.rx, -0.35);
  assert.equal(alignedCoplanar.pose.ry, -0.4);
  near(geometry(alignedCoplanar.pose, K_ALPHA1, customMount).q, asymPos.q);

  // Even with residual tilt (uncompensated Rx/Ry), Q lands on the reflection while preserving Z/Rx/Ry.
  const tiltedBase = { ...flat, z: 1.25, rx: 0.4, ry: -0.3, phi: 0 };
  const tiltedResolved = resolveReflectionPose(asymPos, K_ALPHA1, "coplanar", {
    base: tiltedBase,
    mount: customMount,
  });
  assert.equal(tiltedResolved.pose.z, 1.25);
  assert.equal(tiltedResolved.pose.rx, 0.4);
  assert.equal(tiltedResolved.pose.ry, -0.3);
  near(geometry(tiltedResolved.pose, K_ALPHA1, customMount).q, asymPos.q);
});

test("RSM planned/measured regions form closed 2D polygons and 1D detectorArc spans the Ewald aperture", () => {
  // Normal 1D scan produces no RSM region polygon and shares a stable empty detectorArc reference.
  const sym = preset("symmetric", "film", flat);
  assert.equal(plannedTrace(sym, K_ALPHA1).region.length, 0);
  const arc0 = detectorArc(sym.base, sym, K_ALPHA1);
  assert.equal(arc0.length, 0);
  assert.equal(detectorArc({ ...sym.base, omega: 10 }, sym, K_ALPHA1), arc0);

  // 0D ω-step 2θ-scan RSM returns a closed boundary polygon; partial trailing row is excluded from measuredRegion.
  const rsm0d = { ...preset("rsm", "film", flat), points: 9, step: undefined, rows: 5 };
  const planned0d = plannedTrace(rsm0d, K_ALPHA1);
  assert.equal(planned0d.error, "");
  assert.ok(planned0d.region.length >= 16);
  const measuredPts = planPoints(rsm0d).map((p) => ({ ...p, q: geometry(p.pose).q }) as ScanPoint);
  const mRows = measuredTrace(measuredPts, K_ALPHA1);
  assert.ok(measuredRegion(mRows).length >= 16);
  const partialRows = [...mRows.slice(0, 3), mRows[3].slice(0, 4)];
  assert.equal(measuredRegion(partialRows).length, measuredRegion(mRows.slice(0, 3)).length);

  // All 4 0D RSM schemes produce closed boundary polygons; 1D region grows with twoThetaSpan.
  for (const kind of ["omegaStepTwoThetaOmega", "twoThetaStepOmega", "twoThetaOmegaStepOmega"] as const) {
    const scheme = switchRsmScan(rsm0d, kind, rsm0d.base);
    assert.ok(plannedTrace(scheme, K_ALPHA1).region.length >= 16);
  }
  const rsm2t0d = switchRsmScan(rsm0d, "twoThetaStepOmega", rsm0d.base);
  const rsm1dNarrow = {
    ...switchAcquisition(rsm2t0d, "1d", rsm0d.base),
    stepRange: "relative" as const,
    stepStart: -0.75,
    stepEnd: 0.75,
    detectorWindow: 1.5,
  };
  const rsm1dWide = {
    ...rsm1dNarrow,
    stepStart: -3.5,
    stepEnd: 1.5,
    detectorWindow: 5.0,
  };
  const pNarrow = plannedTrace(rsm1dNarrow, K_ALPHA1);
  const pWide = plannedTrace(rsm1dWide, K_ALPHA1);
  assert.equal(pNarrow.error, "");
  assert.equal(pWide.error, "");
  assert.ok(pNarrow.region.length >= 16 && pWide.region.length >= 16);
  const zSpan = (pts: Vec[]) =>
    Math.max(...pts.map((v) => v[2])) - Math.min(...pts.map((v) => v[2]));
  assert.ok(zSpan(pWide.region) > zSpan(pNarrow.region) * 2);

  // detectorArc traces the instantaneous Ewald-sphere arc centered on pose.twoTheta.
  const arcNarrow = detectorArc(rsm1dNarrow.base, rsm1dNarrow, K_ALPHA1);
  const arcWide = detectorArc(rsm1dWide.base, rsm1dWide, K_ALPHA1);
  assert.ok(arcNarrow.length === 33 && arcWide.length === 33);
  const endGap = (pts: Vec[]) =>
    Math.hypot(
      pts.at(-1)![0] - pts[0][0],
      pts.at(-1)![1] - pts[0][1],
      pts.at(-1)![2] - pts[0][2],
    );
  assert.ok(endGap(arcWide) > endGap(arcNarrow) * 2.5);
  near(arcNarrow[16], geometry(rsm1dNarrow.base, K_ALPHA1).q);

  // Multi-band 1D ω-RSM splits measuredRegions cleanly per band (no diagonal jump across bands).
  const multiBand1d = {
    ...rsm1dNarrow,
    range: "relative" as const,
    start: -0.4,
    end: 0.4,
    step: 0.2,
    stepRange: "relative" as const,
    stepStart: -4.0,
    stepEnd: 2.0,
    detectorWindow: 3.8,
  };
  const mbSum = planSummary(multiBand1d);
  assert.equal(mbSum.bands, 2);
  const mbPts = planPoints(multiBand1d).map((p) => ({ ...p, q: geometry(p.pose).q }) as ScanPoint);
  const mbRows = measuredTrace(mbPts, K_ALPHA1);
  const mbPolys = measuredRegions(mbRows, mbSum.points);
  assert.equal(mbPolys.length, 2);
  assert.ok(mbPolys[0].length >= 10 && mbPolys[1].length >= 10);
  // Interrupted scan with only 1 completed row in the second band keeps band 1 only (no degenerate polygon).
  assert.equal(measuredRegions(mbRows.slice(0, mbSum.points + 1), mbSum.points).length, 1);
  // Partial second band (>= 2 rows) closes both band 1 and the completed portion of band 2.
  assert.equal(measuredRegions(mbRows.slice(0, mbSum.points + 3), mbSum.points).length, 2);

  // 2D wide-area RSM produces one closed fan sector per χ step and a transverse Qy detectorArc.
  const rsm2d = switchAcquisition(rsm0d, "2d", rsm0d.base);
  const p2d = plannedTrace(rsm2d, K_ALPHA1);
  assert.equal(p2d.error, "");
  assert.equal(p2d.regions.length, planSummary(rsm2d).bands);
  assert.ok(p2d.regions.every((poly) => poly.length >= 20));
  const arc2d = detectorArc({ ...flat, omega: 25, twoTheta: 50, chi: 15 }, rsm2d, K_ALPHA1);
  assert.equal(arc2d.length, 33);
  assert.ok(Math.abs(arc2d.at(-1)![1] - arc2d[0][1]) > 0.5);

  // In-plane RSM forms a closed region in Qx–Qy (Qz ≈ 0), and Qy–Qz ("yz") projection filters |Qx|.
  const ipRsm = { ...preset("inplaneRsm", "film", flat), points: 9, step: undefined, rows: 5 };
  const pIp = plannedTrace(ipRsm, K_ALPHA1);
  assert.equal(pIp.error, "");
  assert.equal(pIp.regions.length, 1);
  assert.ok(pIp.region.every((q) => Math.abs(q[2]) < 0.05));
  assert.deepEqual(projectQ([1, 2, 3], "yz"), [2, 3]);
  assert.equal(isOnSampleSection([0, 2, 3], "yz"), true);
  assert.equal(isOnSampleSection([1, 2, 3], "yz"), false);
  assert.equal(opticalPlaneDistance([0.2, 1, 2], "yz"), 0.2);
});
