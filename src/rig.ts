import * as THREE from "three";
import { alignedMount, rad, surfacePose, type Pose, type SampleMount } from "./geometry.ts";
import type { OpticalTrain } from "./scans.ts";

const SCALE_MIN_MM = 110;
const SCALE_MAX_MM = 455;
const SCALE_LENGTH_M = (SCALE_MAX_MM - SCALE_MIN_MM) / 1000;
const SCALE_CENTER_X = (SCALE_MIN_MM + SCALE_MAX_MM) / 2000;

function createScaleTexture(): THREE.CanvasTexture | undefined {
  if (typeof document === "undefined") return undefined;
  const width = 2048;
  const height = 96;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  const grad = ctx.createLinearGradient(0, 0, 0, height);
  grad.addColorStop(0, "#eef1f5");
  grad.addColorStop(0.55, "#dfe4eb");
  grad.addColorStop(1, "#cfd6e0");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Subtle top/bottom machined bevel lines.
  ctx.fillStyle = "#8a94a6";
  ctx.fillRect(0, 0, width, 2);
  ctx.fillRect(0, height - 2, width, 2);

  const pxPerMm = width / (SCALE_MAX_MM - SCALE_MIN_MM);
  ctx.fillStyle = "#182030";
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.font = "600 32px ui-monospace, SFMono-Regular, Menlo, monospace";

  for (let mm = SCALE_MIN_MM; mm <= SCALE_MAX_MM; mm++) {
    const x = Math.round((mm - SCALE_MIN_MM) * pxPerMm);
    const isMajor50 = mm % 50 === 0;
    const isMajor10 = mm % 10 === 0;
    const isMid5 = mm % 5 === 0;
    const tickH = isMajor50 ? 46 : isMajor10 ? 38 : isMid5 ? 28 : 19;
    const tickW = isMajor50 ? 3 : isMajor10 ? 2 : 1.5;
    ctx.fillRect(x - tickW / 2, 2, tickW, tickH);
    if (isMajor50 && mm >= 150 && mm <= 450) {
      ctx.fillText(String(mm), x, 50);
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 16;
  texture.needsUpdate = true;
  return texture;
}

export function bindRig(root: THREE.Object3D) {
  const node = (name: string) => {
    const object = root.getObjectByName(name);
    if (!object) throw Error("モデルに駆動部 " + name + " がありません。");
    return object;
  };
  const source = node("SL_OMEGA"),
    receiver = node("SL_THETA_D"),
    inplane = node("SL_TWO_THETA_CHI");
  const lift = node("SL_Z"),
    chi = node("SL_CHI"),
    phi = node("SL_PHI"),
    ry = node("SL_RY"),
    rx = node("SL_RX");
  const openSoller = node("SL_INCIDENT_SOLLER_OPEN"),
    shortPsc = node("SL_INCIDENT_PSC_05"),
    receivingSoller = node("SL_SOLLER_25"),
    halfDegreePsa = node("SL_PSA_05"),
    receiverPsa = node("SL_RECEIVER_PSA"),
    receiverSoller = node("SL_RECEIVER_SOLLER"),
    rodAdapter = node("SL_ROD_ADAPTER"),
    rpsAdapter = node("SL_RPS_ADAPTER"),
    receivingSlit = node("SL_RECEIVING_SLIT"),
    cableRod = node("SL_CABLE_ROD"),
    cableRps = node("SL_CABLE_RPS"),
    cableRs1 = node("SL_CABLE_RS1"),
    cableDetector = node("SL_CABLE_DETECTOR"),
    detectorCarriage = node("SL_DETECTOR_CARRIAGE"),
    detectorCenter = node("SL_DETECTOR_CENTER");

  // The GLB parks spare parts at zero scale for viewers without a rig.
  for (const spare of [shortPsc, halfDegreePsa]) spare.scale.setScalar(1);

  // Build engraved millimeter guide scale (110–455 mm) along the front face of the receiving rail.
  const disposables: { dispose(): void }[] = [];
  const scaleGroup = new THREE.Group();
  scaleGroup.name = "SL_RECEIVING_SCALE";
  const scaleBackGeo = new THREE.BoxGeometry(SCALE_LENGTH_M + 0.002, 0.0115, 0.0018);
  const scaleBackMat = new THREE.MeshStandardMaterial({
    color: 0xbac2cf,
    metalness: 0.65,
    roughness: 0.35,
  });
  const scaleBack = new THREE.Mesh(scaleBackGeo, scaleBackMat);
  scaleBack.position.set(SCALE_CENTER_X, -0.0932, 0.0536);
  const scaleTex = createScaleTexture();
  const scaleFaceGeo = new THREE.PlaneGeometry(SCALE_LENGTH_M, 0.0105);
  const scaleFaceMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    ...(scaleTex ? { map: scaleTex } : {}),
    metalness: 0.25,
    roughness: 0.45,
  });
  const scaleFace = new THREE.Mesh(scaleFaceGeo, scaleFaceMat);
  scaleFace.position.set(SCALE_CENTER_X, -0.0932, 0.0546);
  scaleGroup.add(scaleBack, scaleFace);
  inplane.add(scaleGroup);
  disposables.push(scaleBackGeo, scaleBackMat, scaleFaceGeo, scaleFaceMat);
  if (scaleTex) disposables.push(scaleTex);

  // Machined index pointer ("目指し位置") riding on the HyPix carriage at cameraLength + 50 mm
  // (350 mm on the scale when the detector window is at 300 mm, 200 mm when at 150 mm).
  const pointerGroup = new THREE.Group();
  pointerGroup.name = "SL_DETECTOR_POINTER";
  const pointerFootGeo = new THREE.BoxGeometry(0.014, 0.009, 0.004);
  const pointerFootMat = new THREE.MeshStandardMaterial({
    color: 0xd6dce5,
    metalness: 0.72,
    roughness: 0.28,
  });
  const pointerFoot = new THREE.Mesh(pointerFootGeo, pointerFootMat);
  pointerFoot.position.set(0.35, -0.083, 0.0532);
  const pointerNotchGeo = new THREE.BoxGeometry(0.0016, 0.0065, 0.0026);
  const pointerNotchMat = new THREE.MeshStandardMaterial({
    color: 0x1c2536,
    metalness: 0.4,
    roughness: 0.5,
  });
  const pointerNotch = new THREE.Mesh(pointerNotchGeo, pointerNotchMat);
  pointerNotch.position.set(0.35, -0.0858, 0.0548);
  pointerGroup.add(pointerFoot, pointerNotch);
  detectorCarriage.add(pointerGroup);
  disposables.push(pointerFootGeo, pointerFootMat, pointerNotchGeo, pointerNotchMat);

  // Flexible replacement detector lead rendered when the carriage slides away from its 300 mm datum.
  const dynamicCableMat = new THREE.MeshStandardMaterial({
    color: 0x20242c,
    metalness: 0.1,
    roughness: 0.75,
  });
  const dynamicDetectorCable = new THREE.Mesh(new THREE.BufferGeometry(), dynamicCableMat);
  dynamicDetectorCable.name = "SL_CABLE_DETECTOR_DYNAMIC";
  dynamicDetectorCable.visible = false;
  inplane.add(dynamicDetectorCable);
  disposables.push(dynamicCableMat);

  let currentDistanceMm = 300;
  function setDetectorDistance(distanceMm: number) {
    const clamped = Math.max(150, Math.min(300, Number.isFinite(distanceMm) ? distanceMm : 300));
    const dx = (clamped - 300) / 1000;
    detectorCarriage.position.x = dx;
    const shifted = Math.abs(clamped - 300) > 0.5;
    cableDetector.visible = !shifted;
    dynamicDetectorCable.visible = shifted;
    if (shifted && Math.abs(clamped - currentDistanceMm) > 1e-6) {
      const start = new THREE.Vector3(0.401, -0.12, 0.058);
      const end = new THREE.Vector3(0.425 + dx, -0.028, 0.055);
      const mid1 = new THREE.Vector3(0.401, -0.135, 0.095);
      const mid2 = new THREE.Vector3(0.425 + dx * 0.75, -0.085, 0.092);
      const curve = new THREE.CatmullRomCurve3([start, mid1, mid2, end]);
      dynamicDetectorCable.geometry.dispose();
      dynamicDetectorCable.geometry = new THREE.TubeGeometry(curve, 24, 0.0042, 8, false);
    }
    currentDistanceMm = clamped;
  }

  function setOptics(train: OpticalTrain) {
    const inPlane = train === "inPlane";
    const twoDim = train === "twoDim";
    openSoller.visible = !inPlane;
    shortPsc.visible = inPlane;
    receivingSoller.visible = !inPlane && !twoDim;
    halfDegreePsa.visible = inPlane && !twoDim;
    receiverPsa.visible =
      receiverSoller.visible =
      rodAdapter.visible =
      rpsAdapter.visible =
      receivingSlit.visible =
        !twoDim;
    cableRod.visible = cableRps.visible = cableRs1.visible = !twoDim;
  }
  // The in-plane PSA is mounted in slot 2 with its top face toward the operator.
  halfDegreePsa.rotation.x = Math.PI / 2;
  setOptics("outOfPlane");
  setDetectorDistance(300);
  return {
    enclosure: node("SL_ENCLOSURE"),
    fixedBase: node("SL_GONIO_BASE"),
    zBase: node("SL_Z_BASE"),
    zMotor: node("SL_Z_MOTOR"),
    rxMotor: node("SL_RX_MOTOR"),
    ryMotor: node("SL_RY_MOTOR"),
    source,
    receiver,
    inplane,
    detectorCarriage,
    detectorCenter,
    chi,
    phi,
    rx,
    setOptics,
    setDetectorDistance,
    dispose() {
      dynamicDetectorCable.geometry.dispose();
      for (const item of disposables) item.dispose();
    },
    apply(p: Pose, mount: SampleMount = alignedMount) {
      const sp = surfacePose(p, mount);
      // Blender Z-up → glTF Y-up maps laboratory (x,y,z) to (x,z,-y).
      source.rotation.z = -p.omega * rad;
      receiver.rotation.z = (p.twoTheta - p.omega) * rad;
      inplane.rotation.y = -p.twoThetaChi * rad;
      lift.position.y = (p.z - mount.z) / 1000;
      chi.rotation.x = p.chi * rad;
      phi.rotation.y = -p.phi * rad;
      ry.rotation.z = -sp.ry * rad;
      rx.rotation.x = sp.rx * rad;
    },
  };
}
