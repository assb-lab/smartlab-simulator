import test from "node:test";
import assert from "node:assert/strict";
import { flat } from "../src/geometry.ts";
import { intensity } from "../src/intensity.ts";
import {
  HYPIX_1D_DEFAULT_WINDOW,
  HYPIX_1D_MAX_WINDOW,
  is1DOmegaRsm,
  is1DTwoThetaRsm,
  preset,
  planPoints,
  planSummary,
  pointTimeSeconds,
  normalizePlan,
  measure,
  rsm1DBandCenter,
  rsm1DBandCount,
  rsmScanKind,
  supports1D,
  switchAcquisition,
  switchRsmScan,
  csv,
} from "../src/scans.ts";

test("the default 2θ/ω preset scans 10 to 100 degrees in 0.02-degree steps at 3 deg/min", () => {
  const plan = preset("symmetric", "film", flat);
  const summary = planSummary(plan);
  assert.equal(summary.start, 10);
  assert.equal(summary.end, 100);
  assert.equal(summary.step, 0.02);
  assert.equal(summary.points, 4501);
  assert.equal(plan.speed, 3);
  assert.equal(summary.seconds, 1800);
  const height = preset("height", "film", flat);
  const heightSummary = planSummary(height);
  assert.equal(heightSummary.start, 0.5);
  assert.equal(heightSummary.end, 1.5);
  assert.equal(heightSummary.step, 0.01);
});

test("the SmartLab in-plane example samples 5626 positions in 30 minutes", () => {
  const plan = preset("inplane", "silicon", flat);
  const summary = planSummary(plan);
  assert.equal(summary.points, 5626);
  assert.equal(summary.step, 0.016);
  assert.equal(summary.seconds, 1800);
  const points = planPoints(plan);
  assert.equal(points[0].x, 10);
  assert.equal(points.at(-1)!.x, 100);
  assert.ok(Math.abs(points[1].x - 10.016) < 1e-10);
  assert.ok(Math.abs(points.at(-1)!.pose.phi - points[0].pose.phi - 45) < 1e-9);
  assert.equal(pointTimeSeconds(plan, summary, 0), 0);
  assert.equal(pointTimeSeconds(plan, summary, points.length - 1), 1800);
});

test("relative descending scans use the starting pose, and step scans dwell at every position", () => {
  const plan = {
    ...preset("single", "film", { ...flat, omega: 5, twoTheta: 10 }),
    range: "relative" as const,
    acquisition: "step" as const,
    start: 1,
    end: -1,
    step: 0.5,
    dwell: 2,
    slit: 0.2,
  };
  const points = planPoints(plan),
    summary = planSummary(plan);
  assert.deepEqual(
    points.map((v) => v.x),
    [6, 5.5, 5, 4.5, 4],
  );
  assert.equal(summary.seconds, 10);
  assert.deepEqual(
    points.map((_, i) => pointTimeSeconds(plan, summary, i)),
    [2, 4, 6, 8, 10],
  );
  const scan = {
    plan,
    sample: "film" as const,
    spectrum: "ka1" as const,
    data: points.map((p) => measure(p, "film", "ka1", plan.slit)),
    complete: true,
  };
  const [header, row] = csv(scan)
    .split("\n")
    .map((line) => line.split(","));
  assert.equal(row[header.indexOf("range_mode")], "relative");
  assert.equal(row[header.indexOf("incident_slit_mm")], "0.2");
  assert.equal(row[header.indexOf("exposure_s")], "2");
  assert.equal(row[header.indexOf("attenuator")], "none");
});

test("step widths are preserved and invalid or excessive acquisitions are rejected", () => {
  const p = preset("inplane", "film", flat);
  for (const update of [
    { step: 0 },
    { step: Infinity },
    { step: 1e-6 },
    { step: 13 },
    { slit: 0 },
    { speed: -1 },
    { dwell: NaN },
    { range: "other" },
    { acquisition: "other" },
  ])
    assert.throws(() => planPoints({ ...p, ...update } as typeof p));
  const legacy = { ...p, step: undefined, points: 6, start: 10, end: 20 };
  const old: Partial<typeof p> = { ...legacy };
  for (const field of ["acquisition", "speed", "dwell", "range", "slit"] as const)
    delete old[field];
  assert.deepEqual(
    planPoints(normalizePlan(old as typeof p)).map((x) => x.x),
    [10, 12, 14, 16, 18, 20],
  );
  assert.throws(() => planPoints({ ...p, range: "relative", base: { ...flat, twoThetaChi: 50 } }));
});

test("the incident slit affects model flux and a 0.1 mm aperture reproduces the original rate", () => {
  const p = { ...flat, z: -1 };
  assert.equal(intensity(p, "silicon", "ka1"), intensity(p, "silicon", "ka1", 0.1));
  assert.ok(intensity(p, "silicon", "ka1", 0.2) > intensity(p, "silicon", "ka1", 0.1));
});

test("HyPix 1D mode supports ω-step 2θ (default) and 2θ-step ω RSM plus 1D continuous scans", () => {
  assert.equal(supports1D("rsm"), true);
  assert.equal(supports1D("symmetric"), true);
  assert.equal(supports1D("grazing"), true);
  assert.equal(supports1D("inplane"), false);
  assert.equal(supports1D("height"), false);
  assert.equal(supports1D("rocking"), false);

  // Default RSM is ω-step 2θ-scan (fixed ω per row, scanning 2θ) in both 0D and 1D.
  const rsm0d = preset("rsm", "film", flat);
  assert.equal(rsmScanKind(rsm0d), "omegaStepTwoTheta");
  assert.equal(rsm0d.axis, "twoTheta");
  const pts0d = planPoints(rsm0d);
  assert.equal(pts0d[0].pose.omega, pts0d[1].pose.omega);
  assert.ok(pts0d[1].pose.twoTheta > pts0d[0].pose.twoTheta);

  const rsm1dTwoTheta = switchAcquisition(rsm0d, "1d", rsm0d.base);
  assert.equal(is1DTwoThetaRsm(rsm1dTwoTheta), true);
  assert.equal(rsm1dTwoTheta.axis, "twoTheta");
  assert.equal(rsm1dTwoTheta.detectorWindow, HYPIX_1D_DEFAULT_WINDOW);
  const sum1dTdi = planSummary(rsm1dTwoTheta);
  assert.ok(
    Math.abs(sum1dTdi.effectiveExposureSeconds - (60 * HYPIX_1D_DEFAULT_WINDOW) / rsm1dTwoTheta.speed) <
      1e-9,
  );
  // Fixed-ω 1D-TDI includes W overrun per row.
  assert.ok(sum1dTdi.seconds > planSummary(rsm0d).seconds);

  // 0D RSM supports all 4 SmartLab combinations with independent absolute/relative & asymmetric step bounds.
  const coupledOmegaStep = {
    ...switchRsmScan(rsm0d, "omegaStepTwoThetaOmega", rsm0d.base),
    range: "absolute" as const,
    start: rsm0d.base.twoTheta - 0.4,
    end: rsm0d.base.twoTheta + 0.4,
    step: 0.4,
    stepRange: "relative" as const,
    stepStart: -0.2,
    stepEnd: 0.6,
    rows: 3,
  };
  const coupledTwoThetaStep = {
    ...switchRsmScan(coupledOmegaStep, "twoThetaOmegaStepOmega", rsm0d.base),
    step: 0.4,
    rows: 3,
  };
  const c1 = planPoints(coupledOmegaStep);
  const c2 = planPoints(coupledTwoThetaStep);
  // Asymmetric ω step (-0.2 .. +0.6) is preserved verbatim when swapping step & scan axes.
  assert.equal(coupledTwoThetaStep.range, "relative");
  assert.equal(coupledTwoThetaStep.stepRange, "absolute");
  assert.ok(Math.abs(coupledTwoThetaStep.start - -0.2) < 1e-9);
  assert.ok(Math.abs(coupledTwoThetaStep.end - 0.6) < 1e-9);
  // In ω-step 2θ/ω, ω moves by Δ2θ/2 along each row; in 2θ/ω-step ω, each row steps both 2θ and base ω.
  assert.ok(Math.abs(c1[1].pose.omega - c1[0].pose.omega - 0.2) < 1e-9);
  assert.ok(Math.abs(c2[3].pose.twoTheta - c2[0].pose.twoTheta - 0.4) < 1e-9);
  assert.ok(Math.abs(c2[3].pose.omega - c2[0].pose.omega - 0.2) < 1e-9);
  // Both dual coupled modes cover the exact same asymmetric corner (2θ, ω) coordinates.
  assert.ok(Math.abs(c1[0].pose.twoTheta - c2[0].pose.twoTheta) < 1e-9);
  assert.ok(Math.abs(c1[0].pose.omega - c2[0].pose.omega) < 1e-9);
  assert.ok(Math.abs(c1.at(-1)!.pose.twoTheta - c2.at(-1)!.pose.twoTheta) < 1e-9);
  assert.ok(Math.abs(c1.at(-1)!.pose.omega - c2.at(-1)!.pose.omega) < 1e-9);
  // Absolute step bounds on ω work independently of relative/absolute 2θ scan bounds.
  const absStep = {
    ...rsm0d,
    range: "relative" as const,
    start: -0.4,
    end: 0.4,
    step: 0.4,
    stepRange: "absolute" as const,
    stepStart: rsm0d.base.omega - 0.5,
    stepEnd: rsm0d.base.omega + 1.1,
    rows: 3,
  };
  const absStepPts = planPoints(absStep);
  assert.ok(Math.abs(absStepPts[0].pose.omega - (rsm0d.base.omega - 0.5)) < 1e-9);
  assert.ok(Math.abs(absStepPts.at(-1)!.pose.omega - (rsm0d.base.omega + 1.1)) < 1e-9);

  // Switching RSM to 2θ-step ω-scan: 0D steps 2θ (fixed per row) and scans ω;
  // 1D acquires fixed-2θ snapshot bands automatically tiled to cover asymmetric [stepStart, stepEnd].
  const omega0d = switchRsmScan(rsm0d, "twoThetaStepOmega", rsm0d.base);
  assert.equal(rsmScanKind(omega0d), "twoThetaStepOmega");
  assert.equal(omega0d.axis, "omega");
  const omega0dPts = planPoints(omega0d);
  assert.equal(omega0dPts[0].pose.twoTheta, omega0dPts[1].pose.twoTheta);
  assert.ok(omega0dPts[1].pose.omega > omega0dPts[0].pose.omega);

  // Multi-position 2θ snapshot tiling (matches SmartLab Studio II: -5..+2 => 7.0° span with 3.8° window => 2 scans).
  assert.equal(rsm1DBandCount(3.8, 3.8), 1);
  assert.equal(rsm1DBandCount(7.0, 3.8), 2);
  assert.equal(rsm1DBandCount(7.0, 7.35), 1);
  assert.ok(Math.abs(rsm1DBandCenter(45, 52, 3.8, 0, 2) - 46.9) < 1e-9);
  assert.ok(Math.abs(rsm1DBandCenter(45, 52, 3.8, 1, 2) - 50.1) < 1e-9);

  // Fractional & large omegaSpans stay valid when switching to 2θ-step ω 1D (no step-multiple / 25k errors).
  for (const trickySpan of [1.03, 1.25, 4.0]) {
    const tricky = switchRsmScan(
      { ...rsm0d, stepStart: -trickySpan, stepEnd: trickySpan, omegaSpan: trickySpan, acquisition: "1d" },
      "twoThetaStepOmega",
      rsm0d.base,
    );
    assert.doesNotThrow(() => planSummary(tricky));
    assert.ok(planSummary(tricky).totalPoints <= 25000);
  }

  const rsm1dOmega = switchAcquisition(omega0d, "1d", rsm0d.base);
  assert.equal(is1DOmegaRsm(rsm1dOmega), true);
  assert.equal(rsm1dOmega.axis, "omega");
  assert.equal(rsm1dOmega.speed, 10);
  assert.equal(rsm1dOmega.detectorWindow, HYPIX_1D_DEFAULT_WINDOW);
  const sum1d = planSummary(rsm1dOmega);
  assert.equal(sum1d.bands, 1);
  assert.equal(sum1d.channels, 191);
  assert.equal(sum1d.totalPoints, sum1d.bands * sum1d.points * sum1d.channels);
  assert.ok(sum1d.seconds < planSummary(omega0d).seconds);

  // Asymmetric 2θ range (-5.0 .. +2.0 relative = 7.0° total) tiles 2 overlapping fixed-2θ snapshot bands seamlessly.
  const wideMultiBand = {
    ...rsm1dOmega,
    range: "relative" as const,
    start: -0.2,
    end: 0.4,
    step: 0.2,
    stepRange: "relative" as const,
    stepStart: -5.0,
    stepEnd: 2.0,
  };
  const multiSum = planSummary(wideMultiBand);
  assert.equal(multiSum.bands, 2);
  const multiPts = planPoints(wideMultiBand);
  const min2t = Math.min(...multiPts.map((p) => p.pose.twoTheta));
  const max2t = Math.max(...multiPts.map((p) => p.pose.twoTheta));
  assert.ok(Math.abs(min2t - (rsm0d.base.twoTheta - 5.0)) < 1e-7);
  assert.ok(Math.abs(max2t - (rsm0d.base.twoTheta + 2.0)) < 1e-7);
  // Expanding detectorWindow to 7.35° collapses the same 7.0° span back to 1 scan and halves scan time.
  const collapsedSum = planSummary({ ...wideMultiBand, detectorWindow: HYPIX_1D_MAX_WINDOW });
  assert.equal(collapsedSum.bands, 1);
  assert.ok(Math.abs(collapsedSum.seconds * 2 - multiSum.seconds) < 1e-9);

  // 1D single exposure (stationary/multi-2θ ω-step still exposure) uses dwell per ω step with full exposure on all edges.
  const rsm1dSingle = switchAcquisition(rsm0d, "1d-single", rsm0d.base);
  assert.equal(is1DOmegaRsm(rsm1dSingle), true);
  assert.equal(rsm1dSingle.axis, "omega");
  const singleQuick = {
    ...rsm1dSingle,
    range: "absolute" as const,
    start: rsm0d.base.omega - 0.2,
    end: rsm0d.base.omega + 0.2,
    step: 0.2,
    stepRange: "relative" as const,
    stepStart: -0.5,
    stepEnd: 0.5,
    dwell: 2,
    detectorWindow: 1.0,
  };
  const singleSum = planSummary(singleQuick);
  assert.equal(singleSum.bands, 1);
  assert.equal(singleSum.seconds, 3 * 2);
  assert.equal(singleSum.effectiveExposureSeconds, 2);
  assert.equal(pointTimeSeconds(singleQuick, singleSum, 0), 2);
  assert.equal(pointTimeSeconds(singleQuick, singleSum, singleSum.channels), 4);
  const singleCsv = csv({
    plan: singleQuick,
    sample: "film",
    spectrum: "ka1",
    data: planPoints(singleQuick).map((pt) => measure(pt, "film", "ka1", singleQuick.slit)),
    complete: true,
  })
    .split("\n")
    .map((l) => l.split(","));
  const sHdr = singleCsv[0];
  assert.equal(singleCsv[1][sHdr.indexOf("acquisition_mode")], "1d-single");
  assert.equal(singleCsv[1][sHdr.indexOf("speed_per_min")], "");
  assert.equal(singleCsv[1][sHdr.indexOf("dwell_s")], "2");
  assert.equal(singleCsv[1][sHdr.indexOf("exposure_s")], "2");
  assert.equal(singleCsv[1][sHdr.indexOf("detector_window_deg")], "1");
  assert.throws(() => planSummary({ ...preset("symmetric", "film", flat), acquisition: "1d-single" }));

  const pts1d = planPoints(rsm1dOmega);
  assert.equal(pts1d.length, sum1d.totalPoints);
  assert.equal(pointTimeSeconds(rsm1dOmega, sum1d, 0), pointTimeSeconds(rsm1dOmega, sum1d, sum1d.channels - 1));
  assert.ok(
    Math.abs(pts1d[sum1d.channels - 1].pose.twoTheta - pts1d[0].pose.twoTheta - HYPIX_1D_DEFAULT_WINDOW) <
      1e-9,
  );
  // Variable detector window (narrow 1.0° and max 7.35°) adjusts channel span cleanly; out-of-range throws.
  const narrow = {
    ...rsm1dOmega,
    stepRange: "relative" as const,
    stepStart: -0.5,
    stepEnd: 0.5,
    detectorWindow: 1.0,
  };
  const narrowPts = planPoints(narrow);
  const narrowSum = planSummary(narrow);
  assert.equal(narrowSum.channels, 51);
  assert.ok(
    Math.abs(narrowPts[narrowSum.channels - 1].pose.twoTheta - narrowPts[0].pose.twoTheta - 1.0) <
      1e-9,
  );
  assert.ok(planSummary({ ...rsm1dOmega, detectorWindow: HYPIX_1D_MAX_WINDOW }).channels <= 201);
  assert.throws(() => planSummary({ ...rsm1dOmega, detectorWindow: 0.1 }));
  assert.throws(() => planSummary({ ...rsm1dOmega, detectorWindow: 8.0 }));

  // Measuring 1D 2θ-step ω-scan RSM captures the STO (200) substrate peak and writes valid CSV metadata.
  const quick1d = {
    ...rsm1dOmega,
    range: "absolute" as const,
    start: rsm1dOmega.base.omega - 0.2,
    end: rsm1dOmega.base.omega + 0.2,
    step: 0.1,
    stepRange: "relative" as const,
    stepStart: -0.5,
    stepEnd: 0.5,
    detectorWindow: 1.0,
  };
  const measured1d = planPoints(quick1d).map((pt) => measure(pt, "film", "ka1", quick1d.slit));
  assert.ok(Math.max(...measured1d.map((p) => p.rate)) > 1e4);
  const rsmCsv = csv({
    plan: quick1d,
    sample: "film",
    spectrum: "ka1",
    data: measured1d,
    complete: true,
  })
    .split("\n")
    .map((l) => l.split(","));
  const rsmHdr = rsmCsv[0];
  assert.equal(rsmCsv[1][rsmHdr.indexOf("detector_window_deg")], "1");
  assert.equal(
    Number(rsmCsv[1][rsmHdr.indexOf("exposure_s")]),
    planSummary(quick1d).intervalSeconds / 2,
  );

  // Switching back to ω-step 2θ-scan restores twoTheta axis and carries over the ω half-span.
  const backToOmegaStep = switchRsmScan(rsm1dOmega, "omegaStepTwoTheta", rsm0d.base);
  assert.equal(rsmScanKind(backToOmegaStep), "omegaStepTwoTheta");
  assert.equal(backToOmegaStep.axis, "twoTheta");
  assert.ok(backToOmegaStep.omegaSpan >= 1);

  // Fixed-ω grazing 1D-TDI uses full TDI exposure (60 * W / speed);
  // coupled symmetric 2θ/ω keeps 0D-equivalent exposure for single crystals while including W overrun.
  const graz1d = switchAcquisition(
    { ...preset("grazing", "film", flat), start: 45, end: 47, step: 0.1, speed: 12 },
    "1d",
    flat,
  );
  const grazSum = planSummary(graz1d);
  assert.ok(Math.abs(grazSum.effectiveExposureSeconds - (60 * HYPIX_1D_DEFAULT_WINDOW) / 12) < 1e-9);
  assert.ok(Math.abs(grazSum.seconds - (60 * (2 + HYPIX_1D_DEFAULT_WINDOW)) / 12) < 1e-9);
  const grazScan = {
    plan: graz1d,
    sample: "film" as const,
    spectrum: "ka1" as const,
    data: planPoints(graz1d).map((pt) => measure(pt, "film", "ka1", graz1d.slit)),
    complete: true,
  };
  const [header, firstRow] = csv(grazScan)
    .split("\n")
    .map((l) => l.split(","));
  assert.equal(firstRow[header.indexOf("acquisition_mode")], "1d");
  assert.equal(firstRow[header.indexOf("detector_window_deg")], String(HYPIX_1D_DEFAULT_WINDOW));
  assert.ok(Math.abs(Number(firstRow[header.indexOf("exposure_s")]) - grazSum.effectiveExposureSeconds) < 1e-9);

  const sym1d = switchAcquisition(
    { ...preset("symmetric", "film", flat), start: 45, end: 47, step: 0.1, speed: 12 },
    "1d",
    flat,
  );
  const symSum = planSummary(sym1d);
  assert.ok(Math.abs(symSum.effectiveExposureSeconds - symSum.intervalSeconds) < 1e-9);
  assert.ok(Math.abs(symSum.seconds - (60 * (2 + HYPIX_1D_DEFAULT_WINDOW)) / 12) < 1e-9);

  // Non-1D modes reject 1D acquisition.
  assert.throws(() => planSummary({ ...preset("height", "film", flat), acquisition: "1d" }));
});
