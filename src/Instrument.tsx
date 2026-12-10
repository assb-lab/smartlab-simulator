import { bindRig } from "./rig.ts";
import modelUrl from "../models/smartlab.glb.gz?url";
import { createEffect, createSignal, onCleanup, onSettled } from "solid-js";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { geometry, K_ALPHA1, labToSample, type Pose, type Vec } from "./geometry.ts";
import { reflections, type Sample } from "./crystal.ts";
import { opticalTrains, type OpticalTrain, type ScanPoint } from "./scans.ts";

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
    [0.151, 0.036, 0.157],
    [0.169, 0, 0.032],
  ],
  cables: [
    [0.282, 0.009, 0.429],
    [0.265, -0.088, 0.045],
  ],
} satisfies Record<string, [number[], number[]]>;
export function Instrument(props: {
  pose: Pose;
  train: OpticalTrain;
  sample: Sample;
  path: ScanPoint[];
  view: View;
  onView: (v: View) => void;
}) {
  let host!: HTMLDivElement;
  const [message, setMessage] = createSignal("3Dモデルを読み込み中…");
  const [labels, setLabels] = createSignal(true);
  const [stageFocus, setStageFocus] = createSignal<"head" | "lift">("head");
  const [opticFocus, setOpticFocus] = createSignal<keyof typeof opticsCameras>("incident");
  const opticsSide = () => (opticFocus() === "incident" ? "incident" : "receiving");
  const [beam, setBeam] = createSignal(true);
  const [ewald, setEwald] = createSignal(false);
  let refresh = () => {},
    home = () => {},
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
    const callouts: {
      element: HTMLSpanElement;
      anchor: THREE.Object3D;
      local: THREE.Vector3;
      view: View;
      detail?: "head" | "lift";
    }[] = [];
    const render = () => {
      renderer.render(scene, camera);
      for (const c of callouts) {
        const v = c.anchor.localToWorld(c.local.clone()).project(camera);
        c.element.hidden =
          !labels() ||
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
    const axesHelper = new THREE.AxesHelper(2.2);
    qscene.add(axesHelper);
    const qArrow = new THREE.ArrowHelper(
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(),
      1,
      0xd77c08,
      0.12,
      0.08,
    );
    qscene.add(qArrow);
    const pointMaterial = new THREE.PointsMaterial({ size: 0.051, vertexColors: true });
    const lattice = new THREE.Points(new THREE.BufferGeometry(), pointMaterial);
    qscene.add(lattice);
    const trajectory = new THREE.Line(
      new THREE.BufferGeometry(),
      new THREE.LineBasicMaterial({ color: 0xb24a1b }),
    );
    qscene.add(trajectory);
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
      previousSample: Sample | undefined,
      previousPath: ScanPoint[] | undefined,
      alive = true;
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
          [7.8, 7, 12],
          [0, 0, 0],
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
      const aspect = camera.aspect;
      const fit = Math.max(1, (v === "optics" ? 1.85 : 1.45) / aspect);
      controls.target.copy(target);
      camera.position.copy(eye).sub(controls.target).multiplyScalar(fit).add(controls.target);
      controls.update();
      render();
    };
    refresh = () => {
      const p = props.pose,
        v = props.view,
        g = geometry(p);
      renderer.domElement.setAttribute(
        "aria-label",
        v === "optics" && opticsSide() === "receiving"
          ? opticFocus() === "cables"
            ? "受光側の配線。⑦・⑧・⑨は接続、⑩は空き。離れた端子に検出器を接続"
            : "受光光学系。試料側から " +
              opticalTrains[props.train].receiver +
              "、Soller slit 2.5 deg の順に装着"
          : v === "optics"
            ? "入射光学系。" + opticalTrains[props.train].incident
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
        rig.apply(p);
        rig.setOptics(props.train);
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
      source.position.copy(toThree(g.ki).multiplyScalar(-0.3));
      source.setDirection(toThree(g.ki));
      source.setLength(0.3, 0.012, 0.008);
      receiver.setDirection(toThree(g.kf));
      if (v === "reciprocal") {
        sphere.visible = ewald();
        sphere.position.copy(toThree(labToSample(g.ki, p))).multiplyScalar(-radius);
        if (props.sample !== previousSample) {
          previousSample = props.sample;
          const positions: number[] = [],
            colors: number[] = [];
          const palette = { Si: 0x066f78, STO: 0x087e82, SRO: 0xcc732c, LCO: 0x6154ab };
          for (const r of reflections(props.sample)) {
            if (Math.hypot(...r.q) > 5.4) continue;
            positions.push(...toThree(r.q).toArray());
            colors.push(...new THREE.Color(palette[r.phase]).toArray());
          }
          lattice.geometry.dispose();
          lattice.geometry = new THREE.BufferGeometry();
          lattice.geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
          lattice.geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
        }
        if (previousPath !== props.path) {
          previousPath = props.path;
          trajectory.geometry.dispose();
          trajectory.geometry = new THREE.BufferGeometry().setFromPoints(
            props.path.map((d) => toThree(d.q)),
          );
        }
        const q = toThree(g.q);
        qArrow.visible = q.length() > 1e-7;
        if (qArrow.visible) {
          qArrow.setLength(q.length(), 0.14, 0.07);
          qArrow.setDirection(q.normalize());
        }
      }
      render();
    };
    const resize = () => {
      const { width, height } = host.getBoundingClientRect();
      if (width > 0 && height > 0) {
        renderer.setSize(width, height);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        render();
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    resize();
    refresh();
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
      refresh();
      setMessage("");
    }
    void loadModel().catch((e) => {
      if (alive) setMessage("3Dモデルの読み込みエラー · " + e.message);
    });
    dispose = () => {
      alive = false;
      observer.disconnect();
      controls.dispose();
      for (const part of motorFinishes) {
        part.mesh.material = part.original;
        part.tint.dispose();
      }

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
    () => [
      props.pose,
      props.train,
      props.sample,
      props.path,
      props.view,
      beam(),
      ewald(),
      labels(),
      stageFocus(),
      opticFocus(),
    ],
    () => refresh(),
  );
  return (
    <section class="card instrument">
      <div class="panel-title flex items-center justify-between gap-2">
        <h2>装置ビュー</h2>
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
              {props.view === "reciprocal" ? "試料座標系 · Å⁻¹" : "SmartLab / 薄膜仕様"}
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
          <button aria-label="視点リセット" title="視点リセット" onClick={() => home()}>
            ⌂
          </button>
        </div>
        {message() && (
          <div class="stage-msg" role="status">
            {message()}
          </div>
        )}
        <div class="stage-foot">
          {props.view === "reciprocal" ? (
            <button aria-pressed={ewald() ? "true" : "false"} onClick={() => setEwald(!ewald())}>
              {ewald() ? "☑" : "☐"} Ewald 球
            </button>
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
          <span>ドラッグで回転</span>
        </div>
      </div>
    </section>
  );
}
