import assert from "node:assert/strict";
import test from "node:test";
import { geometry, K_ALPHA1 } from "../src/geometry.ts";
import { intensity } from "../src/intensity.ts";
import { measure, peakWidth, planPoints } from "../src/scans.ts";
import {
  alignedSymmetricPlan,
  directOmegaPlan,
  filmRockingPlan,
  filmTarget,
  halfCutPlan,
  halfCutZ,
  peakCenter,
  substrateOmegaPlan,
  substrateRxPlan,
  substrateTarget,
  unalignedMount,
  unalignedStartPose,
} from "../src/workflow.ts";

test("full thin-film alignment and measurement workflow recovers Z, Ry, Rx, 2θ/ω peaks and film rocking curve", () => {
  for (const sample of ["film", "silicon"] as const) {
    let pose = { ...unalignedStartPose };
    const mount = unalignedMount;
    const sub = substrateTarget(sample);
    const film = filmTarget(sample);

    // Measure unaligned substrate intensity for comparison.
    const unalignedSubRate = intensity(
      { ...pose, twoTheta: sub.twoTheta, omega: sub.twoTheta / 2 },
      sample,
      "ka1",
      0.1,
      mount,
    );

    // 1. Half-cut Z alignment.
    const zScan1 = halfCutPlan(sample, pose);
    const zData1 = planPoints(zScan1).map((p) => measure(p, sample, "ka1", zScan1.slit, mount));
    const z1 = halfCutZ(zData1);
    assert.ok(z1 !== undefined && Math.abs(z1 - mount.z) < 0.03, `first half-cut Z=${z1}`);
    pose = { ...pose, z: z1 };

    // 2. Direct-beam omega parallel alignment -> compensate surface Ry.
    const omScan = directOmegaPlan(sample, pose);
    const omData = planPoints(omScan).map((p) => measure(p, sample, "ka1", omScan.slit, mount));
    const omPeak = peakCenter(omData);
    assert.ok(omPeak && Math.abs(omPeak.x - mount.ry) < 0.02, `direct omega peak=${omPeak?.x}`);
    pose = { ...pose, ry: pose.ry - omPeak.x, omega: 0 };

    // Re-check half-cut Z after surface leveling: converges directly to true mount.z.
    const zScan2 = halfCutPlan(sample, pose);
    const zData2 = planPoints(zScan2).map((p) => measure(p, sample, "ka1", zScan2.slit, mount));
    const z2 = halfCutZ(zData2);
    assert.ok(z2 !== undefined && Math.abs(z2 - mount.z) < 0.005, `refined half-cut Z=${z2}`);
    pose = { ...pose, z: z2 };

    // 3a. Substrate omega alignment -> compensate miscut with Ry.
    const subOmScan = substrateOmegaPlan(sample, pose);
    const subOmData = planPoints(subOmScan).map((p) =>
      measure(p, sample, "ka1", subOmScan.slit, mount),
    );
    const subOmPeak = peakCenter(subOmData);
    assert.ok(subOmPeak, "substrate omega peak detected even before Rx alignment");
    const deltaOmega = subOmPeak.x - sub.twoTheta / 2;
    assert.ok(Math.abs(deltaOmega - mount.miscutY) < 0.015, `miscut delta=${deltaOmega}`);
    pose = { ...pose, ry: pose.ry - deltaOmega, omega: sub.twoTheta / 2, twoTheta: sub.twoTheta };

    // 3b. Substrate Rx alignment -> center orthogonal tilt.
    const subRxScan = substrateRxPlan(sample, pose);
    const subRxData = planPoints(subRxScan).map((p) =>
      measure(p, sample, "ka1", subRxScan.slit, mount),
    );
    const subRxPeak = peakCenter(subRxData);
    assert.ok(subRxPeak && Math.abs(subRxPeak.x + mount.rx) < 0.015, `Rx peak=${subRxPeak?.x}`);
    pose = { ...pose, rx: subRxPeak.x };

    // Verify aligned substrate peak is orders of magnitude stronger and Q is vertical.
    const alignedSubRate = intensity(pose, sample, "ka1", 0.1, mount);
    assert.ok(alignedSubRate > unalignedSubRate * 20, `${alignedSubRate} vs ${unalignedSubRate}`);
    assert.ok(geometry(pose, K_ALPHA1, mount).qParallel < 0.002);

    // 4. Wide 2θ/ω scan (10–100°, 0.02°, 3°/min) retaining aligned stage axes.
    const symPlan = alignedSymmetricPlan(sample, pose);
    assert.equal(symPlan.start, 10);
    assert.equal(symPlan.end, 100);
    assert.equal(symPlan.step, 0.02);
    assert.equal(symPlan.speed, 3);
    assert.equal(symPlan.base.z, pose.z);
    assert.equal(symPlan.base.rx, pose.rx);
    assert.equal(symPlan.base.ry, pose.ry);
    const symData = planPoints(symPlan).map((p) => measure(p, sample, "ka1", symPlan.slit, mount));
    const nearFilm = symData.filter((p) => Math.abs(p.x - film.twoTheta) < 0.25);
    const detectedFilm = peakCenter(nearFilm);
    assert.ok(detectedFilm && Math.abs(detectedFilm.x - film.twoTheta) < 0.05);
    assert.ok(detectedFilm.rate > 100);

    // 5. Move to detected film peak and acquire rocking curve.
    const rockPlan = filmRockingPlan(sample, pose, detectedFilm.x);
    assert.equal(rockPlan.base.z, pose.z);
    assert.equal(rockPlan.base.rx, pose.rx);
    assert.equal(rockPlan.base.ry, pose.ry);
    const rockData = planPoints(rockPlan).map((p) =>
      measure(p, sample, "ka1", rockPlan.slit, mount),
    );
    const rockPeak = peakWidth(rockData);
    assert.ok(rockPeak && rockPeak.rate > 100);
    assert.ok(Math.abs(rockPeak.x - detectedFilm.x / 2) < 0.05);
    assert.ok(rockPeak.width !== undefined && rockPeak.width > 0 && rockPeak.width < 0.5);
  }
});
