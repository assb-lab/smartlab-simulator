import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Vector3 } from "three";
import { flat, geometry, type Vec } from "../src/geometry.ts";
import { bindRig } from "../src/rig.ts";

test("shipped GLB focal points and sample surface follow diffraction geometry in world space", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const rig = bindRig(scene);
  const focus = scene.getObjectByName("SL_SOURCE_FOCUS")!,
    detector = scene.getObjectByName("SL_DETECTOR_CENTER")!,
    surface = scene.getObjectByName("SL_SAMPLE")!;
  assert.ok(focus && detector && surface);
  function compare(t: Vector3, [x, y, z]: Vec) {
    assert.ok(t.distanceTo(new Vector3(x, z, -y)) < 2e-7);
  }
  for (const pose of [
    flat,
    { ...flat, omega: 27, twoTheta: 54 },
    { ...flat, omega: 0.3, twoTheta: 0.3, twoThetaChi: 73, phi: 48 },
    {
      ...flat,
      omega: 12,
      twoTheta: 35,
      twoThetaChi: -21,
      chi: 34,
      phi: 12,
      z: -1.7,
      rx: 2.7,
      ry: -3,
    },
  ]) {
    rig.apply(pose);
    scene.updateMatrixWorld(true);
    const g = geometry(pose);
    compare(focus.getWorldPosition(new Vector3()).multiplyScalar(-1 / 0.3), g.ki);
    compare(detector.getWorldPosition(new Vector3()).multiplyScalar(1 / 0.3), g.kf);
    compare(surface.getWorldPosition(new Vector3()), [0, 0, pose.z / 1000]);
    compare(new Vector3(0, 1, 0).transformDirection(surface.matrixWorld), g.normal);
  }
});
