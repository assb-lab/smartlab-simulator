import test from "node:test";
import assert from "node:assert/strict";
import { flat } from "../src/geometry.ts";
import { intensity } from "../src/intensity.ts";
import {
  HYPIX_1D_DEFAULT_WINDOW,
  HYPIX_1D_MAX_WINDOW,
  is1DRsm,
  preset,
  planPoints,
  planSummary,
  pointTimeSeconds,
  normalizePlan,
  measure,
  supports1D,
  switchAcquisition,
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

test("HyPix 1D mode supports variable detector window in 1D-RSM and 1D continuous scans", () => {
  assert.equal(supports1D("rsm"), true);
  assert.equal(supports1D("symmetric"), true);
  assert.equal(supports1D("grazing"), true);
  assert.equal(supports1D("inplane"), false);
  assert.equal(supports1D("height"), false);
  assert.equal(supports1D("rocking"), false);

  // Switching RSM from 0D to 1D changes the scan axis to ω with a default 3.8° 2θ detector window.
  const rsm0d = preset("rsm", "film", flat);
  const rsm1d = switchAcquisition(rsm0d, "1d", rsm0d.base);
  assert.equal(is1DRsm(rsm1d), true);
  assert.equal(rsm1d.axis, "omega");
  assert.equal(rsm1d.detectorWindow, HYPIX_1D_DEFAULT_WINDOW);
  const sum1d = planSummary(rsm1d);
  assert.equal(sum1d.channels, 191);
  assert.equal(sum1d.totalPoints, sum1d.rows * sum1d.channels);
  assert.ok(sum1d.seconds < planSummary(rsm0d).seconds);

  const pts1d = planPoints(rsm1d);
  assert.equal(pts1d.length, sum1d.totalPoints);
  // All channels in the same ω step share the same acquisition timestamp and span ±W/2 in 2θ.
  assert.equal(pointTimeSeconds(rsm1d, sum1d, 0), pointTimeSeconds(rsm1d, sum1d, sum1d.channels - 1));
  assert.ok(
    Math.abs(pts1d[sum1d.channels - 1].pose.twoTheta - pts1d[0].pose.twoTheta - HYPIX_1D_DEFAULT_WINDOW) <
      1e-9,
  );
  // Variable detector window (e.g. max 7.35° and narrow 1.0°) adjusts channel span cleanly, while out-of-range throws.
  const narrow = { ...rsm1d, detectorWindow: 1.0 };
  const narrowPts = planPoints(narrow);
  const narrowSum = planSummary(narrow);
  assert.equal(narrowSum.channels, 51);
  assert.ok(
    Math.abs(narrowPts[narrowSum.channels - 1].pose.twoTheta - narrowPts[0].pose.twoTheta - 1.0) <
      1e-9,
  );
  assert.ok(planSummary({ ...rsm1d, detectorWindow: HYPIX_1D_MAX_WINDOW }).channels <= 201);
  assert.throws(() => planSummary({ ...rsm1d, detectorWindow: 0.1 }));
  assert.throws(() => planSummary({ ...rsm1d, detectorWindow: 8.0 }));

  // Measuring the 1D-RSM captures the STO (200) substrate peak inside the 2D scan data.
  const quick1d = { ...rsm1d, start: rsm1d.base.omega - 0.2, end: rsm1d.base.omega + 0.2, step: 0.1, detectorWindow: 1.0 };
  const measured1d = planPoints(quick1d).map((pt) => measure(pt, "film", "ka1", quick1d.slit));
  assert.ok(Math.max(...measured1d.map((p) => p.rate)) > 1e4);

  // Switching back from 1D-RSM to 0D-RSM restores twoTheta axis.
  const backTo0d = switchAcquisition(rsm1d, "continuous", rsm0d.base);
  assert.equal(is1DRsm(backTo0d), false);
  assert.equal(backTo0d.axis, "twoTheta");

  // 1D continuous symmetric scan computes TDI effective exposure = 60 * W / speed.
  const sym1d = switchAcquisition(
    { ...preset("symmetric", "film", flat), start: 45, end: 47, step: 0.1, speed: 12 },
    "1d",
    flat,
  );
  const symSum = planSummary(sym1d);
  assert.ok(Math.abs(symSum.effectiveExposureSeconds - (60 * HYPIX_1D_DEFAULT_WINDOW) / 12) < 1e-9);
  const symScan = {
    plan: sym1d,
    sample: "film" as const,
    spectrum: "ka1" as const,
    data: planPoints(sym1d).map((pt) => measure(pt, "film", "ka1", sym1d.slit)),
    complete: true,
  };
  const [header, firstRow] = csv(symScan)
    .split("\n")
    .map((l) => l.split(","));
  assert.equal(firstRow[header.indexOf("acquisition_mode")], "1d");
  assert.ok(Math.abs(Number(firstRow[header.indexOf("exposure_s")]) - symSum.effectiveExposureSeconds) < 1e-9);
  // Non-1D modes reject 1D acquisition.
  assert.throws(() => planSummary({ ...preset("height", "film", flat), acquisition: "1d" }));
});
