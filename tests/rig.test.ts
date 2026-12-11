import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Box3, Mesh, Raycaster, Vector3, type Object3D } from "three";
import { axes, flat, geometry, Z_HALF_CUT, type Vec } from "../src/geometry.ts";
import { bindRig } from "../src/rig.ts";

function visibleMeshes(root: Object3D) {
  const meshes: Mesh[] = [];
  root.traverseVisible((part) => {
    if (part instanceof Mesh) meshes.push(part);
  });
  return meshes;
}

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
    compare(surface.getWorldPosition(new Vector3()), [0, 0, (pose.z - Z_HALF_CUT) / 1000]);
    compare(new Vector3(0, 1, 0).transformDirection(surface.matrixWorld), g.normal);
  }
});

test("the receiving connector box has three adjacent leads, an empty ATT port and a separate detector lead", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const panel = scene.getObjectByName("SL_RECEIVING_PANEL")!;
  const ports = panel.children
    .filter((part) => part.name.startsWith("SL_PORT_"))
    .sort((a, b) => a.position.x - b.position.x);
  assert.deepEqual(
    ports.map((p) => p.name),
    ["SL_PORT_RS1", "SL_PORT_ROD", "SL_PORT_RPS", "SL_PORT_ATT", "SL_PORT_DETECTOR"],
  );
  const locations = ports.map((p) => p.getWorldPosition(new Vector3()));
  const pitch = (locations[3].x - locations[0].x) / 3;
  assert.ok(pitch > 0 && locations[4].x - locations[3].x > 2 * pitch);
  for (const id of ["RS1", "ROD", "RPS", "DETECTOR"]) {
    const cable = scene.getObjectByName("SL_CABLE_" + id)!;
    const device = scene.getObjectByName("SL_DEVICE_" + id)!;
    const socket = scene.getObjectByName("SL_PORT_" + id)!;
    assert.ok(cable && device && socket);
    assert.equal(cable.parent, socket);
    const jacketVertices: Vector3[] = [];
    cable.traverse((part) => {
      if (!(part instanceof Mesh) || !/control cable|detector lead/.test(part.material.name))
        return;
      const positions = part.geometry.getAttribute("position");
      for (let i = 0; i < positions.count; i++) {
        jacketVertices.push(part.localToWorld(new Vector3().fromBufferAttribute(positions, i)));
      }
    });
    // The flexible jacket meets the outward end of each 18.7 mm strain relief.
    for (const end of [device, socket]) {
      const tip = end.localToWorld(new Vector3(0, 0, 0.0187));
      assert.ok(jacketVertices.some((v) => v.distanceTo(tip) < 0.0035));
    }
  }
  assert.equal(scene.getObjectByName("SL_CABLE_ATT"), undefined);
  // Device sockets stay on the exposed face of the slit box and in the
  // recessed pockets of the two exchange-unit feet when the stations move.
  for (const [id, stationName, local] of [
    ["RS1", "SL_RECEIVING_SLIT", [0.007, -0.078, 0.0435]],
    ["ROD", "SL_RECEIVER_PSA", [0, -0.064, -0.001]],
    ["RPS", "SL_RECEIVER_SOLLER", [0, -0.064, -0.001]],
  ] as const) {
    const station = scene.getObjectByName(stationName)!;
    const device = scene.getObjectByName("SL_DEVICE_" + id)!;
    const socket = station.worldToLocal(device.getWorldPosition(new Vector3()));
    assert.ok(socket.distanceTo(new Vector3(...local)) < 1e-7);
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

test("the receiving arm clears both tip/tilt motors throughout rotation and Z travel", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const rig = bindRig(scene);
  const origin = new Vector3();
  const lift = scene.getObjectByName("SL_Z")!;
  let travel = 0;
  for (const z of [axes.z.min, axes.z.max]) {
    rig.apply({ ...flat, z });
    travel = Math.max(travel, lift.getWorldPosition(new Vector3()).length());
  }
  rig.apply(flat);
  scene.updateMatrixWorld(true);
  // All rotations in these two branches have the same pivot. Only the lift
  // translates it, so one pair of radial bounds covers even simultaneous tilts.
  for (const pivot of [
    lift,
    rig.chi,
    rig.phi,
    rig.rxMotor.parent!,
    rig.rx,
    rig.receiver,
    rig.inplane,
  ]) {
    assert.ok(pivot.getWorldPosition(new Vector3()).length() < 1e-7, pivot.name);
  }
  const point = new Vector3();
  let reach = 0;
  for (const motor of [rig.rxMotor, rig.ryMotor]) {
    for (const mesh of visibleMeshes(motor)) {
      const positions = mesh.geometry.getAttribute("position");
      for (let i = 0; i < positions.count; i++) {
        point.fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld);
        reach = Math.max(reach, point.length());
      }
    }
  }
  const slit = scene.getObjectByName("SL_RECEIVING_SLIT")!;
  const nose = new Box3().setFromObject(slit).min.x;
  const tip = new Box3().setFromObject(rig.ryMotor).max.x;
  assert.ok(Math.abs(nose - tip - 0.034) < 1e-6);

  for (const train of ["outOfPlane", "inPlane"] as const) {
    rig.setOptics(train);
    let innerRadius = Infinity;
    const bounds = new Box3();
    // A box enclosing one triangle gives a conservative distance even for
    // degenerate triangles. Include the original arm, guides, leads and HyPix.
    for (const mesh of visibleMeshes(rig.receiver)) {
      const positions = mesh.geometry.getAttribute("position");
      const index = mesh.geometry.index;
      const count = index ? index.count : positions.count;
      for (let i = 0; i < count; i += 3) {
        bounds.makeEmpty();
        for (let j = i; j < i + 3; j++) {
          point.fromBufferAttribute(positions, index?.getX(j) ?? j).applyMatrix4(mesh.matrixWorld);
          bounds.expandByPoint(point);
        }
        innerRadius = Math.min(innerRadius, bounds.distanceToPoint(origin));
      }
    }
    assert.ok(Number.isFinite(innerRadius) && reach > 0);
    assert.ok(innerRadius - reach - travel > 0.01, `${train} motor clearance`);
  }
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
  for (const z of [-2, 0, Z_HALF_CUT, 2, 4]) {
    rig.apply({ ...flat, z });
    scene.updateMatrixWorld(true);
    assert.ok(position(rig.zMotor).distanceTo(fixed) < 1e-9);
    assert.ok(position(sample).distanceTo(new Vector3(0, (z - Z_HALF_CUT) / 1000, 0)) < 1e-9);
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
    [receiving, 0.125, 0.145],
  ] as const) {
    const offsetRay = new Raycaster(
      new Vector3(start, 0.003, 0),
      new Vector3(1, 0, 0),
      0,
      end - start,
    );
    assert.ok(offsetRay.intersectObject(optics).length > 0);
  }
  for (const [train, pose] of [
    ["outOfPlane", flat],
    ["inPlane", { ...flat, omega: 5, twoTheta: 38, twoThetaChi: 27 }],
  ] as const) {
    rig.setOptics(train);
    rig.apply(pose);
    scene.updateMatrixWorld(true);
    const {
      ki,
      kf: [x, y, z],
    } = geometry(pose);
    const incoming = new Vector3(ki[0], ki[2], -ki[1]);
    const sourceRay = new Raycaster(incoming.clone().multiplyScalar(-0.295), incoming, 0, 0.295);
    assert.equal(sourceRay.intersectObjects(visibleMeshes(rig.source), false).length, 0);
    const ray = new Raycaster(new Vector3(), new Vector3(x, z, -y), 0, 0.301);
    const [entrance] = ray.intersectObjects(visibleMeshes(rig.inplane), false);
    assert.ok(entrance && Math.abs(entrance.distance - 0.3) < 0.0015);
  }
});

test("the receiving rail carries two exchange units, PSA open followed by the 2.5-degree Soller slit", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const optics = scene.getObjectByName("SL_RECEIVING_OPTICS")!;
  bindRig(scene).setOptics("outOfPlane");
  const units = optics.children
    .filter((part) => part.name.startsWith("SL_RECEIVER_") && !(part instanceof Mesh))
    .sort((a, b) => a.position.x - b.position.x);
  assert.deepEqual(
    units.map((part) => part.name),
    ["SL_RECEIVER_PSA", "SL_RECEIVER_SOLLER"],
  );
  const [psa, soller] = units.map((part) => new Box3().setFromObject(part));
  assert.ok(!psa.isEmpty() && !soller.isEmpty() && psa.max.x <= soller.min.x);
  // At the height of the engravings only those two cartridges occupy the rail
  // between the fixed aperture wall and the detector mount.
  const frontRay = (x: number) =>
    new Raycaster(new Vector3(x, 0.01, 0.08), new Vector3(0, 0, -1), 0, 0.16);
  assert.equal(
    frontRay((0.143 + psa.min.x) / 2).intersectObjects(visibleMeshes(optics), false).length,
    0,
  );
  assert.equal(
    frontRay((soller.max.x + 0.275) / 2).intersectObjects(visibleMeshes(optics), false).length,
    0,
  );
  for (const part of units) {
    assert.ok(frontRay(part.position.x).intersectObjects(visibleMeshes(part), false).length > 0);
  }
  // Probe unprinted silver just inside and outside each engraved area. The
  // underlying surface must be continuous in both depth and finish.
  for (const [unit, innerX, outerX, height] of [
    [units[0], 0.0155, 0.019, -0.0079],
    [units[1], -0.0108, -0.0185, 0.0095],
  ] as const) {
    const hits = [innerX, outerX].map(
      (x) =>
        new Raycaster(
          new Vector3(unit.position.x + x, height, 0.08),
          new Vector3(0, 0, -1),
        ).intersectObjects(visibleMeshes(unit), false)[0],
    );
    assert.ok(hits[0] && hits[1]);
    assert.ok(Math.abs(hits[0].distance - hits[1].distance) < 0.00005);
    assert.equal((hits[0].object as Mesh).material, (hits[1].object as Mesh).material);
  }
});

test("PSA open stays in slot 1 while slot 2 swaps the Soller for the rotated in-plane PSA", async () => {
  const bytes = gunzipSync(readFileSync(new URL("../models/smartlab.glb.gz", import.meta.url)));
  const { scene } = await new GLTFLoader().parseAsync(new Uint8Array(bytes).buffer, "");
  const rig = bindRig(scene);
  const open = scene.getObjectByName("SL_PSA_OPEN")!,
    receivingSoller = scene.getObjectByName("SL_SOLLER_25")!,
    psa = scene.getObjectByName("SL_PSA_05")!;
  const soller = scene.getObjectByName("SL_INCIDENT_SOLLER_OPEN")!,
    psc = scene.getObjectByName("SL_INCIDENT_PSC_05")!;
  assert.equal(open.parent?.name, "SL_RECEIVER_PSA");
  assert.equal(psa.parent?.name, "SL_RECEIVER_SOLLER");
  assert.equal(psa.parent, receivingSoller.parent);
  assert.equal(soller.parent, psc.parent);
  for (const train of ["outOfPlane", "inPlane", "outOfPlane"] as const) {
    rig.setOptics(train);
    scene.updateMatrixWorld(true);
    const inPlane = train === "inPlane";
    assert.deepEqual(
      [open.visible, receivingSoller.visible, psa.visible, soller.visible, psc.visible],
      [true, !inPlane, inPlane, !inPlane, inPlane],
    );
    const right = inPlane ? psa : receivingSoller;
    assert.ok(open.getWorldPosition(new Vector3()).distanceTo(new Vector3(0.17, 0, 0)) < 1e-7);
    assert.ok(right.getWorldPosition(new Vector3()).distanceTo(new Vector3(0.217, 0, 0)) < 1e-7);
    assert.ok(new Box3().setFromObject(open).max.x < new Box3().setFromObject(right).min.x);
    if (inPlane) {
      const normal = new Vector3(0, 1, 0).transformDirection(psa.matrixWorld);
      assert.ok(normal.distanceTo(new Vector3(0, 0, 1)) < 1e-8);
    }
    for (const installed of [open, right, inPlane ? psc : soller]) {
      const bounds = new Box3().setFromObject(installed);
      assert.ok(
        bounds
          .getSize(new Vector3())
          .toArray()
          .every((v) => v > 0.015),
      );
      assert.ok(
        Math.abs(bounds.getCenter(new Vector3()).x - installed.getWorldPosition(new Vector3()).x) <
          0.004,
      );
    }
  }
  // 2D-XRD optical train removes all receiving-rail modules, pedestals, and leads for wide-angle capture,
  // and slides the HyPix-3000 carriage along the millimeter guide scale (150–300 mm camera length).
  rig.setOptics("twoDim");
  rig.setDetectorDistance(150);
  rig.apply(flat);
  scene.updateMatrixWorld(true);
  for (const removed of [
    "SL_RECEIVER_PSA",
    "SL_RECEIVER_SOLLER",
    "SL_ROD_ADAPTER",
    "SL_RPS_ADAPTER",
    "SL_RECEIVING_SLIT",
    "SL_CABLE_ROD",
    "SL_CABLE_RPS",
    "SL_CABLE_RS1",
  ]) {
    assert.equal(scene.getObjectByName(removed)!.visible, false, `${removed} hidden in 2D-XRD`);
  }
  assert.ok(rig.detectorCenter.getWorldPosition(new Vector3()).distanceTo(new Vector3(0.15, 0, 0)) < 1e-7);
  const scaleObj = scene.getObjectByName("SL_RECEIVING_SCALE")!;
  const pointerObj = scene.getObjectByName("SL_DETECTOR_POINTER")!;
  assert.ok(scaleObj && pointerObj);
  const scaleBox = new Box3().setFromObject(scaleObj);
  assert.ok(scaleBox.min.x <= 0.112 && scaleBox.max.x >= 0.454);
  const pointerCenter = new Box3().setFromObject(pointerObj).getCenter(new Vector3());
  assert.ok(Math.abs(pointerCenter.x - 0.2) < 1e-4, `pointer at 150+50=200 mm, got ${pointerCenter.x}`);
  const ray150 = new Raycaster(new Vector3(), new Vector3(1, 0, 0), 0, 0.301);
  const [entrance150] = ray150.intersectObjects(visibleMeshes(rig.inplane), false);
  assert.ok(entrance150 && Math.abs(entrance150.distance - 0.15) < 0.0015);
  assert.equal(scene.getObjectByName("SL_CABLE_DETECTOR")!.visible, false);
  assert.equal(scene.getObjectByName("SL_CABLE_DETECTOR_DYNAMIC")!.visible, true);

  rig.setOptics("outOfPlane");
  rig.setDetectorDistance(300);
  scene.updateMatrixWorld(true);
  assert.equal(scene.getObjectByName("SL_RECEIVER_PSA")!.visible, true);
  assert.equal(scene.getObjectByName("SL_ROD_ADAPTER")!.visible, true);
  assert.equal(scene.getObjectByName("SL_RPS_ADAPTER")!.visible, true);
  assert.equal(scene.getObjectByName("SL_RECEIVING_SLIT")!.visible, true);
  assert.equal(scene.getObjectByName("SL_CABLE_DETECTOR")!.visible, true);
  assert.ok(rig.detectorCenter.getWorldPosition(new Vector3()).distanceTo(new Vector3(0.3, 0, 0)) < 1e-7);
  rig.dispose();
});
