import assert from "node:assert/strict";
import test from "node:test";
import {
  add,
  dot,
  flat,
  geometry,
  K_ALPHA1,
  K_ALPHA2,
  labToSample,
  scale,
  scatteringTriangle,
  validatePose,
  type Vec,
} from "../src/geometry.ts";
import { reflections } from "../src/crystal.ts";
import {
  accessibleReflections,
  axisTrace,
  coplanarBlind,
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
