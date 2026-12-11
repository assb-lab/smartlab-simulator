import { phaseDomainCount, phaseDomainInfos, phaseName, samplePhases } from "./stack.ts";
import { bindRig } from "./rig.ts";
import modelUrl from "../models/smartlab.glb.gz?url";
import { createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import {
  alignedMount,
  axes,
  flat,
  geometry,
  K_ALPHA1,
  K_ALPHA2,
  sampleRotationMatrix,
  scale,
  scatteringTriangle,
  type Pose,
  type ReciprocalFrame,
  type SampleMount,
  type Vec,
} from "./geometry.ts";
import { type Phase, type Reflection, type Sample } from "./crystal.ts";
import {
  detectorDistanceMm,
  is1DOmegaRsm,
  is1DRsm,
  is2DAcquisition,
  is2DRsm,
  modes,
  opticalTrains,
  planSummary,
  rsmScanKind,
  type Plan,
  type OpticalTrain,
  type ScanPoint,
} from "./scans.ts";

import type { Spectrum } from "./intensity.ts";
import {
  accessibleReflections,
  axisTrace,
  braggTwoTheta,
  coplanarBlind,
  detectorArc,
  domainColor,
  formatStructureFactor,
  isSampleHorizontal,
  LIVE_SLICE_TOLERANCE,
  measuredRegions,
  measuredTrace,
  phaseColor,
  reflectionName,
  plannedTrace,
  qLimit,
  resolveReflectionPose,
  type Projection,
  type MapZoom,
  type ReflectionMoveMode,
  vectorColors,
  type QRows,
} from "./reciprocal.ts";
import { ReciprocalProjection } from "./reciprocal-map";
import "./reciprocal.css";

export type View = "goniometer" | "instrument" | "sample" | "optics" | "reciprocal";
const views: Record<View, string> = {
  goniometer: "ゴニオ",
  instrument: "装置全体",
  sample: "試料台",
  optics: "光学系",
  reciprocal: "逆格子",
};
const toThree = ([x, y, z]: Vec) => new THREE.Vector3(x, z, -y);
const opticsCameras = {
  incident: [
    [-0.053, 0.152, 0.245],
    [-0.175, 0, 0.012],
  ],
  receiving: [
    [0.045, 0.135, 0.247],
    [0.245, -0.005, 0.01],
  ],
  units: [
    [0.176, 0.036, 0.157],
    [0.194, 0, 0.032],
  ],
  cables: [
    [0.282, 0.009, 0.429],
    [0.265, -0.088, 0.045],
  ],
} satisfies Record<string, [number[], number[]]>;
export function Instrument(props: {
  pose: Pose;
  mount?: SampleMount;
  train: OpticalTrain;
  sample: Sample;
  path: ScanPoint[];
  pathPlan?: Plan;
  plan: Plan;
  spectrum: Spectrum;
  pathSpectrum?: Spectrum;
  onMove: (target: Pose) => void;
  movingDisabled?: boolean;
  view: View;
  onView: (v: View) => void;
  expandedPanel?: "instrument" | "map" | "profile" | null;
  onToggleExpand?: (target: "instrument" | "map" | "profile") => void;
  onPlanError?: (msg: string) => void;
}) {
  let host!: HTMLDivElement;
  const mount = () => props.mount ?? alignedMount;
  const [message, setMessage] = createSignal("3Dモデルを読み込み中…");
  const [labels, setLabels] = createSignal(true);
  const [stageFocus, setStageFocus] = createSignal<"head" | "lift">("head");
  const [opticFocus, setOpticFocus] = createSignal<keyof typeof opticsCameras>("incident");
  const opticsSide = () => (opticFocus() === "incident" ? "incident" : "receiving");
  const [beam, setBeam] = createSignal(true);
  const [ewald, setEwald] = createSignal(false);
  const [liveMap, setLiveMap] = createSignal(false);
  const mapFrame = (): ReciprocalFrame => (liveMap() ? "lab" : "sample");
  const [moveMode, setMoveMode] = createSignal<ReflectionMoveMode>("coplanar");
  const effectiveMoveMode = (): ReflectionMoveMode =>
    props.plan.optics.inPlane ? "bisect" : moveMode();
  const currentPhi = createMemo(() => props.pose.phi);
  const currentZ = createMemo(() => props.pose.z);
  const currentRx = createMemo(() => props.pose.rx);
  const currentRy = createMemo(() => props.pose.ry);
  const [stageHover, setStageHover] = createSignal<
    { px: number; py: number; w: number; h: number; r: Reflection; q: Vec } | undefined
  >();
  const hasStageHover = createMemo(() => props.view === "reciprocal" && Boolean(stageHover()));
  const defaultProjection = (): Projection =>
    props.train === "inPlane" ? "xy" : is2DRsm(props.plan) ? "yz" : "xz";
  const [projection, setProjection] = createSignal<Projection>(untrack(defaultProjection));
  createEffect(defaultProjection, (next) => {
    setProjection(next);
  });
  const [zoom, setZoom] = createSignal<MapZoom>("full");
  // Native clicks cover mouse and keyboard. A touch release also activates the
  // same destination when the browser suppresses the click following a plot drag.
  function touchZoom(event: PointerEvent, destination: "full" | "plan") {
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    const box = (event.currentTarget as HTMLButtonElement).getBoundingClientRect();
    if (
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom
    )
      setZoom(destination);
  }

  const [showTriangle, setShowTriangle] = createSignal(true);
  createEffect(
    () => projection(),
    () => {
      setZoom("full");
    },
  );
  const [line, setLine] = createSignal<"ka1" | "ka2">("ka1");
  const wavelength = createMemo(() =>
    props.spectrum === "doublet" && line() === "ka2" ? K_ALPHA2 : K_ALPHA1,
  );
  const [axisVisible, setAxisVisible] = createSignal(true),
    [planVisible, setPlanVisible] = createSignal(true),
    [dataVisible, setDataVisible] = createSignal(true);
  const [expanded, setExpanded] = createSignal(true);
  const [hiddenKeys, setHiddenKeys] = createSignal<ReadonlySet<string>>(new Set());
  createEffect(
    () => props.sample,
    () => {
      setHiddenKeys(new Set<string>());
    },
  );
  const phases = createMemo<Phase[]>(() => samplePhases(props.sample));
  const toggleKey = (key: string) => {
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const togglePhaseDomains = (p: Phase) => {
    const doms = phaseDomainInfos(props.sample, p);
    if (!doms.length) {
      toggleKey(p);
      return;
    }
    const keys = doms.map((d) => `${p}::${d.index}`);
    setHiddenKeys((prev) => {
      const next = new Set(prev);
      const allShown = keys.every((k) => !next.has(k));
      for (const k of keys) {
        if (allShown) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  };
  const isReflectionVisible = (r: Reflection, hidden: ReadonlySet<string>) => {
    if (r.domain !== undefined && phaseDomainCount(props.sample, r.phase) > 1) {
      return !hidden.has(`${r.phase}::${r.domain}`);
    }
    return !hidden.has(r.phase);
  };
  const points = createMemo(() => {
    const hidden = hiddenKeys();
    return accessibleReflections(props.sample, wavelength())
      .filter((r) => isReflectionVisible(r, hidden))
      .sort((a, b) => Math.hypot(...a.q) - Math.hypot(...b.q));
  });
  const [clicked, setClicked] = createSignal<Reflection>();
  const selection = createMemo(() => {
    const list = points(),
      last = clicked();
    if (last && list.includes(last)) return last;
    const q = geometry(props.plan.base, wavelength(), mount()).q;
    let closest = list[0],
      min = Infinity;
    for (const r of list) {
      const distance = Math.hypot(r.q[0] - q[0], r.q[1] - q[1], r.q[2] - q[2]);
      if (distance < min) {
        min = distance;
        closest = r;
      }
    }
    return closest;
  });
  const braggLabel = () =>
    props.spectrum === "doublet" ? `2θB(${wavelength() === K_ALPHA2 ? "Kα₂" : "Kα₁"})` : "2θB";
  const resolvedTarget = createMemo(() => {
    const r = selection();
    if (!r) return undefined;
    try {
      return resolveReflectionPose(r, wavelength(), effectiveMoveMode(), {
        base: { ...flat, phi: currentPhi(), z: currentZ(), rx: currentRx(), ry: currentRy() },
        mount: mount(),
      });
    } catch {
      return undefined;
    }
  });
  const target = () => resolvedTarget()?.pose;
  const selectionHint = createMemo(() => {
    const r = selection();
    if (!r || props.plan.optics.inPlane) return undefined;
    const resolved = resolvedTarget();
    if (!resolved) return "現在の試料姿勢ではこの反射に到達できません。";
    if (effectiveMoveMode() === "coplanar" && resolved.fallbackReason) {
      const dest = resolved.method === "chiPhi" ? "χ・φ 配置" : "等入出射角";
      return resolved.fallbackReason === "blind"
        ? `面外共面のブラインド領域内のため、${dest}で移動します。`
        : `ω・2θ の可動範囲外のため、${dest}で移動します。`;
    }
    if (projection() !== "xy" && coplanarBlind(Math.hypot(r.q[0], r.q[1]), r.q[2], wavelength()))
      return "選択した反射は面外共面のブラインド領域内です。";
    return undefined;
  });
  const axisPath = createMemo(() =>
    axisVisible() ? axisTrace(props.plan, wavelength(), mount()) : [],
  );
  const scanPath = createMemo(() =>
    planVisible()
      ? plannedTrace(props.plan, wavelength(), mount())
      : { rows: [], region: [], regions: [], error: "" },
  );
  let lastPlanError = "";
  createEffect(
    () => (expanded() ? scanPath().error : ""),
    (err) => {
      if (err) {
        if (err !== lastPlanError) {
          lastPlanError = err;
          untrack(() => props.onPlanError?.(`予定範囲を表示できません。${err}`));
        }
      } else if (lastPlanError) {
        lastPlanError = "";
        untrack(() => props.onPlanError?.(""));
      }
    },
  );
  const dataPath = createMemo(() =>
    dataVisible() && (wavelength() === K_ALPHA1 || props.pathSpectrum === "doublet")
      ? measuredTrace(props.path, wavelength())
      : [],
  );
  const dataRegions = createMemo(() => {
    if (!dataVisible()) return [];
    const rows = dataPath();
    if (rows.length < 2) return [];
    let rowsPerBand: number | undefined;
    const p = props.pathPlan;
    if (p && (is1DOmegaRsm(p) || is2DRsm(p))) {
      try {
        rowsPerBand = planSummary(p).points;
      } catch {
        rowsPerBand = p.points;
      }
    }
    return measuredRegions(rows, rowsPerBand);
  });
  const activeDetectorArc = createMemo(() =>
    detectorArc(props.pose, props.plan, wavelength(), mount()),
  );
  const triangle = createMemo(() =>
    scatteringTriangle(props.pose, wavelength(), mapFrame(), mount()),
  );
  const showCoplanarBlind = createMemo(
    () =>
      !props.plan.optics.inPlane &&
      projection() !== "xy" &&
      projection() !== "yz" &&
      (!liveMap() || isSampleHorizontal(props.pose, mount())),
  );
  const axisLabel = () => {
    if (props.plan.mode === "single") return axes[props.plan.axis].symbol;
    if (props.plan.mode === "inplaneRsm") {
      const kind = rsmScanKind(props.plan);
      const label =
        kind === "phiStepTwoThetaChi"
          ? "φステップ 2θχ"
          : kind === "twoThetaChiStepPhi"
            ? "2θχステップ φ"
            : kind === "twoThetaChiPhiStepPhi"
              ? "2θχ/φステップ φ"
              : "φステップ 2θχ/φ";
      return `In-plane RSM (${label})`;
    }
    if (props.plan.mode === "rsm") {
      if (is2DRsm(props.plan)) return "RSM (2D · χステップ 2θ/ω)";
      if (props.plan.acquisition === "1d-single") return "RSM (1Dシングル露光)";
      const kind = rsmScanKind(props.plan);
      if (props.plan.acquisition === "1d" && kind === "twoThetaStepOmega")
        return "RSM (高速ωスキャン · 1D)";
      const label =
        kind === "omegaStepTwoThetaOmega"
          ? "ωステップ 2θ/ω"
          : kind === "twoThetaOmegaStepOmega"
            ? "2θ/ωステップ ω"
            : kind === "twoThetaStepOmega"
              ? "2θステップ ω"
              : "ωステップ 2θ";
      return `RSM (${label}${is1DRsm(props.plan) ? " · 1D" : ""})`;
    }
    return modes[props.plan.mode].label;
  };
  let refresh = () => {},
    home = () => {},
    zoomCamera: (factor: number) => void = () => {},
    dispose = () => {};
  onCleanup(() => dispose());
  onSettled(() => {
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
      });
    } catch {
      setMessage("3D表示には WebGL 2 が必要です。軸操作と測定は利用できます。");
      return;
    }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.toneMapping = THREE.NeutralToneMapping;
    renderer.domElement.setAttribute("role", "img");
    host.prepend(renderer.domElement);
    const scene = new THREE.Scene(),
      camera = new THREE.PerspectiveCamera(31, 1, 0.001, 100);
    const room = new RoomEnvironment();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const reflectionsMap = pmrem.fromScene(room, 0.04);
    scene.environment = reflectionsMap.texture;
    scene.environmentIntensity = 0.55;
    room.dispose();
    pmrem.dispose();
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enablePan = true;
    controls.minDistance = 0.055;
    controls.maxDistance = 18;
    zoomCamera = (factor) => {
      camera.position
        .sub(controls.target)
        .multiplyScalar(factor)
        .clampLength(controls.minDistance, controls.maxDistance)
        .add(controls.target);
      controls.update();
    };
    const callouts: {
      element: HTMLSpanElement;
      anchor: THREE.Object3D;
      local: THREE.Vector3;
      view: View;
      detail?: "head" | "lift";
    }[] = [];
    let renderFrame = 0;
    const draw = () => {
      renderFrame = 0;
      // The compact workspace keeps this scene mounted while another panel is visible.
      if (!host.clientWidth || !host.clientHeight) return;
      renderer.render(scene, camera);
      untrack(() => {
        for (const c of callouts) {
          const v = c.anchor.localToWorld(c.local.clone()).project(camera);
          c.element.hidden =
            (!labels() && c.view !== "reciprocal") ||
            props.view !== c.view ||
            (c.detail !== undefined && stageFocus() !== c.detail) ||
            Math.abs(v.x) > 0.95 ||
            Math.abs(v.y) > 0.82 ||
            Math.abs(v.z) > 1;
          if (!c.element.hidden) {
            c.element.style.left = (v.x + 1) * 50 + "%";
            c.element.style.top = (1 - v.y) * 50 + "%";
          }
        }
      });
    };
    // OrbitControls, pose changes and layout can all request the same frame.
    const render = () => {
      if (!renderFrame) renderFrame = requestAnimationFrame(draw);
    };
    controls.addEventListener("change", render);
    scene.add(new THREE.HemisphereLight(0xfffcf1, 0xbccfdb, 2.4));
    const light = new THREE.DirectionalLight(0xfff4d4, 2.1);
    light.position.set(-2, 4, 3);
    scene.add(light);
    const fill = new THREE.DirectionalLight(0xd4edff, 1);
    fill.position.set(3, 1, -2);
    scene.add(fill);
    const grid = new THREE.GridHelper(3, 60, 0x90a5a4, 0xb8c8c5);
    grid.position.y = -0.35;
    scene.add(grid);
    let instrument: THREE.Group | undefined;
    const qscene = new THREE.Group(),
      vectors = new THREE.Group();
    scene.add(qscene, vectors);
    const source = new THREE.ArrowHelper(
      new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(),
      0.28,
      0xe49424,
      0.015,
      0.009,
    );
    const receiver = new THREE.ArrowHelper(
      new THREE.Vector3(1, 0, 0),
      new THREE.Vector3(),
      0.3,
      0x007a76,
      0.015,
      0.009,
    );
    vectors.add(source, receiver);
    const radius = (2 * Math.PI) / K_ALPHA1;
    const sphereGeometry = new THREE.SphereGeometry(radius, 24, 14);
    const sphere = new THREE.LineSegments(
      new THREE.WireframeGeometry(sphereGeometry),
      new THREE.LineBasicMaterial({ color: 0x3c8382, transparent: true, opacity: 0.22 }),
    );
    sphereGeometry.dispose();
    qscene.add(sphere);
    const axesHelper = new THREE.AxesHelper(qLimit(K_ALPHA1));
    qscene.add(axesHelper);
    const triangleArrows = [vectorColors.incident, vectorColors.outgoing, vectorColors.q].map(
      (color) => {
        const arrow = new THREE.ArrowHelper(
          new THREE.Vector3(1, 0, 0),
          new THREE.Vector3(),
          1,
          new THREE.Color(color),
          0.24,
          0.12,
        );
        qscene.add(arrow);
        return arrow;
      },
    );
    const pointMaterial = new THREE.PointsMaterial({
      size: 3.1,
      sizeAttenuation: false,
      toneMapped: false,
      vertexColors: true,
    });
    const sampleGroup = new THREE.Group();
    sampleGroup.matrixAutoUpdate = false;
    qscene.add(sampleGroup);
    const guideRadius = qLimit(K_ALPHA1) * 0.65;
    const guidePoints: THREE.Vector3[] = [];
    for (let i = 0; i < 64; i++) {
      const a = (i / 64) * Math.PI * 2,
        b = ((i + 1) / 64) * Math.PI * 2;
      guidePoints.push(
        toThree([Math.cos(a) * guideRadius, Math.sin(a) * guideRadius, 0]),
        toThree([Math.cos(b) * guideRadius, Math.sin(b) * guideRadius, 0]),
      );
    }
    guidePoints.push(
      toThree([-guideRadius, 0, 0]),
      toThree([guideRadius, 0, 0]),
      toThree([0, -guideRadius, 0]),
      toThree([0, guideRadius, 0]),
      toThree([0, 0, 0]),
      toThree([0, 0, guideRadius]),
    );
    const sampleGuide = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(guidePoints),
      new THREE.LineBasicMaterial({ color: 0x435ea5, transparent: true, opacity: 0.35 }),
    );
    sampleGroup.add(sampleGuide);
    const lattice = new THREE.Points(new THREE.BufferGeometry(), pointMaterial);
    sampleGroup.add(lattice);
    let pointerStart: [number, number] | undefined;
    let hoverFrame = 0,
      hoverClient: [number, number] | undefined;
    const scratchVec = new THREE.Vector3();
    const pick3D = (clientX: number, clientY: number) => {
      const bounds = renderer.domElement.getBoundingClientRect();
      let nearest: { r: Reflection; q: Vec } | undefined,
        min = 11;
      const rot = liveMap() ? sampleRotationMatrix(props.pose, mount()) : undefined;
      const list = points();
      if (rot) {
        const m0 = rot[0],
          m1 = rot[1],
          m2 = rot[2];
        const m00 = m0[0],
          m01 = m0[1],
          m02 = m0[2],
          m10 = m1[0],
          m11 = m1[1],
          m12 = m1[2],
          m20 = m2[0],
          m21 = m2[1],
          m22 = m2[2];
        for (let i = 0; i < list.length; i++) {
          const point = list[i];
          const [rx, ry, rz] = point.q;
          const lx = m00 * rx + m10 * ry + m20 * rz;
          const ly = m01 * rx + m11 * ry + m21 * rz;
          const lz = m02 * rx + m12 * ry + m22 * rz;
          scratchVec.set(lx, lz, -ly).project(camera);
          if (Math.abs(scratchVec.z) > 1) continue;
          const x = bounds.left + ((1 + scratchVec.x) * bounds.width) / 2;
          const y = bounds.top + ((1 - scratchVec.y) * bounds.height) / 2;
          const distance = Math.hypot(clientX - x, clientY - y);
          if (distance < min) {
            nearest = { r: point, q: [lx, ly, lz] };
            min = distance;
          }
        }
      } else {
        for (let i = 0; i < list.length; i++) {
          const point = list[i];
          const q = point.q;
          scratchVec.set(q[0], q[2], -q[1]).project(camera);
          if (Math.abs(scratchVec.z) > 1) continue;
          const x = bounds.left + ((1 + scratchVec.x) * bounds.width) / 2;
          const y = bounds.top + ((1 - scratchVec.y) * bounds.height) / 2;
          const distance = Math.hypot(clientX - x, clientY - y);
          if (distance < min) {
            nearest = { r: point, q };
            min = distance;
          }
        }
      }
      return { nearest, bounds };
    };
    renderer.domElement.addEventListener("pointerdown", (event) => {
      pointerStart = [event.clientX, event.clientY];
      cancelAnimationFrame(hoverFrame);
      hoverFrame = 0;
      setStageHover(undefined);
    });
    renderer.domElement.addEventListener("pointermove", (event) => {
      if (props.view !== "reciprocal" || pointerStart || event.pointerType === "touch") {
        if (stageHover()) setStageHover(undefined);
        return;
      }
      hoverClient = [event.clientX, event.clientY];
      if (hoverFrame) return;
      hoverFrame = requestAnimationFrame(() => {
        hoverFrame = 0;
        if (!hoverClient || props.view !== "reciprocal" || pointerStart) return;
        const { nearest, bounds } = pick3D(hoverClient[0], hoverClient[1]);
        if (nearest) {
          setStageHover({
            px: hoverClient[0] - bounds.left,
            py: hoverClient[1] - bounds.top,
            w: bounds.width,
            h: bounds.height,
            r: nearest.r,
            q: nearest.q,
          });
        } else if (stageHover()) {
          setStageHover(undefined);
        }
      });
    });
    renderer.domElement.addEventListener("pointerleave", () => {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = 0;
      hoverClient = undefined;
      setStageHover(undefined);
    });
    renderer.domElement.addEventListener("pointerup", (event) => {
      const start = pointerStart;
      pointerStart = undefined;
      if (
        props.view !== "reciprocal" ||
        !start ||
        Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 4
      )
        return;
      const { nearest } = pick3D(event.clientX, event.clientY);
      if (nearest) setClicked(nearest.r);
    });
    const lines = [0x595959, 0xb8480d, 0x1c3177].map(
      (color) =>
        new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color })),
    );
    const plannedRegionLoop = new THREE.LineSegments(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0x1c3177 }),
    );
    const detectorArcLine = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0x007384 }),
    );
    sampleGroup.add(...lines, plannedRegionLoop, detectorArcLine);
    const marker = new THREE.Mesh(
      new THREE.SphereGeometry(0.095, 12, 8),
      new THREE.MeshBasicMaterial({ color: 0x182e38 }),
    );
    sampleGroup.add(marker);
    const previousLines: (QRows | undefined)[] = [];
    let previousRegions: Vec[][] | undefined;
    let previousArc: Vec[] | undefined;
    let rig: ReturnType<typeof bindRig> | undefined;
    const motorFinishes: {
      mesh: THREE.Mesh;
      original: THREE.Material | THREE.Material[];
      tint: THREE.Material;
    }[] = [];
    let previousFocus: string | undefined;
    let trackedArm: THREE.Object3D | undefined;
    const previousArmMatrix = new THREE.Matrix4();
    let previousView: View | undefined,
      previousPoints: Reflection[] | undefined,
      latticeCapacity = 0,
      latticePositions = new Float32Array(0),
      latticeColors = new Float32Array(0),
      phaseRgbCache: Map<string, [number, number, number]> = new Map(),
      phaseRgbSample: Sample | undefined,
      alive = true;
    const rgbForPhase = (sample: Sample, id: string, domain?: number): [number, number, number] => {
      if (sample !== phaseRgbSample) {
        phaseRgbSample = sample;
        phaseRgbCache = new Map();
      }
      const key = domain === undefined ? id : `${id}::${domain}`;
      let rgb = phaseRgbCache.get(key);
      if (!rgb) {
        const c = new THREE.Color(domainColor(sample, id, domain));
        rgb = [c.r, c.g, c.b];
        phaseRgbCache.set(key, rgb);
      }
      return rgb;
    };
    const ensureLatticeBuffers = (count: number) => {
      if (count <= latticeCapacity) return;
      latticeCapacity = Math.max(count, 64);
      latticePositions = new Float32Array(latticeCapacity * 3);
      latticeColors = new Float32Array(latticeCapacity * 3);
      lattice.geometry.dispose();
      lattice.geometry = new THREE.BufferGeometry();
      lattice.geometry.setAttribute("position", new THREE.BufferAttribute(latticePositions, 3));
      lattice.geometry.setAttribute("color", new THREE.BufferAttribute(latticeColors, 3));
    };
    const cameraFit = (view: View, aspect: number) =>
      Math.max(1, (view === "optics" ? 1.85 : 1.45) / aspect);
    home = () => {
      const v = props.view;
      const configurations: Record<View, [number[], number[]]> = {
        goniometer: [
          [0.34, 0.23, 1.35],
          [0, -0.014, 0],
        ],
        instrument: [
          [1.15, 0.39, 3.9],
          [0, -0.28, 0],
        ],
        sample:
          stageFocus() === "head"
            ? [
                [0.185, 0.168, -0.187],
                [0.012, -0.038, -0.014],
              ]
            : [
                [0.01, 0.08, 0.38],
                [0, -0.065, 0],
              ],
        optics: opticsCameras[opticFocus()],
        reciprocal: [
          [16, 15, 24],
          [0, 2, 0],
        ],
      };
      const [eye, target] = configurations[v].map((x) => new THREE.Vector3().fromArray(x));
      trackedArm =
        v === "optics" ? (opticFocus() === "incident" ? rig?.source : rig?.inplane) : undefined;
      const frame = v === "sample" && stageFocus() === "head" ? rig?.phi : trackedArm;
      if (frame) {
        frame.localToWorld(eye);
        frame.localToWorld(target);
        previousArmMatrix.copy(frame.matrixWorld);
      }
      const fit = cameraFit(v, camera.aspect);
      controls.maxDistance = v === "reciprocal" ? 100 : 18;
      controls.target.copy(target);
      camera.position.copy(eye).sub(controls.target).multiplyScalar(fit).add(controls.target);
      controls.update();
      render();
    };
    refresh = () => {
      const p = props.pose,
        m = mount(),
        v = props.view,
        g = geometry(p, K_ALPHA1, m);
      renderer.domElement.setAttribute(
        "aria-label",
        v === "optics" && opticsSide() === "receiving"
          ? opticFocus() === "cables"
            ? props.train === "twoDim"
              ? "受光側の配線（2D-XRD）。検出器リードのみ接続し、受光素子は取り外し"
              : "受光側の配線。⑦・⑧・⑨は接続、⑩は空き。離れた端子に検出器を接続"
            : props.train === "twoDim"
              ? "受光光学系（2D-XRD）。受光スリットおよび交換ユニットを取り外した開放構成"
              : "受光光学系。試料側から " +
                opticalTrains[props.train].receiving.join("、") +
                " の順に装着"
          : v === "optics"
            ? "入射光学系。" + opticalTrains[props.train].incident
            : v === "reciprocal"
              ? liveMap()
                ? "実験室座標系の三次元逆格子マップ（試料回転連動）。ドラッグで回転、ホイールまたはピンチで拡大"
                : "試料座標系の三次元逆格子マップ。ドラッグで回転、ホイールまたはピンチで拡大"
              : "SmartLab 3Dモデル。ドラッグで回転、ホイールで拡大",
      );
      if (instrument) instrument.visible = v !== "reciprocal";
      if (rig) {
        rig.enclosure.visible = v === "instrument";
        const isolated = v === "sample" && stageFocus() === "head";
        rig.zBase.visible = !isolated;
        rig.fixedBase.visible = rig.source.visible = rig.receiver.visible = !isolated;
        for (const part of motorFinishes)
          part.mesh.material = isolated && labels() ? part.tint : part.original;
        rig.apply(p, m);
        rig.setOptics(props.train);
        rig.setDetectorDistance(is2DRsm(props.plan) ? detectorDistanceMm(props.plan) : 300);
      }
      const focus = v === "sample" ? stageFocus() : v === "optics" ? opticFocus() : undefined;
      if (previousView !== v || previousFocus !== focus) {
        previousFocus = focus;
        previousView = v;
        home();
      } else if (trackedArm) {
        trackedArm.updateWorldMatrix(true, false);
        if (!trackedArm.matrixWorld.equals(previousArmMatrix)) {
          const delta = previousArmMatrix.invert().premultiply(trackedArm.matrixWorld);
          controls.target.applyMatrix4(delta);
          camera.position.applyMatrix4(delta);
          previousArmMatrix.copy(trackedArm.matrixWorld);
          controls.update();
        }
      }
      qscene.visible = v === "reciprocal";
      vectors.visible = beam() && (v === "goniometer" || v === "instrument" || v === "optics");
      grid.visible = v === "goniometer";
      const detectorRadius = (is2DRsm(props.plan) ? detectorDistanceMm(props.plan) : 300) / 1000;
      source.position.copy(toThree(g.ki).multiplyScalar(-0.3));
      source.setDirection(toThree(g.ki));
      source.setLength(0.3, 0.012, 0.008);
      receiver.setDirection(toThree(g.kf));
      receiver.setLength(detectorRadius, 0.012, 0.008);
      if (v === "reciprocal") {
        sphere.visible = ewald();
        const k = (2 * Math.PI) / wavelength();
        sphere.scale.setScalar(k / radius);
        sphere.position.copy(toThree(triangle().centre));
        sampleGuide.visible = liveMap();
        const rot = liveMap() ? sampleRotationMatrix(p, m) : undefined;
        if (rot) {
          sampleGroup.matrix.makeBasis(toThree(rot[0]), toThree(rot[2]), toThree(scale(rot[1], -1)));
        } else {
          sampleGroup.matrix.identity();
        }
        sampleGroup.matrixWorldNeedsUpdate = true;
        const list = points();
        if (list !== previousPoints) {
          previousPoints = list;
          ensureLatticeBuffers(list.length);
          for (let i = 0; i < list.length; i++) {
            const r = list[i];
            const o = i * 3;
            latticePositions[o] = r.q[0];
            latticePositions[o + 1] = r.q[2];
            latticePositions[o + 2] = -r.q[1];
            const rgb = rgbForPhase(props.sample, r.phase, r.domain);
            latticeColors[o] = rgb[0];
            latticeColors[o + 1] = rgb[1];
            latticeColors[o + 2] = rgb[2];
          }
          lattice.geometry.setDrawRange(0, list.length);
          (lattice.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
          (lattice.geometry.getAttribute("color") as THREE.BufferAttribute).needsUpdate = true;
        }
        [axisPath(), dataPath(), scanPath().rows].forEach((rows, i) => {
          if (rows === previousLines[i]) return;
          previousLines[i] = rows;
          const vertices: THREE.Vector3[] = [];
          for (const row of rows)
            for (let j = 1; j < row.length; j++)
              vertices.push(toThree(row[j - 1]), toThree(row[j]));
          lines[i].geometry.dispose();
          lines[i].geometry = new THREE.BufferGeometry().setFromPoints(vertices);
        });
        const regions = scanPath().regions;
        if (regions !== previousRegions) {
          previousRegions = regions;
          const segs: THREE.Vector3[] = [];
          for (const poly of regions) {
            if (poly.length < 3) continue;
            for (let j = 0; j < poly.length; j++)
              segs.push(toThree(poly[j]), toThree(poly[(j + 1) % poly.length]));
          }
          plannedRegionLoop.visible = segs.length > 0;
          plannedRegionLoop.geometry.dispose();
          plannedRegionLoop.geometry = new THREE.BufferGeometry().setFromPoints(segs);
        }
        const arc = activeDetectorArc();
        if (arc !== previousArc) {
          previousArc = arc;
          detectorArcLine.visible = arc.length >= 2;
          detectorArcLine.geometry.dispose();
          detectorArcLine.geometry = new THREE.BufferGeometry().setFromPoints(
            arc.length >= 2 ? arc.map(toThree) : [],
          );
        }
        const sel = selection();
        marker.visible = !!sel;
        if (sel) marker.position.copy(toThree(sel.q));
        const t = triangle();
        for (const [i, v] of [t.incident, t.outgoing, t.q].entries()) {
          const arrow = triangleArrows[i],
            direction = toThree(v),
            len = direction.length();
          arrow.visible = showTriangle() && len > 1e-7;
          if (!arrow.visible) continue;
          if (i === 0) arrow.position.copy(toThree(t.centre));
          else arrow.position.set(0, 0, 0);
          arrow.setDirection(direction.normalize());
          arrow.setLength(len, Math.min(0.3, len * 0.25), Math.min(0.17, len * 0.13));
        }
      }
      render();
    };
    const resize = () => {
      const { width, height } = host.getBoundingClientRect();
      if (width > 0 && height > 0) {
        renderer.setSize(width, height, false);
        const aspect = width / height;
        if (previousView && aspect !== camera.aspect) {
          const ratio = cameraFit(previousView, aspect) / cameraFit(previousView, camera.aspect);
          camera.position.sub(controls.target).multiplyScalar(ratio).add(controls.target);
          controls.update();
        }
        camera.aspect = aspect;
        camera.updateProjectionMatrix();
        render();
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();
    untrack(refresh);
    async function loadModel() {
      const response = await fetch(modelUrl);
      if (!response.ok) throw Error("装置モデルを読み込めません。");
      // Vite serves .gz with Content-Encoding in dev; embedded data URLs retain the gzip bytes.
      const payload = await response.blob();
      const magic = new Uint8Array(await payload.slice(0, 2).arrayBuffer());
      const bytes =
        magic[0] === 0x1f && magic[1] === 0x8b
          ? await new Response(
              payload.stream().pipeThrough(new DecompressionStream("gzip")),
            ).arrayBuffer()
          : await payload.arrayBuffer();
      const gltf = await new GLTFLoader().parseAsync(bytes, "");
      if (!alive) return;
      rig = bindRig(gltf.scene);
      function label(
        view: View,
        anchor: THREE.Object3D,
        xyz: Vec,
        text: string,
        style = "",
        detail?: "head" | "lift",
      ) {
        const element = document.createElement("span");
        element.className = "rig-label " + style;
        element.textContent = text;
        host.appendChild(element);
        callouts.push({ view, element, anchor, local: toThree(xyz), detail });
      }
      label("reciprocal", qscene, [7.7, 0, 0], "Qx");
      label("reciprocal", qscene, [0, 7.7, 0], "Qy");
      label("reciprocal", qscene, [0, 0, 7.7], "Qz");
      label("sample", rig.zMotor, [0, 0, 0], "Z モーター", "motor-label z", "lift");
      label("goniometer", rig.source, [-0.32, -0.07, 0.02], "θs · 線源");
      label("goniometer", rig.inplane, [0.34, -0.06, 0.02], "θd · 受光");
      label("goniometer", rig.inplane, [0.04, -0.05, -0.2], "2θχ · 面内");
      for (const [name, anchor, color] of [
        ["Rx", rig.rxMotor, 0xb5682b],
        ["Ry", rig.ryMotor, 0x087d87],
      ] as const) {
        const tint = new THREE.MeshStandardMaterial({ color, roughness: 0.58, metalness: 0.16 });
        anchor.traverse((part) => {
          if (part instanceof THREE.Mesh)
            motorFinishes.push({ mesh: part, original: part.material, tint });
        });
        label(
          "sample",
          anchor,
          [0, 0, 0],
          name + " モーター",
          "motor-label " + name.toLowerCase(),
          "head",
        );
      }
      instrument = gltf.scene;
      scene.add(instrument);
      previousView = undefined;
      untrack(refresh);
      setMessage("");
    }
    void loadModel().catch((e) => {
      if (alive) setMessage("3Dモデルの読み込みエラー · " + e.message);
    });
    dispose = () => {
      alive = false;
      cancelAnimationFrame(renderFrame);
      cancelAnimationFrame(hoverFrame);
      observer.disconnect();
      controls.dispose();
      for (const part of motorFinishes) {
        part.mesh.material = part.original;
        part.tint.dispose();
      }

      rig?.dispose();
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
        if (m.material) for (const mat of [m.material].flat()) mat.dispose();
      });
      reflectionsMap.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  });
  createEffect(
    () => {
      const v = props.view;
      if (v === "reciprocal") {
        return [
          v,
          props.pose,
          props.mount,
          props.sample,
          points(),
          wavelength(),
          axisPath(),
          scanPath(),
          dataPath(),
          activeDetectorArc(),
          selection(),
          ewald(),
          liveMap(),
          showTriangle(),
          labels(),
        ];
      }
      return [
        v,
        props.pose,
        props.mount,
        props.train,
        is2DRsm(props.plan) ? detectorDistanceMm(props.plan) : 300,
        beam(),
        labels(),
        stageFocus(),
        opticFocus(),
      ];
    },
    () => untrack(refresh),
  );
  return (
    <>
      <section class="card instrument">
        <div class="panel-title flex items-center justify-between gap-2">
          <h2>装置ビュー</h2>
          <div class="instrument-head-actions">
            <div class="segmented">
              {(Object.keys(views) as View[]).map((v) => (
                <button
                  class={props.view === v ? "active" : ""}
                  aria-pressed={props.view === v ? "true" : "false"}
                  onClick={() => props.onView(v)}
                >
                  {views[v]}
                </button>
              ))}
            </div>
            {props.onToggleExpand && (
              <button
                type="button"
                class={"panel-expand" + (props.expandedPanel === "instrument" ? " active" : "")}
                aria-pressed={props.expandedPanel === "instrument" ? "true" : "false"}
                aria-label={
                  props.expandedPanel === "instrument"
                    ? "装置ビューの全体表示を戻す"
                    : "装置ビューを全体表示"
                }
                title={
                  props.expandedPanel === "instrument"
                    ? "元のレイアウトに戻す"
                    : "装置ビューを全体表示"
                }
                onClick={() => props.onToggleExpand?.("instrument")}
              >
                {props.expandedPanel === "instrument" ? "戻す" : "全体表示"}
              </button>
            )}
          </div>
        </div>
        <div
          class="stage"
          ref={(el) => {
            host = el;
          }}
        >
          <div class="stage-head">
            {props.view === "sample" ? (
              <div class="segmented stage-presets" role="group" aria-label="試料台の表示部位">
                <button
                  class={stageFocus() === "head" ? "active" : ""}
                  aria-pressed={stageFocus() === "head" ? "true" : "false"}
                  onClick={() => setStageFocus("head")}
                >
                  RxRy ヘッド
                </button>
                <button
                  class={stageFocus() === "lift" ? "active" : ""}
                  aria-pressed={stageFocus() === "lift" ? "true" : "false"}
                  onClick={() => setStageFocus("lift")}
                >
                  Z 昇降部
                </button>
              </div>
            ) : props.view === "optics" ? (
              <div class="segmented stage-presets" role="group" aria-label="光学系の表示部位">
                {(["incident", "receiving"] as const).map((side) => (
                  <button
                    class={opticsSide() === side ? "active" : ""}
                    aria-pressed={opticsSide() === side ? "true" : "false"}
                    onClick={() => setOpticFocus(side)}
                  >
                    {side === "incident" ? "入射光学系" : "受光光学系"}
                  </button>
                ))}
              </div>
            ) : (
              <>
                <span class="crosshair">⌖</span>{" "}
                {props.view === "reciprocal"
                  ? liveMap()
                    ? "実験室座標系（Live） · Å⁻¹"
                    : "試料座標系 · Å⁻¹"
                  : "SmartLab / 薄膜仕様"}
              </>
            )}
          </div>
          <div class="view-tools">
            {props.view === "optics" &&
              opticFocus() !== "incident" &&
              (["units", "cables"] as const).map((detail) => (
                <button
                  class="label-toggle"
                  aria-pressed={opticFocus() === detail ? "true" : "false"}
                  onClick={() => setOpticFocus(opticFocus() === detail ? "receiving" : detail)}
                >
                  {detail === "units" ? "刻印を拡大" : "配線を拡大"}
                </button>
              ))}
            {(props.view === "goniometer" || props.view === "sample") && (
              <button
                class="label-toggle"
                aria-pressed={labels() ? "true" : "false"}
                onClick={() => setLabels(!labels())}
              >
                軸名
              </button>
            )}
            {props.view === "reciprocal" && (
              <>
                <button
                  aria-label="逆格子3Dを拡大"
                  title="逆格子3Dを拡大"
                  onClick={() => zoomCamera(0.75)}
                >
                  ＋
                </button>
                <button
                  aria-label="逆格子3Dを縮小"
                  title="逆格子3Dを縮小"
                  onClick={() => zoomCamera(1 / 0.75)}
                >
                  −
                </button>
              </>
            )}
            <button aria-label="視点リセット" title="視点リセット" onClick={() => home()}>
              ⌂
            </button>
          </div>
          {message() && (
            <div class="stage-msg" role="status">
              {message()}
            </div>
          )}
          {hasStageHover() && (
            <div
              class="hover-tip"
              role="tooltip"
              style={(() => {
                const h = stageHover();
                if (!h) return undefined;
                const flipX = h.px > h.w * 0.62,
                  flipY = h.py >= 74;
                const tx = flipX ? h.px - 12 : h.px + 12,
                  ty = flipY ? h.py - 12 : h.py + 12;
                return {
                  transform: `translate3d(${tx}px, ${ty}px, 0) translate(${flipX ? "-100%" : "0"}, ${flipY ? "-100%" : "0"})`,
                };
              })()}
            >
              <div class="hover-tip-title">
                <i
                  style={{
                    background: (() => {
                      const h = stageHover();
                      return h ? domainColor(props.sample, h.r.phase, h.r.domain) : "transparent";
                    })(),
                  }}
                />
                <strong>
                  {(() => {
                    const h = stageHover();
                    return h ? reflectionName(props.sample, h.r) : "";
                  })()}
                </strong>
              </div>
              <div>
                {(() => {
                  const h = stageHover();
                  if (!h) return "";
                  const d = (2 * Math.PI) / Math.hypot(...h.r.q);
                  const share =
                    h.r.domainFraction !== undefined
                      ? ` · 体積分率 ${(h.r.domainFraction * 100).toFixed(1)}%`
                      : "";
                  return `|F(hkl)|² = ${formatStructureFactor(h.r.fSquared)} e² · d = ${d.toFixed(4)} Å${share}`;
                })()}
              </div>
              <div
                style={{
                  display: (() => {
                    const h = stageHover();
                    return h && braggTwoTheta(Math.hypot(...h.r.q), wavelength()) !== undefined
                      ? "block"
                      : "none";
                  })(),
                }}
              >
                {(() => {
                  const h = stageHover();
                  if (!h) return "";
                  const twoThetaB = braggTwoTheta(Math.hypot(...h.r.q), wavelength());
                  return twoThetaB !== undefined ? `${braggLabel()} = ${twoThetaB.toFixed(3)}°` : "";
                })()}
              </div>
              <div>
                {(() => {
                  const h = stageHover();
                  return h
                    ? `Q = (${h.q.map((n) => (Math.abs(n) < 0.0005 ? 0 : n).toFixed(3)).join(", ")}) Å⁻¹`
                    : "";
                })()}
              </div>
            </div>
          )}
          <div class="stage-foot">
            {props.view === "reciprocal" ? (
              <div class="stage-foot-actions">
                <button aria-pressed={ewald() ? "true" : "false"} onClick={() => setEwald(!ewald())}>
                  {ewald() ? "☑" : "☐"} Ewald 球
                </button>
                <button
                  aria-pressed={liveMap() ? "true" : "false"}
                  onClick={() => setLiveMap(!liveMap())}
                >
                  {liveMap() ? "☑" : "☐"} Live
                </button>
              </div>
            ) : props.view === "sample" ? (
              <span>
                {stageFocus() === "lift"
                  ? "Z = " + props.pose.z.toFixed(3) + " mm"
                  : labels()
                    ? "モーター識別色"
                    : "試料台単体"}
              </span>
            ) : (
              <button onClick={() => setBeam(!beam())} aria-pressed={beam() ? "true" : "false"}>
                <i class="swatch incident" />
                入射線 <i class="swatch outgoing" />
                回折線
              </button>
            )}
            {props.view === "reciprocal" && showTriangle() && (
              <span class="scattering-key">
                <i style={{ color: vectorColors.incident }}>kᵢ 入射</i>
                <i style={{ color: vectorColors.outgoing }}>
                  k<sub>f</sub> 出射
                </i>
                <i style={{ color: vectorColors.q }}>Q</i>
              </span>
            )}
            <span>
              {props.view === "reciprocal"
                ? "ドラッグで回転 · ホイール／ピンチで拡大"
                : "ドラッグで回転"}
            </span>
          </div>
        </div>
      </section>
      <section class="card recip-map">
        <div class="panel-title flex items-center justify-between gap-2">
          <h2>逆格子マップ</h2>
          <div class="recip-title-actions">
            <div class="segmented" role="group" aria-label="逆格子マップの座標系">
              <button
                class={!liveMap() ? "active" : ""}
                aria-pressed={!liveMap() ? "true" : "false"}
                onClick={() => setLiveMap(false)}
              >
                試料基準
              </button>
              <button
                class={liveMap() ? "active" : ""}
                aria-pressed={liveMap() ? "true" : "false"}
                onClick={() => setLiveMap(true)}
              >
                Live
              </button>
            </div>
            <button
              class="recip-collapse"
              aria-expanded={expanded() ? "true" : "false"}
              onClick={() => setExpanded(!expanded())}
            >
              {expanded() ? "折りたたむ" : "表示する"}
            </button>
            {props.onToggleExpand && (
              <button
                type="button"
                class={"panel-expand" + (props.expandedPanel === "map" ? " active" : "")}
                aria-pressed={props.expandedPanel === "map" ? "true" : "false"}
                aria-label={
                  props.expandedPanel === "map"
                    ? "逆格子マップの全体表示を戻す"
                    : "逆格子マップを全体表示"
                }
                title={
                  props.expandedPanel === "map"
                    ? "元のレイアウトに戻す"
                    : "逆格子マップを全体表示"
                }
                onClick={() => {
                  if (props.expandedPanel !== "map" && !expanded()) setExpanded(true);
                  props.onToggleExpand?.("map");
                }}
              >
                {props.expandedPanel === "map" ? "戻す" : "全体表示"}
              </button>
            )}
          </div>
        </div>
        {expanded() && (
          <>
            <div class="recip-tools">
              <label>
                投影
                <select
                  aria-label="逆格子の投影"
                  value={projection()}
                  onChange={(e) => setProjection(e.currentTarget.value as Projection)}
                >
                  <option value="radial">Q∥–Qz</option>
                  <option value="xz">Qx–Qz</option>
                  <option value="yz">Qy–Qz</option>
                  <option value="xy">Qx–Qy</option>
                </select>
              </label>
              <label>
                波長
                <select
                  aria-label="逆格子の波長"
                  value={wavelength() === K_ALPHA1 ? "ka1" : "ka2"}
                  onChange={(e) => setLine(e.currentTarget.value as "ka1" | "ka2")}
                >
                  <option value="ka1">Cu Kα₁</option>
                  {props.spectrum === "doublet" && <option value="ka2">Cu Kα₂</option>}
                </select>
              </label>
              <div class="recip-phase-toggles" role="group" aria-label="逆格子の表示相">
                <span class="recip-phase-label">表示相</span>
                {phases().map((p) => {
                  const doms = phaseDomainInfos(props.sample, p);
                  const name = phaseName(props.sample, p);
                  if (!doms.length) {
                    const active = () => !hiddenKeys().has(p);
                    return (
                      <button
                        type="button"
                        class="recip-phase-toggle"
                        aria-pressed={active() ? "true" : "false"}
                        onClick={() => toggleKey(p)}
                      >
                        <i style={{ background: phaseColor(props.sample, p) }} />
                        {name}
                      </button>
                    );
                  }
                  const allShown = () => doms.every((d) => !hiddenKeys().has(`${p}::${d.index}`));
                  const anyShown = () => doms.some((d) => !hiddenKeys().has(`${p}::${d.index}`));
                  return (
                    <span class="recip-domain-group" role="group" aria-label={`${name} のドメイン表示`}>
                      <button
                        type="button"
                        class="recip-phase-group-btn"
                        aria-pressed={allShown() ? "true" : anyShown() ? "mixed" : "false"}
                        title={`${name} の全ドメインを一括切替`}
                        onClick={() => togglePhaseDomains(p)}
                      >
                        {name}
                      </button>
                      {doms.map((d) => {
                        const key = `${p}::${d.index}`;
                        const active = () => !hiddenKeys().has(key);
                        return (
                          <button
                            type="button"
                            class="recip-phase-toggle"
                            aria-pressed={active() ? "true" : "false"}
                            aria-label={`${name} ${d.label} ドメイン`}
                            title={`${name} ${d.label}（体積分率 ${(d.fraction * 100).toFixed(1)}%）`}
                            onClick={() => toggleKey(key)}
                          >
                            <i style={{ background: domainColor(props.sample, p, d.index) }} />
                            {d.label}
                          </button>
                        );
                      })}
                    </span>
                  );
                })}
                {hiddenKeys().size > 0 && (
                  <button
                    type="button"
                    class="recip-phase-reset"
                    onClick={() => setHiddenKeys(new Set<string>())}
                  >
                    全表示
                  </button>
                )}
              </div>
              <span class="recip-limit">
                {liveMap()
                  ? `光学面上（${
                      projection() === "xy" || (projection() === "radial" && props.plan.optics.inPlane)
                        ? "|Qz|"
                        : projection() === "yz"
                          ? "|Qx|"
                          : "|Qy|"
                    } ≤ ${LIVE_SLICE_TOLERANCE}） · |Q| ≤ ${qLimit(wavelength()).toFixed(3)} Å⁻¹`
                  : projection() === "xz"
                    ? `Qx–Qz 断面（|Qy| ≤ ${LIVE_SLICE_TOLERANCE}） · |Q| ≤ ${qLimit(wavelength()).toFixed(3)} Å⁻¹`
                    : projection() === "yz"
                      ? `Qy–Qz 断面（|Qx| ≤ ${LIVE_SLICE_TOLERANCE}） · |Q| ≤ ${qLimit(wavelength()).toFixed(3)} Å⁻¹`
                      : projection() === "xy"
                        ? `Qx–Qy 断面（|Qz| ≤ ${LIVE_SLICE_TOLERANCE}） · |Q| ≤ ${qLimit(wavelength()).toFixed(3)} Å⁻¹`
                        : `全方位投影 · |Q| ≤ ${qLimit(wavelength()).toFixed(3)} Å⁻¹`}
              </span>
            </div>
            <div class="recip-plot">
              <ReciprocalProjection
                sample={props.sample}
                frame={mapFrame()}
                pose={props.pose}
                mount={mount()}
                inPlaneOptics={props.plan.optics.inPlane}
                wavelength={wavelength()}
                braggLabel={braggLabel()}
                coplanar={showCoplanarBlind()}
                zoom={zoom()}
                onZoom={setZoom}
                plane={projection()}
                limit={qLimit(wavelength())}
                lattice={points()}
                selected={selection()}
                axis={axisPath()}
                planned={scanPath().rows}
                plannedRegion={scanPath().region}
                plannedRegions={scanPath().regions}
                acquired={dataPath()}
                acquiredRegions={dataRegions()}
                detectorArc={activeDetectorArc()}
                triangle={triangle()}
                showTriangle={showTriangle()}
                onPick={setClicked}
              />
              <div class="recip-legend">
                {phases().flatMap((p) => {
                  const doms = phaseDomainInfos(props.sample, p);
                  const hidden = hiddenKeys();
                  if (!doms.length) {
                    if (hidden.has(p)) return [];
                    return [
                      <span>
                        <i style={{ background: phaseColor(props.sample, p) }} />
                        {phaseName(props.sample, p)}
                      </span>,
                    ];
                  }
                  const visibleDoms = doms.filter((d) => !hidden.has(`${p}::${d.index}`));
                  if (!visibleDoms.length) return [];
                  return [
                    <span>
                      {phaseName(props.sample, p)}（{phaseDomainCount(props.sample, p)} ドメイン）
                    </span>,
                    ...visibleDoms.map((d) => (
                      <span>
                        <i style={{ background: domainColor(props.sample, p, d.index) }} />
                        {d.label}
                      </span>
                    )),
                  ];
                })}
                <span>＋ 現在Q</span>
                {showTriangle() && (
                  <span class="scattering-key">
                    <i style={{ color: vectorColors.incident }}>kᵢ 入射</i>
                    <i style={{ color: vectorColors.outgoing }}>
                      k<sub>f</sub> 出射
                    </i>
                    <i style={{ color: vectorColors.q }}>Q</i>
                  </span>
                )}
                {showCoplanarBlind() && (
                  <span>
                    <i class="blind-key" />
                    面外共面のブラインド領域
                  </span>
                )}
                {scanPath().regions.length > 0 && (
                  <span>
                    <i class="rsm-region-key" />
                    RSM 測定領域
                  </span>
                )}
                {activeDetectorArc().length >= 2 && (
                  <span>
                    <i class="detector-arc-key" />
                    {is2DAcquisition(props.plan.acquisition) ? "2D 検出器開口" : "1D 検出器開口"}
                  </span>
                )}
              </div>
            </div>
            <div class="recip-paths">
              <button
                class="recip-zoom"
                disabled={!scanPath().rows.length || zoom() === "plan"}
                onPointerUp={(e) => touchZoom(e, "plan")}
                onClick={() => setZoom("plan")}
              >
                予定範囲を拡大
              </button>
              <button
                class="recip-zoom"
                disabled={zoom() === "full"}
                onPointerUp={(e) => touchZoom(e, "full")}
                onClick={() => setZoom("full")}
              >
                全範囲に戻す
              </button>
              <span class="map-gesture">図内をドラッグして範囲拡大</span>
              <label>
                <input
                  type="checkbox"
                  checked={showTriangle()}
                  onChange={(e) => setShowTriangle(e.currentTarget.checked)}
                />
                入射・出射・Q
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={axisVisible()}
                  onChange={(e) => setAxisVisible(e.currentTarget.checked)}
                />
                <i class="recip-axis" />
                測定軸 {axisLabel()}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={planVisible()}
                  onChange={(e) => setPlanVisible(e.currentTarget.checked)}
                />
                <i class="recip-plan" />
                予定範囲
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={dataVisible()}
                  onChange={(e) => setDataVisible(e.currentTarget.checked)}
                />
                <i class="recip-data" />
                測定済み
              </label>
            </div>
            <div class="recip-selection">
              <label>
                反射
                <select
                  aria-label="逆格子の反射"
                  aria-describedby={selectionHint() ? "recip-move-note" : undefined}
                  title={selectionHint()}
                  value={points().indexOf(selection()!)}
                  onChange={(e) => setClicked(points()[Number(e.currentTarget.value)])}
                >
                  {points().map((r, i) => (
                    <option value={i}>
                      {reflectionName(props.sample, r)} · Q (
                      {r.q.map((x) => (Math.abs(x) < 0.0005 ? 0 : x).toFixed(2)).join(", ")})
                    </option>
                  ))}
                </select>
              </label>
              {!props.plan.optics.inPlane && (
                <label>
                  移動方式
                  <select
                    class="recip-move-mode"
                    aria-label="反射位置への移動方式"
                    value={moveMode()}
                    onChange={(e) => setMoveMode(e.currentTarget.value as ReflectionMoveMode)}
                  >
                    <option value="coplanar">ω・2θ（面外共面）</option>
                    <option value="bisect">等入出射角 / χ・φ（自動）</option>
                  </select>
                </label>
              )}
              <button
                class="secondary"
                disabled={!target() || props.movingDisabled}
                aria-describedby={selectionHint() ? "recip-move-note" : undefined}
                title={selectionHint()}
                onClick={() => {
                  const p = target();
                  if (p) props.onMove(p);
                }}
              >
                反射位置へ移動
              </button>
              {selectionHint() && (
                <small id="recip-move-note" class="recip-move-note" role="status">
                  {selectionHint()}
                </small>
              )}
            </div>
          </>
        )}
      </section>
    </>
  );
}
