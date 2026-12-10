import test from "node:test";
import assert from "node:assert/strict";
import { flat } from "../src/geometry.ts";
import { intensity } from "../src/intensity.ts";
import {
  preset,
  planPoints,
  planSummary,
  pointTimeSeconds,
  normalizePlan,
  measure,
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
