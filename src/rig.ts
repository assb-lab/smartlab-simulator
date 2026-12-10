import type { Object3D } from "three";
import { rad, type Pose } from "./geometry.ts";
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
    openPsa = node("SL_PSA_OPEN"),
    halfDegreePsa = node("SL_PSA_05");
  // The GLB parks spare parts at zero scale for viewers without a rig.
  for (const spare of [shortPsc, halfDegreePsa]) spare.scale.setScalar(1);
  function setOptics(train: OpticalTrain) {
    openSoller.visible = train !== "inplane";
    shortPsc.visible = train === "inplane";
    openPsa.visible = train === "open";
    halfDegreePsa.visible = train !== "open";
    // Local beam axis is +X. A quarter-turn brings the top face to the operator.
    halfDegreePsa.rotation.x = train === "inplane" ? Math.PI / 2 : 0;
  }
  setOptics("open");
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
    apply(p: Pose) {
      // Blender Z-up → glTF Y-up maps laboratory (x,y,z) to (x,z,-y).
      source.rotation.z = -p.omega * rad;
      receiver.rotation.z = (p.twoTheta - p.omega) * rad;
      inplane.rotation.y = -p.twoThetaChi * rad;
      lift.position.y = p.z / 1000;
      chi.rotation.x = p.chi * rad;
      phi.rotation.y = -p.phi * rad;
      ry.rotation.z = -p.ry * rad;
      rx.rotation.x = p.rx * rad;
    },
  };
}
