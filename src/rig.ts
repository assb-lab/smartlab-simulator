import type { Object3D } from "three";
import { alignedMount, rad, surfacePose, type Pose, type SampleMount } from "./geometry.ts";
import type { OpticalTrain } from "./scans.ts";

export function bindRig(root: Object3D) {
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
    halfDegreePsa = node("SL_PSA_05");
  // The GLB parks spare parts at zero scale for viewers without a rig.
  for (const spare of [shortPsc, halfDegreePsa]) spare.scale.setScalar(1);
  function setOptics(train: OpticalTrain) {
    const inPlane = train === "inPlane";
    openSoller.visible = receivingSoller.visible = !inPlane;
    shortPsc.visible = halfDegreePsa.visible = inPlane;
  }
  // The in-plane PSA is mounted in slot 2 with its top face toward the operator.
  halfDegreePsa.rotation.x = Math.PI / 2;
  setOptics("outOfPlane");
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
    chi,
    phi,
    rx,
    setOptics,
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
