import assert from "node:assert/strict";
import test from "node:test";
import { braggAngle, nearby, reciprocalVector, reflections } from "../src/crystal.ts";
import { flat, K_ALPHA1 } from "../src/geometry.ts";
import { intensity } from "../src/intensity.ts";
import { identifyPeak, resolveReflectionPose, strainRelaxationGuide } from "../src/reciprocal.ts";
import { sampleArchive, sampleReader } from "../src/sample-session.ts";
import {
  applyCountingNoise,
  compatibleOverlayScans,
  measure,
  peakWidth,
  planPoints,
  preset,
  samplePoisson,
  type Scan,
} from "../src/scans.ts";
import {
  hasStrainedLayer,
  layerStrainMetrics,
  ptoStack,
  validateStack,
  withLayerStrain,
} from "../src/stack.ts";

test("PbTiO3 / SrTiO3 (001) biaxial strain and lattice relaxation follow elasticity and RSM trajectories", () => {
  const coherent = ptoStack(0, 0.3, 40, 0.35);
  const partial = ptoStack(0.5, 0.3, 40, 0.35);
  const relaxed = ptoStack(1, 0.3, 40, 0.35);

  assert.equal(hasStrainedLayer(coherent), true);
  assert.equal(hasStrainedLayer("film"), false);

  const m0 = layerStrainMetrics(coherent)!;
  const m5 = layerStrainMetrics(partial)!;
  const m1 = layerStrainMetrics(relaxed)!;

  // Coherent (R=0%): in-plane matches STO (3.905 Å), c-axis expands via Poisson's ratio ν=0.30.
  assert.ok(Math.abs(m0.inPlaneA - 3.905) < 1e-6);
  const expectedMisfit = (3.905 - 3.982) / 3.982;
  const expectedEpsPerp = -((2 * 0.3) / (1 - 0.3)) * expectedMisfit;
  assert.ok(Math.abs(m0.inPlaneStrain - expectedMisfit) < 1e-9);
  assert.ok(Math.abs(m0.outOfPlaneStrain - expectedEpsPerp) < 1e-9);
  assert.ok(Math.abs(m0.outOfPlaneA - 3.982 * (1 + expectedEpsPerp)) < 1e-6);

  // Partial (R=50%): midpoint between coherent and bulk.
  assert.ok(Math.abs(m5.inPlaneA - (3.905 + 3.982) / 2) < 1e-6);
  assert.ok(m5.outOfPlaneA < m0.outOfPlaneA && m5.outOfPlaneA > m1.outOfPlaneA);

  // Fully relaxed (R=100%): returns to bulk pseudocubic lattice (3.982 Å).
  assert.ok(Math.abs(m1.inPlaneA - 3.982) < 1e-6);
  assert.ok(Math.abs(m1.outOfPlaneA - 3.982) < 1e-6);
  assert.ok(Math.abs(m1.inPlaneStrain) < 1e-12);
  assert.ok(Math.abs(m1.outOfPlaneStrain) < 1e-12);

  // Reciprocal-space (103) coordinates:
  // R=0% aligns vertically with STO (103) (same Qx); R=100% lands on Qx/Qz = 1/3 relaxation line.
  const qSto103 = reciprocalVector("STO", [1, 0, 3], coherent);
  const qPto0 = reciprocalVector("PTO", [1, 0, 3], coherent);
  const qPto5 = reciprocalVector("PTO", [1, 0, 3], partial);
  const qPto1 = reciprocalVector("PTO", [1, 0, 3], relaxed);

  assert.ok(Math.abs(qPto0[0] - qSto103[0]) < 1e-6, "coherent PTO (103) shares Qx with STO (103)");
  assert.ok(qPto0[2] < qPto5[2] && qPto5[2] < qPto1[2] && qPto1[2] < qSto103[2]);
  assert.ok(qPto1[0] < qPto5[0] && qPto5[0] < qPto0[0]);
  assert.ok(Math.abs(qPto1[0] / qPto1[2] - 1 / 3) < 1e-6, "relaxed PTO (103) lies on Qx/Qz = 1/3");

  // (002) Bragg angle shifts upward as c contracts during relaxation.
  const tth0 = braggAngle("PTO", [0, 0, 2], K_ALPHA1, coherent);
  const tth1 = braggAngle("PTO", [0, 0, 2], K_ALPHA1, relaxed);
  assert.ok(tth1 - tth0 > 0.6 && tth1 - tth0 < 1.0);

  // Higher Poisson's ratio produces larger out-of-plane expansion under compressive strain.
  const highNu = withLayerStrain(coherent, "PTO", { poisson: 0.4 });
  assert.ok(layerStrainMetrics(highNu)!.outOfPlaneA > m0.outOfPlaneA);
});

test("Relaxation-induced dislocation mosaicity broadens omega rocking curve while conserving integrated area", () => {
  const measureRocking = (relaxation: number) => {
    const sample = ptoStack(relaxation, 0.3, 40, 0.4);
    const twoTheta = braggAngle("PTO", [0, 0, 2], K_ALPHA1, sample);
    const omega0 = twoTheta / 2;
    const base = { ...flat, twoTheta, omega: omega0 };
    const plan = {
      ...preset("rocking", sample, base),
      base,
      range: "relative" as const,
      start: -0.8,
      end: 0.8,
      step: 0.005,
      points: 321,
    };
    const data = planPoints(plan).map((pt) => measure(pt, sample, "ka1", plan.slit));
    const peak = peakWidth(data);
    assert.ok(peak && peak.width !== undefined, "rocking curve should have a clear peak");
    const area = data.reduce((sum, pt) => sum + Math.max(0, pt.rate - 2), 0) * 0.005;
    return { fwhm: peak.width, rate: peak.rate, area };
  };

  const r0 = measureRocking(0);
  const r50 = measureRocking(0.5);
  const r100 = measureRocking(1.0);

  assert.ok(r50.fwhm > r0.fwhm, `R=50% FWHM (${r50.fwhm}) > R=0% (${r0.fwhm})`);
  assert.ok(r100.fwhm > r50.fwhm, `R=100% FWHM (${r100.fwhm}) > R=50% (${r50.fwhm})`);
  assert.ok(r100.rate < r0.rate, "broader mosaic peak has lower maximum cps");
  const areaRatio = r100.area / r0.area;
  assert.ok(areaRatio > 0.8 && areaRatio < 1.25, `integrated rocking area stays conserved (${areaRatio})`);
});

test("RSM preset & guide lines for PTO/STO (001) target (103), and strain settings validate & round-trip in sessions", () => {
  const sample = ptoStack(0.25, 0.32, 50, 0.4);
  const rsmPlan = preset("rsm", sample, flat);
  assert.ok(rsmPlan.start < 74 && rsmPlan.end > 77.5, "RSM preset spans both PTO and STO (103)");

  const guide = strainRelaxationGuide(sample, K_ALPHA1);
  assert.ok(guide, "strainRelaxationGuide returns coherent and relaxation lines");
  assert.equal(guide.hklLabel, "1 0 3");
  assert.ok(Math.abs(guide.coherentStart[0] - guide.subQ[0]) < 1e-6);
  assert.ok(Math.abs(guide.relaxEnd[0] / guide.relaxEnd[1] - guide.subQ[0] / guide.subQ[1]) < 1e-6);

  // Session archive round-trip preserves layer.strain cleanly.
  const archive = sampleArchive();
  const ref = archive.reference(sample);
  const read = sampleReader(2, JSON.parse(JSON.stringify(archive.stacks)));
  const restored = read(ref);
  assert.equal(typeof restored, "object");
  const restoredMetrics = layerStrainMetrics(restored)!;
  assert.ok(Math.abs(restoredMetrics.relaxation - 0.25) < 1e-9);
  assert.ok(Math.abs(restoredMetrics.poisson - 0.32) < 1e-9);
  assert.ok(Math.abs(restoredMetrics.mosaicMaxDeg - 0.4) < 1e-9);

  // Validation rejects strain on substrate or out-of-range parameters.
  assert.throws(() =>
    validateStack({
      kind: "stack",
      name: "Bad substrate strain",
      layers: [
        {
          id: "STO",
          name: "STO",
          source: { builtin: "STO" },
          normal: [0, 0, 1],
          incident: [1, 0, 0],
          thicknessNm: null,
          strain: { relaxation: 0, poisson: 0.3 },
        },
      ],
    }),
  );
  assert.throws(() => withLayerStrain(sample, "PTO", { relaxation: 1.5 }));
  assert.throws(() => withLayerStrain(sample, "PTO", { poisson: 0.52 }));
  assert.throws(() => withLayerStrain(sample, "PTO", { mosaicMaxDeg: 6 }));
  assert.throws(() => withLayerStrain(sample, "PTO", { gradient: 1.2 }));
});

test("Depth-graded lattice relaxation produces a continuous diagonal RSM (103) streak with fanning mosaicity", () => {
  const coherent = ptoStack(0, 0.3, 40, 0.35, 0);
  const relaxed = ptoStack(1, 0.3, 40, 0.35, 0);
  const graded = ptoStack(1, 0.3, 40, 0.35, 1);

  const m = layerStrainMetrics(graded)!;
  assert.equal(m.gradient, 1);
  assert.equal(m.relaxationBottom, 0);
  assert.equal(m.relaxationTop, 1);
  assert.ok(Math.abs(m.inPlaneABottom - 3.905) < 1e-6);
  assert.ok(Math.abs(m.inPlaneATop - 3.982) < 1e-6);

  // Build poses sitting directly on the coherent (R=0%), midpoint (R=50%), and relaxed (R=100%) (103) positions.
  const r0 = reflections(coherent).find((r) => r.phase === "PTO" && r.hkl.join(",") === "1,0,3")!;
  const r5 = reflections(ptoStack(0.5, 0.3, 40, 0.35, 0)).find(
    (r) => r.phase === "PTO" && r.hkl.join(",") === "1,0,3",
  )!;
  const r1 = reflections(relaxed).find((r) => r.phase === "PTO" && r.hkl.join(",") === "1,0,3")!;
  const p0 = resolveReflectionPose(r0, K_ALPHA1, "coplanar").pose;
  const p5 = resolveReflectionPose(r5, K_ALPHA1, "coplanar").pose;
  const p1 = resolveReflectionPose(r1, K_ALPHA1, "coplanar").pose;

  // Uniform coherent film is bright at R=0% and near background at R=100%.
  const uniformAt0 = intensity(p0, coherent, "ka1");
  const uniformAt1 = intensity(p1, coherent, "ka1");
  assert.ok(uniformAt0 > 1e5 && uniformAt1 < 50);

  // Graded film produces strong continuous intensity across coherent, midpoint, and relaxed ends!
  const gradedAt0 = intensity(p0, graded, "ka1");
  const gradedAt5 = intensity(p5, graded, "ka1");
  const gradedAt1 = intensity(p1, graded, "ka1");
  assert.ok(gradedAt0 > 5e3, `graded intensity at R=0% (${gradedAt0}) should be strong`);
  assert.ok(gradedAt5 > 5e3, `graded intensity at R=50% (${gradedAt5}) should be strong`);
  assert.ok(gradedAt1 > 2e3, `graded intensity at R=100% (${gradedAt1}) should be strong`);
  // Coherent end stays sharper/brighter than the broader mosaic relaxed surface end.
  assert.ok(gradedAt0 > gradedAt1, `coherent end (${gradedAt0}) brighter than fanned relaxed end (${gradedAt1})`);

  // Spatial index deduplicates graded reflections spanning multiple bins.
  const near = nearby(graded, r5.q, 2);
  const pto103Matches = near.filter((r) => r.phase === "PTO" && r.hkl.join(",") === "1,0,3");
  assert.equal(pto103Matches.length, 1);

  // identifyPeak recognizes PTO (103) at both ends and the midpoint of the streak.
  for (const [pose, q] of [
    [p0, r0.q],
    [p5, r5.q],
    [p1, r1.q],
  ] as const) {
    const hit = identifyPeak(
      {
        x: pose.twoTheta,
        row: 0,
        pose,
        alpha: pose.omega,
        beta: pose.twoTheta - pose.omega,
        q: [...q],
        rate: 5e4,
      },
      graded,
      "ka1",
    );
    assert.ok(hit && hit.reflection.phase === "PTO" && hit.reflection.hkl.join(",") === "1,0,3");
  }

  // Session round-trip preserves gradient.
  const archive = sampleArchive();
  const ref = archive.reference(graded);
  const restored = sampleReader(2, JSON.parse(JSON.stringify(archive.stacks)))(ref);
  assert.equal(layerStrainMetrics(restored)!.gradient, 1);
});

test("1D profile overlay matches same-mode/same-axis non-RSM scans and excludes RSM/other modes", () => {
  const s0 = ptoStack(0);
  const s1 = ptoStack(1);
  const makeScan = (plan: ReturnType<typeof preset>, sample: typeof s0): Scan => ({
    plan,
    sample,
    spectrum: "ka1",
    data: planPoints({ ...plan, start: plan.start, end: plan.start + 0.1, points: 3, step: 0.05 }).map((pt) =>
      measure(pt, sample, "ka1", plan.slit),
    ),
    complete: true,
  });
  const sym0 = makeScan(preset("symmetric", s0, flat), s0);
  const sym0b = makeScan(preset("symmetric", s0, flat), s0);
  const sym0c = makeScan(preset("symmetric", s0, flat), s0);
  const rock = makeScan(preset("rocking", s0, flat), s0);
  const rsm = makeScan(preset("rsm", s0, flat), s0);
  const sym1 = makeScan(preset("symmetric", s1, flat), s1);
  const history = [sym0, sym0b, sym0c, rock, rsm, sym1];

  // Active scan is sym1 (index 5) -> 3 compatible symmetric scans; only the 2 most recent precede it as gray defaults.
  const overlays = compatibleOverlayScans(history, 5);
  assert.equal(overlays.length, 3);
  assert.deepEqual(
    overlays.map((o) => [o.index, o.defaultVisible, o.color]),
    [
      [2, true, "#6b7280"],
      [1, true, "#9ca3af"],
      [0, false, "#b8480d"],
    ],
  );
  assert.equal(overlays[0].scan, sym0c);

  // Active scan is rsm (index 4) -> 2D maps never overlay.
  assert.deepEqual(compatibleOverlayScans(history, 4), []);

  // Active scan is rocking (index 3) -> no other rocking scans exist.
  assert.deepEqual(compatibleOverlayScans(history, 3), []);
});

test("Poisson counting noise follows photon-counting statistics (mean & variance scale with exposure)", () => {
  // Deterministic LCG PRNG for reproducible statistical assertions.
  let seed = 123456789;
  const rng = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  // Small lambda (Knuth path): mean ≈ 4, var ≈ 4.
  const nSmall = 4000;
  let sumSmall = 0,
    sumSqSmall = 0;
  for (let i = 0; i < nSmall; i++) {
    const k = samplePoisson(4, rng);
    assert.ok(Number.isInteger(k) && k >= 0);
    sumSmall += k;
    sumSqSmall += k * k;
  }
  const meanSmall = sumSmall / nSmall;
  const varSmall = sumSqSmall / nSmall - meanSmall ** 2;
  assert.ok(Math.abs(meanSmall - 4) < 0.15, `small-λ mean (${meanSmall}) ≈ 4`);
  assert.ok(Math.abs(varSmall - 4) < 0.3, `small-λ variance (${varSmall}) ≈ 4`);

  // Larger lambda (Gaussian path) & exposure scaling: shorter exposure -> higher relative scatter.
  const nLarge = 2000;
  let varFast = 0,
    varSlow = 0;
  for (let i = 0; i < nLarge; i++) {
    varFast += (applyCountingNoise(1000, 0.1, rng) - 1000) ** 2;
    varSlow += (applyCountingNoise(1000, 2.0, rng) - 1000) ** 2;
  }
  const stdFast = Math.sqrt(varFast / nLarge);
  const stdSlow = Math.sqrt(varSlow / nLarge);
  // Expected: stdFast ≈ sqrt(1000/0.1) = 100, stdSlow ≈ sqrt(1000/2.0) = 22.36.
  assert.ok(stdFast > 85 && stdFast < 115, `stdFast (${stdFast}) ≈ 100`);
  assert.ok(stdSlow > 18 && stdSlow < 27, `stdSlow (${stdSlow}) ≈ 22.4`);
  assert.ok(stdFast > stdSlow * 3);
});
