import assert from "node:assert/strict";
import test from "node:test";
import { flat, validatePose } from "../src/geometry.ts";
import { interpolatePose, travelMilliseconds } from "../src/motion.ts";

test("synchronized motion traverses intermediate poses within the coupled arm limits", () => {
  const from = { ...flat, z: -2, omega: 85, twoTheta: 80 };
  const to = { ...flat, z: 2, twoThetaChi: 110, omega: 60, twoTheta: 160 };
  assert.equal(travelMilliseconds(from, from), 0);
  assert.ok(travelMilliseconds(from, to) > 0);
  assert.equal(interpolatePose(from, to, 0), from);
  assert.equal(interpolatePose(from, to, 1), to);
  const middle = interpolatePose(from, to, 0.5);
  assert.equal(middle.twoThetaChi, 55);
  assert.equal(middle.z, 0);
  for (let i = 0; i <= 20; i++) validatePose(interpolatePose(from, to, i / 20));
});
