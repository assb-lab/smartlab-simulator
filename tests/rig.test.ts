import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Box3, Mesh, Raycaster, Vector3 } from "three";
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

test("the Rx and Ry motor housings are separate visible solids attached to their driving stage", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const rig = bindRig(scene);
  for (const [motor, parent, orientation] of [
    [rig.rxMotor, "SL_RY", "z"],
    [rig.ryMotor, "SL_PHI", "x"],
  ] as const) {
    assert.equal(motor.parent?.name, parent);
    const meshes: Mesh[] = [];
    motor.traverse((n) => {
      if (n instanceof Mesh && n.visible) meshes.push(n);
    });
    assert.ok(meshes.length > 0);
    const extent = new Box3().setFromObject(motor).getSize(new Vector3());
    assert.ok(extent[orientation] > 0.045 && extent[orientation] > 1.8 * extent.y);
  }
  rig.apply({ ...flat, phi: 40, ry: 2 });
  scene.updateMatrixWorld(true);
  assert.ok(
    rig.rxMotor
      .getWorldPosition(new Vector3())
      .distanceTo(rig.ryMotor.getWorldPosition(new Vector3())) > 0.06,
  );
});

test("the Z housing sits at the lower right of the holder when viewed from the front", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const rig = bindRig(scene),
    sample = scene.getObjectByName("SL_SAMPLE")!;
  const position = (o: typeof sample) => o.getWorldPosition(new Vector3());
  const bounds = new Box3().setFromObject(rig.zMotor);
  const extent = bounds.getSize(new Vector3());
  const center = bounds.getCenter(new Vector3()).sub(position(sample));
  // The end face points toward the operator (+glTF Z), below and right of the sample.
  assert.ok(center.x > 0 && center.y < 0 && center.z > 0);
  assert.ok(extent.z > extent.y && extent.x > 0 && extent.y > 0);
  assert.equal(rig.zMotor.parent, rig.zBase);
  const fixed = position(rig.zMotor);
  for (const z of [-2, 0, 2]) {
    rig.apply({ ...flat, z });
    scene.updateMatrixWorld(true);
    assert.ok(position(rig.zMotor).distanceTo(fixed) < 1e-9);
    assert.ok(position(sample).distanceTo(new Vector3(0, z / 1000, 0)) < 1e-9);
  }
});

test("the modeled slits surround the open beam path, which ends at the HyPix entrance window", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const rig = bindRig(scene);
  const incident = scene.getObjectByName("SL_INCIDENT_OPTICS")!;
  const receiving = scene.getObjectByName("SL_RECEIVING_OPTICS")!;
  assert.equal(incident.parent, rig.source);
  assert.equal(receiving.parent, rig.inplane);
  // Parallel rays 3 mm above the centreline strike the modeled slit blades.
  for (const [optics, start, end] of [
    [incident, -0.12, -0.1],
    [receiving, 0.1, 0.12],
  ] as const) {
    const offsetRay = new Raycaster(
      new Vector3(start, 0.003, 0),
      new Vector3(1, 0, 0),
      0,
      end - start,
    );
    assert.ok(offsetRay.intersectObject(optics).length > 0);
  }
  for (const pose of [flat, { ...flat, omega: 5, twoTheta: 38, twoThetaChi: 27 }]) {
    rig.apply(pose);
    scene.updateMatrixWorld(true);
    const {
      ki,
      kf: [x, y, z],
    } = geometry(pose);
    const incoming = new Vector3(ki[0], ki[2], -ki[1]);
    const sourceRay = new Raycaster(incoming.clone().multiplyScalar(-0.295), incoming, 0, 0.295);
    assert.equal(sourceRay.intersectObject(rig.source).length, 0);
    const ray = new Raycaster(new Vector3(), new Vector3(x, z, -y), 0, 0.301);
    const [entrance] = ray.intersectObject(rig.inplane);
    assert.ok(entrance && Math.abs(entrance.distance - 0.3) < 0.0015);
  }
});
