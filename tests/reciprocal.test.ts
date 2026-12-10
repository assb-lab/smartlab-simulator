import assert from "node:assert/strict";
import test from "node:test";
import { flat, geometry, K_ALPHA1, K_ALPHA2, validatePose, type Vec } from "../src/geometry.ts";
import { reflections } from "../src/crystal.ts";
import {
  accessibleReflections,
  axisTrace,
  measuredTrace,
  plannedTrace,
  projectQ,
  qLimit,
  reflectionPose,
} from "../src/reciprocal.ts";
import { planPoints, preset, type ScanPoint } from "../src/scans.ts";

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
