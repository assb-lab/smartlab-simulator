import { createMemo, createSignal, flush, onCleanup } from "solid-js";
import {
  alignedMount,
  axes,
  coupledPose,
  flat,
  geometry,
  K_ALPHA1,
  type Axis,
  type CoupledAxis,
  type Pose,
  type SampleMount,
  type Vec,
  validatePose,
} from "./geometry.ts";
import { braggAngle, hklAt, reflectionInfo, type Phase, type Sample } from "./crystal.ts";
import {
  defaultStack,
  layerStrainMetrics,
  phaseName,
  ptoCaStack,
  ptoStack,
  sampleFilmLayers,
  sampleName,
  samplePhases,
  strainLabel,
  withLayerEnabled,
  withLayerStrain,
  type FilmStack,
  type LayerStrain,
} from "./stack.ts";
import { phaseColor } from "./reciprocal.ts";
import { sampleArchive, sampleReader } from "./sample-session.ts";
import { StackEditor } from "./StackEditor";
import cifNotice from "./cif-data/NOTICE.txt?raw";
import hindNotice from "./fonts/Hind-OFL.txt?raw";
import notoNotice from "./fonts/NotoSansJP-OFL.txt?raw";
import { intensity, type Spectrum } from "./intensity.ts";
import {
  bisectReflection,
  csv,
  detectorDistanceMm,
  is1DOmegaRsm,
  is2DRsm,
  isRsmMode,
  measure,
  modes,
  mountedTrain,
  opticalTrains,
  opticsForMode,
  planPoints,
  planSummary,
  pointExposureSeconds,
  normalizePlan,
  preset,
  rsm2DBroadening,
  rsmExpectedAxis,
  scanPoseAt,
  supports1D,
  supports1DSingle,
  supports2D,
  type Mode,
  type Plan,
  type Scan,
} from "./scans.ts";
import { Instrument, type View } from "./Instrument";
import { MeasurementSettings } from "./MeasurementSettings";
import { interpolatePose, travelMilliseconds } from "./motion.ts";
import { Profile } from "./Profile";
import { registerWebMcpTools } from "./webmcp.ts";
import {
  alignedSymmetricPlan,
  directOmegaPlan,
  filmRockingPlan,
  filmTarget,
  halfCutPlan,
  halfCutZ,
  isAlignedMount,
  peakCenter,
  substrateOmegaPlan,
  substrateRxPlan,
  substrateTarget,
  unalignedMount,
  unalignedStartPose,
} from "./workflow.ts";

const axisKeys = Object.keys(axes) as Axis[];
const modeKeys = Object.keys(modes) as Mode[];
const workspaceViews = {
  instrument: "装置",
  map: "Qマップ",
  controls: "試料・軸",
  scan: "測定",
  results: "結果",
} as const;
const samples = {
  film: "LiCoO₂ / SrRuO₃ / SrTiO₃ (100)",
  pto: "PbTiO₃ / SrTiO₃ (001) 歪み・緩和",
  ptoCa: "PbTiO₃ / SrTiO₃ (001) c/a ドメイン共存",
  silicon: "Si (100) 単結晶",
};
const spectra: Record<Spectrum, string> = { ka1: "Cu Kα₁", doublet: "Cu Kα₁ + Kα₂" };
const format = (n: number, places = 3) =>
  (Math.abs(n) < 0.5 * 10 ** -places ? 0 : n).toFixed(places);
function saveFile(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type })),
    link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
function initialScan(): Scan {
  const plan = preset("symmetric", "film", flat);
  const noiseExp = pointExposureSeconds(plan, planSummary(plan));
  return {
    plan,
    sample: "film",
    spectrum: "ka1",
    data: planPoints(plan).map((p) => measure(p, "film", "ka1", plan.slit, alignedMount, undefined, noiseExp)),
    complete: true,
  };
}

export function App() {
  const preview = initialScan();
  const [workspaceView, setWorkspaceView] = createSignal<keyof typeof workspaceViews>("instrument");
  const [pose, setPose] = createSignal<Pose>(preview.plan.base);
  const [destination, setDestination] = createSignal<Pose>(preview.plan.base);
  const [moving, setMoving] = createSignal(false);
  const [plan, setPlan] = createSignal<Plan>(preview.plan);
  const train = createMemo(() => mountedTrain(plan().optics));
  const [sample, setSample] = createSignal<Sample>("film");
  const [mount, setMount] = createSignal<SampleMount>(alignedMount);
  const [filmSample, setFilmSample] = createSignal<Sample>("film");
  const [ptoSample, setPtoSample] = createSignal<FilmStack>(ptoStack(0));
  const [ptoCaSample, setPtoCaSample] = createSignal<FilmStack>(ptoCaStack());
  const [customSample, setCustomSample] = createSignal<FilmStack>();
  const activeStrain = createMemo(() => layerStrainMetrics(sample()));
  const activeFilmLayers = createMemo(() => sampleFilmLayers(sample()));
  const recordedSample = createMemo(() => {
    const s = sample();
    return typeof s === "object" &&
      s !== filmSample() &&
      s !== customSample() &&
      s !== ptoSample() &&
      s !== ptoCaSample()
      ? s
      : undefined;
  });
  const [editing, setEditing] = createSignal<FilmStack>();
  const [spectrum, setSpectrum] = createSignal<Spectrum>("ka1");
  const [scans, setScans] = createSignal<Scan[]>([preview]);
  const [scanIndex, setScanIndex] = createSignal(0);
  const current = createMemo(() => scans()[scanIndex()]);
  const [selected, setSelected] = createSignal(-1);
  const [view, setView] = createSignal<View>("goniometer");
  const [expandedPanel, setExpandedPanel] = createSignal<"instrument" | "map" | "profile" | null>(
    null,
  );
  const toggleExpandPanel = (target: "instrument" | "map" | "profile") =>
    setExpandedPanel((cur) => (cur === target ? null : target));
  const [panel, setPanel] = createSignal<"axes" | "hkl" | "workflow" | "command">("axes");
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal("");
  const [phase, setPhase] = createSignal<Phase>("STO"),
    [indices, setIndices] = createSignal<Vec>([2, 0, 0]);
  const reflection = createMemo(() => {
    try {
      return reflectionInfo(sample(), phase(), indices());
    } catch {
      return undefined;
    }
  });
  const [message, setMessage] = createSignal("wa で現在位置を確認できます。");
  const [command, setCommand] = createSignal("");
  const [jog, setJog] = createSignal(0.1);
  const [axisMode, setAxisMode] = createSignal<"scan" | "physical" | "coupled">("scan");
  const [speed, setSpeed] = createSignal(120);
  const [returnToStart, setReturnToStart] = createSignal(true);
  const [countingNoise, setCountingNoise] = createSignal(true);
  const [webMcpCount, setWebMcpCount] = createSignal(0);
  const controlPose = () => (busy() ? pose() : destination());
  const draftPlan = createMemo(() => (busy() ? plan() : { ...plan(), base: destination() }));
  let dialog!: HTMLDialogElement, importFile!: HTMLInputElement;
  let frame = 0;
  let cancelMotionWait: (() => void) | undefined;
  let finishScanWait:
    | ((result?: { scanIndex: number; scan: Scan }, error?: unknown) => void)
    | undefined;
  let errorTimer: number | undefined;
  let lastPlanToast = "";
  const [toastSeq, setToastSeq] = createSignal(0);
  function showError(msg: string) {
    window.clearTimeout(errorTimer);
    setError(msg);
    if (msg) {
      setToastSeq((n) => n + 1);
      errorTimer = window.setTimeout(() => setError(""), 5000);
    }
  }
  function clearError() {
    window.clearTimeout(errorTimer);
    setError("");
  }
  function handlePlanError(msg: string) {
    if (msg) {
      lastPlanToast = msg;
      showError(msg);
    } else if (lastPlanToast && error() === lastPlanToast) {
      lastPlanToast = "";
      clearError();
    } else {
      lastPlanToast = "";
    }
  }
  onCleanup(() => {
    cancelAnimationFrame(frame);
    window.clearTimeout(errorTimer);
  });
  const g = createMemo(() => geometry(pose(), K_ALPHA1, mount()));
  const liveRate = () => intensity(pose(), sample(), spectrum(), plan().slit, mount());
  const workflowSubstrate = createMemo(() => substrateTarget(sample()));
  const workflowFilm = createMemo(() => filmTarget(sample()));
  const workflowSelectedFilmAngle = createMemo(() => {
    if (panel() !== "workflow") return undefined;
    const sc = current(),
      idx = selected();
    if (sc.plan.mode === "symmetric" && idx >= 0 && sc.data[idx]) return sc.data[idx].x;
    return undefined;
  });
  const detectedHalfCut = createMemo(() => {
    if (panel() !== "workflow") return undefined;
    const sc = current();
    return sc.plan.axis === "z" ? halfCutZ(sc.data) : undefined;
  });
  const detectedDirectOmega = createMemo(() => {
    if (panel() !== "workflow") return undefined;
    const sc = current();
    return sc.plan.axis === "omega" && Math.abs(sc.plan.base.twoTheta) < 0.5
      ? peakCenter(sc.data)
      : undefined;
  });
  const detectedSubstrateOmega = createMemo(() => {
    if (panel() !== "workflow") return undefined;
    const sc = current();
    return sc.plan.axis === "omega" && sc.plan.base.twoTheta >= 5 ? peakCenter(sc.data) : undefined;
  });
  const detectedSubstrateRx = createMemo(() => {
    if (panel() !== "workflow") return undefined;
    const sc = current();
    return sc.plan.axis === "rx" ? peakCenter(sc.data) : undefined;
  });
  function attempt(fn: () => void) {
    try {
      fn();
      clearError();
    } catch (e) {
      showError(e instanceof Error ? e.message : String(e));
    }
  }
  function abortPendingMotion() {
    const cb = cancelMotionWait;
    cancelMotionWait = undefined;
    cb?.();
  }
  function travel(target: Pose, arrived?: () => void) {
    validatePose(target);
    abortPendingMotion();
    cancelAnimationFrame(frame);
    const from = pose();
    const duration = travelMilliseconds(from, target);
    setDestination(target);
    if (!duration) {
      setPose(target);
      setMoving(false);
      arrived?.();
      return;
    }
    setMoving(true);
    const start = performance.now();
    let progress = 0;
    function tick(now: number) {
      // Keep intermediate poses visible when a 3D frame stalls or the tab resumes.
      const t = Math.min(1, progress + 1 / 3, Math.max(0, (now - start) / duration));
      progress = t;
      setPose(interpolatePose(from, target, t * t * (3 - 2 * t)));
      if (t < 1) frame = requestAnimationFrame(tick);
      else {
        setMoving(false);
        arrived?.();
      }
    }
    frame = requestAnimationFrame(tick);
  }
  function move(p: Pose) {
    if (busy()) return;
    travel(p);
    setSelected(-1);
  }
  function halt(reason?: Error) {
    cancelAnimationFrame(frame);
    setDestination(pose());
    setMoving(false);
    setBusy(false);
    abortPendingMotion();
    const abortScan = finishScanWait;
    finishScanWait = undefined;
    abortScan?.(undefined, reason);
  }
  function chooseMode(m: Mode, s = sample()) {
    const next = preset(m, s, destination(), plan().optics);
    setPlan(next);
    move(next.base);
  }
  function activateSample(s: Sample) {
    const substrate = typeof s === "object" ? s.layers.at(-1) : undefined;
    const defaultPhase = substrate?.id ?? (s === "silicon" ? "Si" : "STO");
    if (s !== sample() || !samplePhases(s).includes(phase())) {
      setPhase(defaultPhase);
      setIndices(substrate?.normal ?? (s === "silicon" ? [4, 0, 0] : [2, 0, 0]));
    }
    setSample(s);
  }
  function chooseSample(s: Sample, options?: { isPto?: boolean }) {
    setMount(alignedMount);
    chooseMode(plan().mode, s);
    if (typeof s === "object" && !options?.isPto) setCustomSample(s);
    activateSample(s);
  }
  function updateStrainLive(patch: Partial<LayerStrain>) {
    flush();
    if (busy()) return;
    const cur = sample();
    const metrics = activeStrain();
    if (typeof cur !== "object" || !metrics)
      throw Error("現在の試料には格子歪み・緩和設定を持つ層がありません。");
    const next = withLayerStrain(cur, metrics.layerId, patch);
    if (cur === ptoSample()) setPtoSample(next);
    else if (cur === ptoCaSample()) setPtoCaSample(next);
    else if (cur === customSample()) setCustomSample(next);
    setSample(next);
  }
  function toggleLayerLive(layerId: string) {
    if (busy()) return;
    const cur = sample();
    const target = sampleFilmLayers(cur).find((l) => l.id === layerId);
    if (!target) return;
    const next = withLayerEnabled(cur, layerId, !target.enabled);
    if (cur === filmSample()) setFilmSample(next);
    else if (cur === ptoSample()) setPtoSample(next);
    else if (cur === ptoCaSample()) setPtoCaSample(next);
    else if (cur === customSample()) setCustomSample(next);
    else setCustomSample(next);
    activateSample(next);
  }
  function preparePlan(next: Plan) {
    setPlan(next);
    move(next.base);
  }
  function editSample() {
    const s = sample();
    if (typeof s === "object") setEditing(s);
    else if (s === "silicon")
      setEditing({
        kind: "stack",
        name: "Si (100)",
        layers: [
          {
            id: "substrate",
            name: "Si",
            source: { builtin: "Si" },
            normal: [1, 0, 0],
            incident: [0, 1, -1],
            thicknessNm: null,
          },
        ],
      });
    else setEditing(defaultStack());
  }
  function selectPoint(i: number, sc = current()) {
    if (busy() || !sc.data[i]) return;
    setPlan(sc.plan);
    activateSample(sc.sample);
    setSpectrum(sc.spectrum);
    move(sc.data[i].pose);
    setSelected(i);
  }
  function startScan(
    options = plan(),
    onDone?: (result?: { scanIndex: number; scan: Scan }, error?: unknown) => void,
  ): boolean {
    if (busy()) return false;
    const actual = { ...options, base: destination() };
    const points = planPoints(actual);
    const timing = planSummary(actual);
    const s = sample(),
      sp = spectrum(),
      m = mount(),
      noiseExp = countingNoise() ? pointExposureSeconds(actual, timing) : undefined;
    const scan: Scan = { plan: actual, data: [], sample: s, spectrum: sp, complete: false };
    const history = scans().slice(-11);
    const twoDimOr1dOmega = is1DOmegaRsm(actual) || is2DRsm(actual);
    const increment = Math.sign(timing.end - timing.start) * timing.step;
    const coordAt = (stepIdx: number) =>
      stepIdx === timing.points - 1 ? timing.end : timing.start + stepIdx * increment;
    const gonioPose = (band: number, stepIdx: number) =>
      scanPoseAt(actual, coordAt(stepIdx), band, 0);
    // Validate the initial target pose before flipping busy so errors never strand busy=true.
    const firstTarget = twoDimOr1dOmega ? gonioPose(0, 0) : points[0].pose;
    validatePose(firstTarget);
    finishScanWait = onDone;
    setPlan(actual);
    setBusy(true);
    setSelected(-1);
    const notifyDone = () => {
      const cb = finishScanWait;
      finishScanWait = undefined;
      cb?.({ scanIndex: history.length, scan: { ...scan, data: [...scan.data] } });
    };
    const finishScan = (finalPose: Pose) => {
      if (returnToStart()) {
        travel(actual.base, () => {
          setBusy(false);
          notifyDone();
        });
      } else {
        cancelAnimationFrame(frame);
        setPose(finalPose);
        setDestination(finalPose);
        setMoving(false);
        setBusy(false);
        notifyDone();
      }
    };
    if (twoDimOr1dOmega) {
      const maxStepsPerFrame = Math.max(1, Math.floor(512 / timing.channels));
      const singleExposure = actual.acquisition === "1d-single";
      const broadening = rsm2DBroadening(actual);
      let band = 0;
      let acquiredRows = 0;
      function acquireBand() {
        const bandStartRow = band * timing.points;
        const bandEndRow = bandStartRow + timing.points;
        const slew = singleExposure
          ? travelMilliseconds(gonioPose(band, 0), gonioPose(band, 1)) / 1000
          : 0;
        const stepInterval = timing.intervalSeconds + slew;
        let elapsed = 0,
          previous = performance.now();
        function tick(now: number) {
          try {
            elapsed += ((now - previous) * speed()) / 1000;
            previous = now;
            const progress = elapsed / stepInterval;
            const dueRows = singleExposure
              ? bandStartRow + 1 + Math.floor((elapsed - timing.intervalSeconds) / stepInterval)
              : bandStartRow + 1 + Math.floor(progress);
            const nextRows = Math.min(bandEndRow, dueRows, acquiredRows + maxStepsPerFrame);
            if (nextRows > acquiredRows) {
              const fromIdx = acquiredRows * timing.channels;
              const toIdx = nextRows * timing.channels;
              for (let i = fromIdx; i < toIdx; i++)
                scan.data.push(measure(points[i], s, sp, actual.slit, m, broadening, noiseExp));
              acquiredRows = nextRows;
              scan.complete = acquiredRows === timing.rows;
              setScans([...history, { ...scan, data: [...scan.data] }]);
              setScanIndex(history.length);
            }
            if (acquiredRows === bandEndRow) {
              const lastPose = gonioPose(band, timing.points - 1);
              setPose(lastPose);
              band++;
              if (band >= timing.bands) finishScan(lastPose);
              else travel(gonioPose(band, 0), acquireBand);
              return;
            }
            const localIndex = Math.max(0, acquiredRows - bandStartRow - 1);
            const fraction = singleExposure
              ? acquiredRows === bandStartRow
                ? 0
                : slew > 0
                  ? Math.max(
                      0,
                      Math.min(
                        1,
                        (elapsed - localIndex * stepInterval - timing.intervalSeconds) / slew,
                      ),
                    )
                  : 1
              : Math.max(0, Math.min(1, progress - localIndex));
            setPose(
              interpolatePose(
                gonioPose(band, localIndex),
                gonioPose(band, Math.min(localIndex + 1, timing.points - 1)),
                fraction,
              ),
            );
            frame = requestAnimationFrame(tick);
          } catch (e) {
            halt(e instanceof Error ? e : Error(String(e)));
            showError(e instanceof Error ? e.message : String(e));
          }
        }
        frame = requestAnimationFrame(tick);
      }
      try {
        travel(firstTarget, acquireBand);
      } catch (e) {
        halt(e instanceof Error ? e : Error(String(e)));
        throw e;
      }
      return true;
    }
    let total = 0;
    function acquireRow() {
      const first = total;
      const end = first + timing.points;
      const continuous = actual.acquisition === "continuous";
      const slew = continuous
        ? 0
        : travelMilliseconds(points[first].pose, points[first + 1].pose) / 1000;
      const interval = timing.intervalSeconds + slew;
      let elapsed = 0,
        previous = performance.now();
      function tick(now: number) {
        try {
          elapsed += ((now - previous) * speed()) / 1000;
          previous = now;
          const progress = elapsed / interval;
          const due = continuous
            ? first + 1 + Math.floor(progress)
            : first + 1 + Math.floor((elapsed - timing.intervalSeconds) / interval);
          const next = Math.min(end, due, total + 512);
          if (next > total) {
            for (let i = total; i < next; i++)
              scan.data.push(measure(points[i], s, sp, actual.slit, m, undefined, noiseExp));
            total = next;
            scan.complete = total === points.length;
            setScans([...history, { ...scan, data: [...scan.data] }]);
            setScanIndex(history.length);
          }
          if (total === end) {
            const lastPose = points[end - 1].pose;
            setPose(lastPose);
            if (scan.complete) finishScan(lastPose);
            else travel(points[end].pose, acquireRow);
            return;
          }
          const index = Math.max(first, total - 1);
          // In step mode each dwell finishes before the move to the next point begins.
          const fraction = continuous
            ? progress - (index - first)
            : total === first
              ? 0
              : (elapsed - (index - first) * interval - timing.intervalSeconds) / slew;
          setPose(
            interpolatePose(
              points[index].pose,
              points[Math.min(index + 1, end - 1)].pose,
              fraction,
            ),
          );
          frame = requestAnimationFrame(tick);
        } catch (e) {
          halt(e instanceof Error ? e : Error(String(e)));
          showError(e instanceof Error ? e.message : String(e));
        }
      }
      frame = requestAnimationFrame(tick);
    }
    try {
      travel(firstTarget, acquireRow);
    } catch (e) {
      halt(e instanceof Error ? e : Error(String(e)));
      throw e;
    }
    return true;
  }
  function setNumber(key: Axis, value: number, el?: HTMLInputElement) {
    attempt(() => move({ ...destination(), [key]: value }));
    if (el) el.value = String(Number(destination()[key].toFixed(5)));
  }
  function chooseScan(index: number) {
    const sc = scans()[index];
    setScanIndex(index);
    setPlan(sc.plan);
    activateSample(sc.sample);
    setSpectrum(sc.spectrum);
    move(sc.plan.base);
    setSelected(-1);
  }
  function targetReflection() {
    const hkl = indices();
    if (!hkl.every(Number.isInteger)) throw Error("h k l は整数で指定してください。");
    move(bisectReflection(phase(), hkl, sample()));
    if (view() !== "reciprocal") setView("goniometer");
  }
  function runCommand(rawCommand = command()): { message: string; pose: Pose } {
    const trimmed = rawCommand.trim();
    const [raw = "", ...args] = trimmed.split(/\s+/);
    const op = raw.toLowerCase();
    const n = (i: number) => {
      const v = Number(args[i]);
      if (!Number.isFinite(v)) throw Error("数値の引数を確認してください。");
      return v;
    };
    const axis = (name: string) => {
      const aliases: Record<string, Axis> = { om: "omega", tth: "twoTheta", tthchi: "twoThetaChi" };
      const key =
        axisKeys.find((k) => k.toLowerCase() === name?.toLowerCase() || axes[k].symbol === name) ||
        aliases[name];
      if (!key) throw Error("未知の軸です。");
      return key;
    };
    const coupledAliases: Record<string, CoupledAxis> = {
      "2θ/θ": "twoThetaTheta",
      "2theta/theta": "twoThetaTheta",
      "tth/th": "twoThetaTheta",
      "2θ/ω": "twoThetaOmega",
      "2theta/omega": "twoThetaOmega",
      "tth/om": "twoThetaOmega",
      "2θχ/φ": "twoThetaChiPhi",
      "2θχ/Φ": "twoThetaChiPhi",
      "2thetachi/phi": "twoThetaChiPhi",
      "tthchi/phi": "twoThetaChiPhi",
    };
    const coupledAxis = (name: string): CoupledAxis | undefined =>
      coupledAliases[name] ?? coupledAliases[name?.toLowerCase()];
    if (op === "wa") {
      const msg = axisKeys.map((k) => axes[k].symbol + " " + format(pose()[k])).join("  ");
      setMessage(msg);
      return { message: msg, pose: pose() };
    }
    if (op === "ct") {
      const msg = format(liveRate(), 2) + " model cps";
      setMessage(msg);
      return { message: msg, pose: pose() };
    }
    if (op === "mv" || op === "mvr") {
      if (busy()) throw Error("走査中は実行できません。先に停止してください。");
      if (args.length < 2 || args.length % 2) throw Error("mv 軸名 位置 [軸名 位置 …]");
      let p = { ...destination() };
      for (let i = 0; i < args.length; i += 2) {
        const coupled = coupledAxis(args[i]);
        if (coupled) {
          const primary: Axis = coupled === "twoThetaChiPhi" ? "twoThetaChi" : "twoTheta";
          const target = (op === "mvr" ? p[primary] : 0) + n(i + 1);
          p = coupledPose(coupled, target, p);
        } else {
          const k = axis(args[i]);
          p[k] = (op === "mvr" ? p[k] : 0) + n(i + 1);
        }
      }
      move(p);
      const msg = "目標位置 · " + trimmed;
      setMessage(msg);
      return { message: msg, pose: p };
    }
    if (op === "ascan" && args.length === 4) {
      if (busy()) throw Error("走査中は実行できません。先に停止してください。");
      startScan({
        ...plan(),
        mode: "single",
        axis: axis(args[0]),
        start: n(1),
        end: n(2),
        range: "absolute",
        step: undefined,
        points: n(3),
      });
      setMessage(trimmed);
      return { message: trimmed, pose: destination() };
    }
    throw Error("wa / ct / mv / mvr / ascan が使えます。");
  }
  function moveToForMcp(
    target: Pose,
    options?: { instant?: boolean; signal?: AbortSignal },
  ): Promise<Pose> {
    flush();
    if (busy()) return Promise.reject(Error("走査中は軸移動できません。先に停止してください。"));
    validatePose(target);
    if (options?.signal?.aborted) {
      const reason = options.signal.reason;
      return Promise.reject(
        reason instanceof Error ? reason : new DOMException("Tool execution was aborted.", "AbortError"),
      );
    }
    if (options?.instant) {
      abortPendingMotion();
      cancelAnimationFrame(frame);
      setPose(target);
      setDestination(target);
      setMoving(false);
      setSelected(-1);
      return Promise.resolve(target);
    }
    setSelected(-1);
    return new Promise<Pose>((resolve, reject) => {
      const signal = options?.signal;
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort);
        if (cancelMotionWait === onCancel) cancelMotionWait = undefined;
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Error("軸移動が中断されました。"));
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        halt();
        const reason = signal?.reason;
        reject(
          reason instanceof Error
            ? reason
            : new DOMException("Tool execution was aborted.", "AbortError"),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      travel(target, () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(target);
      });
      if (!settled) cancelMotionWait = onCancel;
    });
  }
  function runScanForMcp(
    actualPlan: Plan,
    options?: { instant?: boolean; playbackSpeed?: number; signal?: AbortSignal },
  ): Promise<{ scanIndex: number; scan: Scan }> {
    flush();
    if (busy()) return Promise.reject(Error("別のスキャンが実行中です。先に停止してください。"));
    if (options?.signal?.aborted) {
      const reason = options.signal.reason;
      return Promise.reject(
        reason instanceof Error ? reason : new DOMException("Tool execution was aborted.", "AbortError"),
      );
    }
    if (options?.instant) {
      const actual: Plan = { ...actualPlan, base: destination() };
      const points = planPoints(actual);
      const timing = planSummary(actual);
      const s = sample(),
        sp = spectrum(),
        m = mount(),
        noiseExp = countingNoise() ? pointExposureSeconds(actual, timing) : undefined;
      const broadening = rsm2DBroadening(actual);
      const data = points.map((pt) =>
        measure(pt, s, sp, actual.slit, m, broadening, noiseExp),
      );
      const scan: Scan = { plan: actual, data, sample: s, spectrum: sp, complete: true };
      const history = scans().slice(-11);
      const nextIndex = history.length;
      abortPendingMotion();
      cancelAnimationFrame(frame);
      setPlan(actual);
      setScans([...history, scan]);
      setScanIndex(nextIndex);
      setSelected(-1);
      const lastPose =
        is1DOmegaRsm(actual) || is2DRsm(actual)
          ? scanPoseAt(actual, timing.end, timing.bands - 1, 0)
          : (points[points.length - 1]?.pose ?? actual.base);
      const finalPose = returnToStart() ? actual.base : lastPose;
      setPose(finalPose);
      setDestination(finalPose);
      setMoving(false);
      setBusy(false);
      return Promise.resolve({ scanIndex: nextIndex, scan });
    }
    const prevSpeed = speed();
    const overrideSpeed = options?.playbackSpeed;
    if (overrideSpeed !== undefined) setSpeed(overrideSpeed);
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      let settled = false;
      const restore = () => {
        signal?.removeEventListener("abort", onAbort);
        if (overrideSpeed !== undefined) {
          flush();
          if (speed() === overrideSpeed) setSpeed(prevSpeed);
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        restore();
        halt();
        const reason = signal?.reason;
        reject(
          reason instanceof Error
            ? reason
            : new DOMException("Tool execution was aborted.", "AbortError"),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const started = startScan(actualPlan, (result, err) => {
          if (settled) return;
          settled = true;
          restore();
          if (result) resolve(result);
          else if (err !== undefined) reject(err instanceof Error ? err : Error(String(err)));
          else reject(Error("スキャンが中断されました。"));
        });
        if (!started && !settled) {
          settled = true;
          restore();
          reject(Error("別のスキャンが実行中です。先に停止してください。"));
        }
      } catch (e) {
        if (!settled) {
          settled = true;
          restore();
          reject(e);
        }
      }
    });
  }
  const webMcp = registerWebMcpTools({
    getState: () => {
      // SolidJS 2.0 batches signal updates until flush(); flush here so immediate reads reflect prior writes.
      flush();
      return {
        sample: sample(),
        spectrum: spectrum(),
        mount: mount(),
        pose: pose(),
        destination: destination(),
        plan: plan(),
        scans: scans(),
        scanIndex: scanIndex(),
        busy: busy(),
        moving: moving(),
        returnToStart: returnToStart(),
        countingNoise: countingNoise(),
        speed: speed(),
        view: view(),
      };
    },
    setSample: (s) => {
      if (s === "pto") chooseSample(ptoSample(), { isPto: true });
      else if (s === "ptoCa") chooseSample(ptoCaSample(), { isPto: true });
      else {
        if (s === "film") setFilmSample("film");
        chooseSample(s);
      }
    },
    setStrain: (patch) => updateStrainLive(patch),
    setSpectrum: (sp) => setSpectrum(sp),
    setMount: async (nextMount, targetPose) => {
      setMount(nextMount);
      if (targetPose) await moveToForMcp(targetPose, { instant: true });
    },
    setReturnToStart: (enabled) => setReturnToStart(enabled),
    setCountingNoise: (enabled) => setCountingNoise(enabled),
    setPlaybackSpeed: (v) => setSpeed(v),
    setView: (v) => setView(v),
    setPlan: (nextPlan) => setPlan(nextPlan),
    moveTo: moveToForMcp,
    runScan: runScanForMcp,
    halt: () => halt(),
    runCommand: (cmd) => {
      setCommand(cmd);
      return runCommand(cmd);
    },
  });
  let disposed = false;
  void webMcp.ready.then((names) => {
    if (!disposed) setWebMcpCount(names.length);
  });
  onCleanup(() => {
    disposed = true;
    halt();
    webMcp.dispose();
  });
  function saveSession() {
    planSummary(draftPlan());
    const archive = sampleArchive();
    const selected = archive.reference(sample());
    const custom = customSample();
    const lastCustom = custom ? archive.reference(custom) : undefined;
    const history = scans().map((sc) => ({ ...sc, sample: archive.reference(sc.sample) }));
    saveFile(
      "smartlab-session.json",
      JSON.stringify({
        version: 2,
        sample: selected,
        customSample: lastCustom,
        stacks: archive.stacks,
        spectrum: spectrum(),
        pose: pose(),
        ...(isAlignedMount(mount()) ? {} : { mount: mount() }),
        plan: draftPlan(),
        scans: history,
        scanIndex: scanIndex(),
      }),
      "application/json",
    );
  }
  function loadSession(text: string) {
    if (busy()) return;
    const s = JSON.parse(text);
    const readSample = sampleReader(s.version, s.stacks);
    const validSpectrum = (v: unknown) => v === "ka1" || v === "doublet";
    function checkPlan(p: Plan) {
      const expectedAxis = isRsmMode(p.mode) ? rsmExpectedAxis(p) : modes[p.mode]?.axis;
      if (
        !modeKeys.includes(p.mode) ||
        !axisKeys.includes(p.axis) ||
        (p.mode !== "single" && p.axis !== expectedAxis) ||
        (p.acquisition === "1d" && !supports1D(p.mode)) ||
        (p.acquisition === "1d-single" && !supports1DSingle(p.mode)) ||
        (p.acquisition === "2d" && !supports2D(p.mode))
      )
        throw Error("走査軸を確認してください。");
      // Early version-1 sessions stored the scan mode but not the installed optics.
      const expectedOptics = opticsForMode(p.mode, p.optics, p.acquisition);
      if (p.optics === undefined) p.optics = expectedOptics;
      if (
        !p.optics ||
        typeof p.optics.inPlane !== "boolean" ||
        p.optics.inPlane !== expectedOptics.inPlane ||
        Boolean(p.optics.twoDim) !== Boolean(expectedOptics.twoDim)
      )
        throw Error("光学系と測定モードの組み合わせを確認してください。");
      // Older files may carry a superseded PSA choice. Keep the installation used by the scan.
      p.optics = expectedOptics.twoDim
        ? { inPlane: false, twoDim: true }
        : { inPlane: p.optics.inPlane };
      Object.assign(p, normalizePlan(p));
      validatePose(p.base);
    }
    if (
      !validSpectrum(s.spectrum) ||
      !Array.isArray(s.scans) ||
      !s.scans.length ||
      s.scans.length > 12 ||
      !Number.isInteger(s.scanIndex) ||
      !s.scans[s.scanIndex]
    )
      throw Error("SmartLab セッションを読み込めません。");
    s.sample = readSample(s.sample);
    const custom = s.customSample === undefined ? undefined : readSample(s.customSample);
    if (typeof custom === "string") throw Error("カスタム試料を読み込めません。");
    validatePose(s.pose);
    checkPlan(s.plan);
    for (const sc of s.scans) {
      sc.sample = readSample(sc.sample);
      checkPlan(sc.plan);
      const pts = planPoints(sc.plan);
      if (
        !validSpectrum(sc.spectrum) ||
        !Array.isArray(sc.data) ||
        !sc.data.length ||
        sc.data.length > pts.length ||
        typeof sc.complete !== "boolean" ||
        sc.complete !== (sc.data.length === pts.length)
      )
        throw Error("不正な走査データです。");
      for (const d of sc.data) {
        validatePose(d.pose);
        if (
          !Array.isArray(d.q) ||
          d.q.length !== 3 ||
          ![d.x, d.row, d.rate, d.alpha, d.beta, ...d.q].every(Number.isFinite) ||
          d.rate < 0
        )
          throw Error("測定点に不正な値があります。");
      }
    }
    let loadedMount = alignedMount;
    if (s.mount !== undefined) {
      if (
        !s.mount ||
        typeof s.mount !== "object" ||
        ![s.mount.z, s.mount.rx, s.mount.ry, s.mount.miscutY].every(Number.isFinite)
      )
        throw Error("試料マウント条件を確認してください。");
      loadedMount = {
        z: s.mount.z,
        rx: s.mount.rx,
        ry: s.mount.ry,
        miscutY: s.mount.miscutY,
      };
    }
    setMount(loadedMount);
    setCustomSample(custom);
    activateSample(s.sample);
    setSpectrum(s.spectrum);
    setScans(s.scans);
    setScanIndex(s.scanIndex);
    setPlan(s.plan);
    move(s.pose);
  }
  function armField(source: boolean) {
    const angle = () =>
      source ? controlPose().omega : controlPose().twoTheta - controlPose().omega;
    const symbol = source ? "θs" : "θd";
    const moveArm = (value: number) =>
      attempt(() => {
        const p = destination();
        move(
          source
            ? { ...p, omega: value, twoTheta: value + (p.twoTheta - p.omega) }
            : { ...p, twoTheta: value + p.omega },
        );
      });
    return (
      <div class="motor-row">
        <label for={symbol}>
          <strong>{symbol}</strong>
          <span>{source ? "線源アーム" : "受光アーム"}</span>
        </label>
        <button class="jog" aria-label={symbol + " 減少"} onClick={() => moveArm(angle() - jog())}>
          −
        </button>
        <input
          id={symbol}
          type="number"
          step="any"
          value={Number(angle().toFixed(5))}
          onChange={(e) => {
            const el = e.currentTarget;
            moveArm(el.valueAsNumber);
            queueMicrotask(() => {
              el.value = String(Number(angle().toFixed(5)));
            });
          }}
        />
        <button class="jog" aria-label={symbol + " 増加"} onClick={() => moveArm(angle() + jog())}>
          +
        </button>
      </div>
    );
  }
  function coupledField(kind: CoupledAxis, id: string, symbol: string, label: string) {
    const primary: Axis = kind === "twoThetaChiPhi" ? "twoThetaChi" : "twoTheta";
    const angle = () => controlPose()[primary];
    const moveCoupled = (value: number) =>
      attempt(() => {
        move(coupledPose(kind, value, destination()));
      });
    return (
      <div class="motor-row coupled-row">
        <label for={id}>
          <strong>{symbol}</strong>
          <span>{label}</span>
        </label>
        <button
          class="jog"
          aria-label={symbol + " 減少"}
          onClick={() => moveCoupled(Number((destination()[primary] - jog()).toFixed(6)))}
        >
          −
        </button>
        <input
          id={id}
          aria-label={symbol + " " + label}
          type="number"
          step="any"
          value={Number(angle().toFixed(5))}
          onChange={(e) => {
            const el = e.currentTarget;
            moveCoupled(el.valueAsNumber);
            queueMicrotask(() => {
              el.value = String(Number(angle().toFixed(5)));
            });
          }}
        />
        <button
          class="jog"
          aria-label={symbol + " 増加"}
          onClick={() => moveCoupled(Number((destination()[primary] + jog()).toFixed(6)))}
        >
          +
        </button>
      </div>
    );
  }
  const motorField = (key: Axis) => (
    <div class="motor-row">
      <label for={"axis-" + key}>
        <strong>{axes[key].symbol}</strong>
        <span>{axes[key].name}</span>
      </label>
      <button
        class="jog"
        aria-label={axes[key].symbol + " 減少"}
        onClick={() => setNumber(key, Number((destination()[key] - jog()).toFixed(6)))}
      >
        −
      </button>
      <input
        id={"axis-" + key}
        aria-label={axes[key].symbol + " " + axes[key].name}
        type="number"
        step="any"
        value={Number(controlPose()[key].toFixed(5))}
        onChange={(e) => setNumber(key, e.currentTarget.valueAsNumber, e.currentTarget)}
      />
      <button
        class="jog"
        aria-label={axes[key].symbol + " 増加"}
        onClick={() => setNumber(key, Number((destination()[key] + jog()).toFixed(6)))}
      >
        +
      </button>
    </div>
  );
  return (
    <>
      <header class="mast">
        <div class="mast-inner flex items-center justify-between gap-4">
          <div class="brand flex items-center gap-3">
            <div>
              <h1>SmartLab</h1>
              <p>薄膜 XRD シミュレーター</p>
            </div>
          </div>
          <h2 class="workspace-title">測定ワークスペース</h2>
          <div class="header-actions">
            {webMcpCount() > 0 && (
              <span
                class="webmcp-badge"
                title={`WebMCP 有効（${webMcpCount()} ツール登録済み）`}
              >
                WebMCP · {webMcpCount()}
              </span>
            )}
            <div class={"state " + (busy() || moving() ? "running" : "")} role="status">
              <i />
              {moving() ? "軸移動中" : busy() ? "走査中" : "操作待機中"}
              {moving() && !busy() && (
                <button class="motion-stop" onClick={() => halt()}>
                  移動を中止
                </button>
              )}
            </div>
            <button class="help" onClick={() => dialog.showModal()}>
              モデルと資料 <span>↗</span>
            </button>
          </div>
        </div>
      </header>
      <main class="workspace" data-view={workspaceView()}>
        <nav class="workspace-nav" aria-label="ワークスペース表示">
          {(Object.keys(workspaceViews) as (keyof typeof workspaceViews)[]).map((key) => (
            <button
              aria-pressed={workspaceView() === key ? "true" : "false"}
              onClick={() => setWorkspaceView(key)}
            >
              {workspaceViews[key]}
            </button>
          ))}
        </nav>
        {error() && (
          <div
            class="toast error"
            role="alert"
            aria-live="assertive"
            data-toast-seq={toastSeq()}
            onPointerEnter={() => window.clearTimeout(errorTimer)}
            onPointerLeave={() => {
              if (error()) errorTimer = window.setTimeout(() => setError(""), 2500);
            }}
          >
            <span class="toast-icon" aria-hidden="true">
              ⚠
            </span>
            <span class="toast-text">{error()}</span>
            <button onClick={clearError} aria-label="エラーを閉じる">
              ×
            </button>
          </div>
        )}
        <div class="layout">
          <aside class="control-column">
            <section class="card settings">
              <div class="panel-title">
                <h2>測定条件</h2>
              </div>
              <fieldset disabled={busy()} class="form-stack">
                <label>
                  試料
                  <select
                    aria-label="試料"
                    value={
                      recordedSample()
                        ? "recorded"
                        : sample() === filmSample()
                          ? "film"
                          : sample() === ptoSample()
                            ? "pto"
                            : sample() === ptoCaSample()
                              ? "ptoCa"
                              : typeof sample() === "object"
                                ? "custom"
                                : String(sample())
                    }
                    onChange={(e) => {
                      const value = e.currentTarget.value;
                      if (value === "recorded") return;
                      if (value === "film") {
                        attempt(() => chooseSample(filmSample(), { isPto: true }));
                        return;
                      }
                      if (value === "pto") {
                        attempt(() => chooseSample(ptoSample(), { isPto: true }));
                        return;
                      }
                      if (value === "ptoCa") {
                        attempt(() => chooseSample(ptoCaSample(), { isPto: true }));
                        return;
                      }
                      const s =
                        value === "custom"
                          ? customSample()
                          : value === "silicon"
                            ? "silicon"
                            : "film";
                      if (s) attempt(() => chooseSample(s));
                    }}
                  >
                    {Object.entries(samples).map(([k, v]) => (
                      <option value={k}>{v}</option>
                    ))}
                    {customSample() && (
                      <option value="custom">{sampleName(customSample()!)}</option>
                    )}
                    {recordedSample() && (
                      <option value="recorded">測定時 · {sampleName(recordedSample()!)}</option>
                    )}
                  </select>
                </label>
                {activeStrain() && (
                  <div class="strain-control">
                    <div class="strain-head">
                      <label for="relaxation-slider">
                        格子緩和率 R ({activeStrain()!.layerName})
                      </label>
                      <strong>{Math.round(activeStrain()!.relaxation * 100)}%</strong>
                    </div>
                    <div class="strain-slider-row">
                      <input
                        id="relaxation-slider"
                        aria-label="格子緩和率 R"
                        type="range"
                        min="0"
                        max="100"
                        step="1"
                        value={Math.round(activeStrain()!.relaxation * 100)}
                        onInput={(e) =>
                          attempt(() =>
                            updateStrainLive({ relaxation: e.currentTarget.valueAsNumber / 100 }),
                          )
                        }
                      />
                      <div class="strain-presets">
                        {[0, 50, 100].map((pct) => (
                          <button
                            type="button"
                            class={
                              Math.round(activeStrain()!.relaxation * 100) === pct ? "active" : ""
                            }
                            onClick={() =>
                              attempt(() => updateStrainLive({ relaxation: pct / 100 }))
                            }
                          >
                            {pct}%
                          </button>
                        ))}
                      </div>
                    </div>
                    <div class="strain-slider-row strain-grade-row">
                      <label for="gradient-slider">緩和勾配</label>
                      <input
                        id="gradient-slider"
                        aria-label="緩和勾配"
                        type="range"
                        min="0"
                        max="100"
                        step="5"
                        value={Math.round(activeStrain()!.gradient * 100)}
                        onInput={(e) => {
                          const g = e.currentTarget.valueAsNumber / 100;
                          attempt(() => {
                            const curR = activeStrain()!.relaxation;
                            updateStrainLive(
                              g > 0 && curR < 0.05
                                ? { gradient: g, relaxation: 0.8 }
                                : { gradient: g },
                            );
                          });
                        }}
                      />
                      <strong class="strain-grade-val">
                        {Math.round(activeStrain()!.gradient * 100)}%
                      </strong>
                    </div>
                    <output class="strain-metrics" aria-label="歪み格子定数">
                      {activeStrain()!.gradient > 0 && activeStrain()!.relaxation > 0 ? (
                        <>
                          界面 R={Math.round(activeStrain()!.relaxationBottom * 100)}%→表面{" "}
                          {Math.round(activeStrain()!.relaxationTop * 100)}% · a∥{" "}
                          {activeStrain()!.inPlaneABottom.toFixed(3)}–
                          {activeStrain()!.inPlaneATop.toFixed(3)} Å · c⊥{" "}
                          {activeStrain()!.outOfPlaneABottom.toFixed(3)}–
                          {activeStrain()!.outOfPlaneATop.toFixed(3)} Å
                        </>
                      ) : (
                        <>
                          a∥ {activeStrain()!.inPlaneA.toFixed(3)} Å (
                          {(activeStrain()!.inPlaneStrain * 100).toFixed(2)}%) · c⊥{" "}
                          {activeStrain()!.outOfPlaneA.toFixed(3)} Å (
                          {(activeStrain()!.outOfPlaneStrain * 100 >= 0 ? "+" : "") +
                            (activeStrain()!.outOfPlaneStrain * 100).toFixed(2)}
                          %)
                        </>
                      )}
                    </output>
                  </div>
                )}
                {activeFilmLayers().length > 0 && (
                  <div class="layer-toggles" role="group" aria-label="薄膜層の有効切替">
                    <span class="layer-toggles-label">層</span>
                    {activeFilmLayers().map((layer) => (
                      <button
                        type="button"
                        class="layer-toggle-chip"
                        aria-pressed={layer.enabled ? "true" : "false"}
                        title={`${layer.name} 層を一時的に${layer.enabled ? "オフ" : "オン"}にする`}
                        onClick={() => attempt(() => toggleLayerLive(layer.id))}
                      >
                        <i style={{ background: phaseColor(sample(), layer.id) }} />
                        {layer.name}
                      </button>
                    ))}
                  </div>
                )}
                <button class="secondary stack-open" onClick={editSample}>
                  薄膜スタックを編集
                </button>
                <label>
                  線源
                  <select
                    aria-label="線源"
                    value={spectrum()}
                    onChange={(e) => setSpectrum(e.currentTarget.value as Spectrum)}
                  >
                    {Object.entries(spectra).map(([k, v]) => (
                      <option value={k}>{v}</option>
                    ))}
                  </select>
                </label>
                <details class="optics-details">
                  <summary>
                    装着光学系{" "}
                    <span>
                      {train() === "inPlane" ? "面内" : train() === "twoDim" ? "2D-XRD" : "面外"}
                    </span>
                  </summary>
                  <div class="optics-list">
                    <div class="optics-condition">
                      <span id="incident-collimator-label">入射コリメータ</span>
                      <output aria-labelledby="incident-collimator-label">
                        {opticalTrains[train()].incident}
                      </output>
                    </div>
                    <div class="optics-condition">
                      <span id="receiving-unit-1-label">受光ユニット1（試料側）</span>
                      <output aria-labelledby="receiving-unit-1-label">
                        {opticalTrains[train()].receiving[0]}
                      </output>
                    </div>
                    <div class="optics-condition">
                      <span id="receiving-unit-2-label">受光ユニット2（検出器側）</span>
                      <output aria-labelledby="receiving-unit-2-label">
                        {opticalTrains[train()].receiving[1]}
                      </output>
                    </div>
                    {train() === "twoDim" && (
                      <div class="optics-condition">
                        <span id="detector-distance-label">検出器距離（カメラ長）</span>
                        <output aria-labelledby="detector-distance-label">
                          {detectorDistanceMm(draftPlan())} mm
                        </output>
                      </div>
                    )}
                  </div>
                </details>
              </fieldset>
            </section>
            <section class="card axes-card">
              <div class="panel-title">
                <h2>ゴニオ制御</h2>
              </div>
              <div class="subnav" role="group" aria-label="制御パネル">
                {(["axes", "hkl", "workflow", "command"] as const).map((k, i) => (
                  <button class={panel() === k ? "chosen" : ""} onClick={() => setPanel(k)}>
                    {["軸位置", "HKL", "手順", "コマンド"][i]}
                  </button>
                ))}
              </div>
              <fieldset disabled={busy()} class="controls">
                {panel() === "axes" && (
                  <>
                    <div class="axis-bar">
                      <label>
                        <select
                          aria-label="アームの操作座標"
                          value={axisMode()}
                          onChange={(e) =>
                            setAxisMode(e.currentTarget.value as "scan" | "physical" | "coupled")
                          }
                        >
                          <option value="scan">測定軸 ω / 2θ</option>
                          <option value="physical">実アーム θs / θd</option>
                          <option value="coupled">連動 2θ/θ・2θ/ω・2θχ/φ</option>
                        </select>
                      </label>
                      <label>
                        ジョグ{" "}
                        <select value={jog()} onChange={(e) => setJog(+e.currentTarget.value)}>
                          {[0.001, 0.01, 0.1, 1, 5].map((n) => (
                            <option value={n}>{n}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {axisMode() === "physical" ? (
                      <>
                        {armField(true)}
                        {armField(false)}
                        {axisKeys.slice(2).map(motorField)}
                      </>
                    ) : axisMode() === "coupled" ? (
                      <>
                        {coupledField("twoThetaTheta", "coupled-2theta-theta", "2θ/θ", "面外対称")}
                        {coupledField("twoThetaOmega", "coupled-2theta-omega", "2θ/ω", "面外連動")}
                        {coupledField(
                          "twoThetaChiPhi",
                          "coupled-2thetachi-phi",
                          "2θχ/φ",
                          "面内連動",
                        )}
                        {(["omega", "phi", "chi", "z", "rx", "ry"] as const).map(motorField)}
                      </>
                    ) : (
                      <>
                        {motorField("omega")}
                        {motorField("twoTheta")}
                        {axisKeys.slice(2).map(motorField)}
                      </>
                    )}
                    <p class="hint">角度は °、Z は mm</p>
                  </>
                )}
                {panel() === "hkl" && (
                  <div class="form-stack inner">
                    <label>
                      結晶相
                      <select
                        aria-label="結晶相"
                        value={phase()}
                        onChange={(e) => setPhase(e.currentTarget.value as Phase)}
                      >
                        {samplePhases(sample()).map((k) => (
                          <option value={k}>{phaseName(sample(), k)}</option>
                        ))}
                      </select>
                    </label>
                    <div class="three-fields">
                      {["h", "k", "l"].map((k, i) => (
                        <label>
                          {k}
                          <input
                            type="number"
                            value={indices()[i]}
                            onChange={(e) => {
                              const n = [...indices()] as Vec;
                              n[i] = e.currentTarget.valueAsNumber;
                              setIndices(n);
                            }}
                          />
                        </label>
                      ))}
                    </div>
                    <p class="hint">
                      現在の HKL　
                      {hklAt(phase(), g().q, sample())
                        .map((v) => format(v, 2))
                        .join("　")}
                    </p>
                    <p class="hint">
                      Bragg 2θ　
                      {(() => {
                        try {
                          return format(braggAngle(phase(), indices(), K_ALPHA1, sample())) + "°";
                        } catch {
                          return "範囲外";
                        }
                      })()}
                    </p>
                    {reflection() && (
                      <output class="hint" aria-label="指定反射の面間隔と構造因子">
                        d = {format(reflection()!.d, 4)} Å　|F(hkl)|² ={" "}
                        {Number(reflection()!.fSquared.toPrecision(6))} e²
                      </output>
                    )}
                    <button class="secondary" onClick={() => attempt(targetReflection)}>
                      等入出射角の反射位置へ
                    </button>
                  </div>
                )}
                {panel() === "workflow" && (
                  <div class="workflow-panel">
                    <div class="workflow-status">
                      <span>
                        {isAlignedMount(mount())
                          ? `整列済み（半割り Z = ${mount().z.toFixed(2)} mm）`
                          : "未調整試料（高さ・あおりズレあり）"}
                      </span>
                      <div class="workflow-actions">
                        <button
                          class="secondary"
                          onClick={() =>
                            attempt(() => {
                              setMount(unalignedMount);
                              move(unalignedStartPose);
                            })
                          }
                        >
                          未調整試料をセット
                        </button>
                        {!isAlignedMount(mount()) && (
                          <button
                            onClick={() =>
                              attempt(() => {
                                setMount(alignedMount);
                                move(flat);
                              })
                            }
                          >
                            整列済みに戻す
                          </button>
                        )}
                      </div>
                    </div>
                    <ol class="workflow-steps">
                      <li>
                        <strong>1. 半割り（Z 位置調整）</strong>
                        <p>ダイレクトビームが50%になる Z を探します。</p>
                        <div class="workflow-actions">
                          <button
                            class="secondary"
                            onClick={() =>
                              attempt(() => preparePlan(halfCutPlan(sample(), destination())))
                            }
                          >
                            Z走査セット
                          </button>
                          {detectedHalfCut() !== undefined && (
                            <button
                              onClick={() =>
                                attempt(() =>
                                  move({
                                    ...destination(),
                                    z: Number(detectedHalfCut()!.toFixed(4)),
                                  }),
                                )
                              }
                            >
                              半割り Z={detectedHalfCut()!.toFixed(3)} へ
                            </button>
                          )}
                        </div>
                      </li>
                      <li>
                        <strong>2. ω 平行出し</strong>
                        <p>2θ=0° で試料表面をビームに平行にします。</p>
                        <div class="workflow-actions">
                          <button
                            class="secondary"
                            onClick={() =>
                              attempt(() => preparePlan(directOmegaPlan(sample(), destination())))
                            }
                          >
                            ω走査セット
                          </button>
                          {detectedDirectOmega() && (
                            <button
                              onClick={() =>
                                attempt(() =>
                                  move({
                                    ...destination(),
                                    ry: Number(
                                      (destination().ry - detectedDirectOmega()!.x).toFixed(4),
                                    ),
                                    omega: 0,
                                  }),
                                )
                              }
                            >
                              ω={detectedDirectOmega()!.x.toFixed(3)}° → Ry補正
                            </button>
                          )}
                        </div>
                      </li>
                      <li>
                        <strong>
                          3. 基板の軸立て（{workflowSubstrate().phaseLabel}{" "}
                          {workflowSubstrate().hkl.join(" ")}）
                        </strong>
                        <p>2θ={workflowSubstrate().twoTheta.toFixed(2)}° で ω・Rx を合わせます。</p>
                        <div class="workflow-actions">
                          <button
                            class="secondary"
                            onClick={() =>
                              attempt(() =>
                                preparePlan(substrateOmegaPlan(sample(), destination())),
                              )
                            }
                          >
                            基板ωセット
                          </button>
                          <button
                            class="secondary"
                            onClick={() =>
                              attempt(() => preparePlan(substrateRxPlan(sample(), destination())))
                            }
                          >
                            基板Rxセット
                          </button>
                          {detectedSubstrateOmega() && (
                            <button
                              onClick={() =>
                                attempt(() => {
                                  const half = current().plan.base.twoTheta / 2;
                                  const delta = detectedSubstrateOmega()!.x - half;
                                  move({
                                    ...destination(),
                                    ry: Number((destination().ry - delta).toFixed(4)),
                                    omega: half,
                                  });
                                })
                              }
                            >
                              Δω={(
                                detectedSubstrateOmega()!.x -
                                current().plan.base.twoTheta / 2
                              ).toFixed(3)}
                              ° → Ry補正
                            </button>
                          )}
                          {detectedSubstrateRx() && (
                            <button
                              onClick={() =>
                                attempt(() =>
                                  move({
                                    ...destination(),
                                    rx: Number(detectedSubstrateRx()!.x.toFixed(4)),
                                  }),
                                )
                              }
                            >
                              Rx={detectedSubstrateRx()!.x.toFixed(3)}° へ
                            </button>
                          )}
                        </div>
                      </li>
                      <li>
                        <strong>4. 2θ/ω 測定</strong>
                        <p>調整済み姿勢で 10～100° (0.02°, 3°/min) を走査します。</p>
                        <div class="workflow-actions">
                          <button
                            class="secondary"
                            onClick={() =>
                              attempt(() =>
                                preparePlan(alignedSymmetricPlan(sample(), destination())),
                              )
                            }
                          >
                            2θ/ω セット
                          </button>
                        </div>
                      </li>
                      <li>
                        <strong>5. 膜ピーク → ロッキングカーブ</strong>
                        <p>
                          {workflowSelectedFilmAngle() !== undefined
                            ? `選択点 2θ=${workflowSelectedFilmAngle()!.toFixed(3)}° で ω 走査`
                            : `${workflowFilm().phaseLabel} ${workflowFilm().hkl.join(" ")} · 2θ=${workflowFilm().twoTheta.toFixed(2)}°`}
                        </p>
                        <div class="workflow-actions">
                          <button
                            class="secondary"
                            onClick={() =>
                              attempt(() =>
                                preparePlan(
                                  filmRockingPlan(
                                    sample(),
                                    destination(),
                                    workflowSelectedFilmAngle(),
                                  ),
                                ),
                              )
                            }
                          >
                            膜位置へ移動 & ωセット
                          </button>
                        </div>
                      </li>
                    </ol>
                  </div>
                )}
                {panel() === "command" && (
                  <form
                    class="form-stack inner"
                    onSubmit={(e) => {
                      e.preventDefault();
                      attempt(runCommand);
                    }}
                  >
                    <label>
                      模擬コマンド
                      <input
                        aria-label="模擬コマンド"
                        placeholder="mv omega 10 tth 20"
                        value={command()}
                        onInput={(e) => setCommand(e.currentTarget.value)}
                      />
                    </label>
                    <button class="secondary">実行</button>
                    <output>{message()}</output>
                    <p class="hint">wa · ct · mv · mvr · ascan 軸 開始 終了 点数</p>
                  </form>
                )}
              </fieldset>
            </section>
            <section class="card session">
              <h2>セッション</h2>
              <div class="flex gap-2">
                <button disabled={busy() || moving()} onClick={() => attempt(saveSession)}>
                  保存 ↓
                </button>
                <button disabled={busy()} onClick={() => importFile.click()}>
                  読込 ↑
                </button>
              </div>
              <input
                ref={(el) => {
                  importFile = el;
                }}
                type="file"
                accept=".json"
                hidden
                onChange={async (e) => {
                  const input = e.currentTarget,
                    f = input.files?.[0];
                  input.value = "";
                  if (f) {
                    try {
                      const s = await f.text();
                      attempt(() => loadSession(s));
                    } catch (err) {
                      showError(String(err));
                    }
                  }
                }}
              />
            </section>
          </aside>
          <div class="main-col" data-expanded={expandedPanel() ?? ""}>
            <Instrument
              pose={pose()}
              mount={mount()}
              plan={draftPlan()}
              spectrum={spectrum()}
              pathSpectrum={current().spectrum}
              onMove={(target) => attempt(() => move(target))}
              movingDisabled={busy()}
              train={train()}
              sample={sample()}
              path={current().sample === sample() ? current().data : []}
              pathPlan={current().sample === sample() ? current().plan : undefined}
              view={view()}
              onView={setView}
              expandedPanel={expandedPanel()}
              onToggleExpand={toggleExpandPanel}
              onPlanError={handlePlanError}
            />
            <div class="readouts card">
              {(
                [
                  ["線源アーム", "θs", g().thetaS, "°"],
                  ["受光アーム", "θd", g().thetaD, "°"],
                  ["入射角", "α", g().alpha, "°"],
                  ["出射角", "β", g().beta, "°"],
                  ["面内成分", "Q∥", g().qParallel, "Å⁻¹"],
                  ["法線成分", "Q⊥", g().q[2], "Å⁻¹"],
                ] as const
              ).map(([name, sym, n, u]) => (
                <div>
                  <span>
                    {name} <b>{sym}</b>
                  </span>
                  <strong>
                    {format(n)}
                    <small>{u}</small>
                  </strong>
                </div>
              ))}
            </div>
            <section class="card scan-panel">
              <div class="panel-title flex items-center justify-between gap-2">
                <h2>スキャン設定</h2>
                <span class="minor">現在位置を基準に走査</span>
              </div>
              <MeasurementSettings
                plan={draftPlan()}
                pose={controlPose()}
                busy={busy()}
                onMode={(mode) => attempt(() => chooseMode(mode))}
                onChange={setPlan}
              />
              <div class="scan-actions flex flex-wrap items-center justify-between gap-2">
                <div class="scan-action-options">
                  <label class="speed">
                    再生速度{" "}
                    <select
                      aria-label="再生速度"
                      value={speed()}
                      onChange={(e) => setSpeed(+e.currentTarget.value)}
                    >
                      {[1, 16, 120, 600].map((n) => (
                        <option value={n}>{n}×</option>
                      ))}
                    </select>
                  </label>
                  <label class="return-toggle" title="測定終了後に開始前の姿勢へ自動で戻します">
                    <input
                      type="checkbox"
                      aria-label="測定後に元位置へ戻す"
                      checked={returnToStart()}
                      onChange={(e) => setReturnToStart(e.currentTarget.checked)}
                    />
                    元位置へ戻す
                  </label>
                  <label class="return-toggle" title="露光時間に応じたポアソン統計ノイズを付加します">
                    <input
                      type="checkbox"
                      aria-label="測定ノイズ（ポアソン統計）"
                      checked={countingNoise()}
                      onChange={(e) => setCountingNoise(e.currentTarget.checked)}
                    />
                    ノイズ
                  </label>
                </div>
                {busy() ? (
                  <button class="primary" onClick={() => halt()}>
                    ■　停止
                  </button>
                ) : (
                  <button class="primary" onClick={() => attempt(() => startScan())}>
                    ▶　スキャン実行
                  </button>
                )}
              </div>
            </section>
            <div class="results-group">
              <Profile
                scan={current()}
                scans={scans()}
                scanIndex={scanIndex()}
                selected={selected()}
                choose={selectPoint}
                selectScan={(i) => {
                  if (!busy()) chooseScan(i);
                }}
                expanded={expandedPanel() === "profile"}
                onToggleExpand={() => toggleExpandPanel("profile")}
              />
              <div class="history flex flex-wrap items-center justify-between gap-3">
                <label>
                  測定履歴{" "}
                  <select
                    disabled={busy()}
                    value={scanIndex()}
                    onChange={(e) => chooseScan(+e.currentTarget.value)}
                  >
                    {scans().map((s, i) => (
                      <option value={i}>
                        {i + 1} · {modes[s.plan.mode].name}
                        {strainLabel(s.sample) ? ` (${strainLabel(s.sample)})` : ""} ·{" "}
                        {s.data.length} 点{s.complete ? "" : "（途中）"}
                      </option>
                    ))}
                  </select>
                </label>
                <div class="history-actions">
                  <button
                    type="button"
                    aria-label="選択中の履歴を削除"
                    title="現在選択中の履歴を削除"
                    disabled={busy() || (scans().length <= 1 && !current().data.length)}
                    onClick={() => {
                      const list = scans();
                      const idx = scanIndex();
                      if (list.length > 1) {
                        const next = list.filter((_, j) => j !== idx);
                        const nextIdx = Math.min(idx, next.length - 1);
                        setScans(next);
                        setScanIndex(nextIdx);
                        setSelected(-1);
                      } else {
                        setScans([{ ...current(), data: [], complete: true }]);
                        setScanIndex(0);
                        setSelected(-1);
                      }
                    }}
                  >
                    削除
                  </button>
                  <button
                    type="button"
                    aria-label="履歴をすべて消去"
                    title="履歴をすべて消去"
                    disabled={busy() || (scans().length <= 1 && !current().data.length)}
                    onClick={() => {
                      setScans([{ ...current(), data: [], complete: true }]);
                      setScanIndex(0);
                      setSelected(-1);
                    }}
                  >
                    全消去
                  </button>
                  <button
                    disabled={!current().data.length}
                    onClick={() =>
                      saveFile("smartlab-scan.csv", csv(current()), "text/csv;charset=utf-8")
                    }
                  >
                    CSV 出力 ↓
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>
      {editing() && (
        <StackEditor
          initial={editing()!}
          onApply={(stack) => {
            chooseSample(stack);
            setEditing(undefined);
          }}
          onCancel={() => setEditing(undefined)}
        />
      )}
      <dialog
        ref={(el) => {
          dialog = el;
        }}
      >
        <div class="panel-title flex justify-between items-center">
          <h2>モデルと資料</h2>
          <button aria-label="閉じる" onClick={() => dialog.close()}>
            閉じる ×
          </button>
        </div>
        <article>
          <h3>ゴニオと走査</h3>
          <p>
            水平試料を基準に、線源は θs = ω、受光アームは θd = 2θ − ω で動きます。面内軸 2θχ
            は受光アームに載ります。2θ = ω にすると受光軌道が水平になります。面内連動では Δφ = Δ2θχ
            / 2 です。試料高さ Z の既定半割り位置は 1.000 mm です。逆格子マップの Live
            モードでは、3D 逆格子点を保持したまま試料の回転（φ・χ・Rx・Ry）に連動して回転させ、光学面に乗っているピークのみを表示します。試料基準の
            Qx–Qz / Qx–Qy マップでも各断面に乗っている反射のみを表示します。
          </p>
          <h3>薄膜用ステージ</h3>
          <p>
            指定の SmartLab_ASC6_v3.blend をベースに、χΦZ ゴニオ、RxRy
            あおりステージ、面内受光ゴニオを追加した模式模型です。軸範囲と干渉余裕は実機未校正です。
          </p>
          <h3>計算条件</h3>
          <p>
            Cu Kα₁ は 1.540593 Å、Kα₂ は 1.544427 Å。二重線は強度比 2:1、Q と HKL は Kα₁
            基準です。回折は運動学的モデル、反射率は Parratt 法、計数は相対的な模擬 cps です。
          </p>
          <h3>薄膜スタックと CIF・格子歪み緩和</h3>
          <p>
            各層の面法線を (hkl)、面内の入射方向を [uvw] で指定します。CIF
            の占有率と等方性変位を含む構造因子から層ごとの回折強度を求め、層間は非干渉和で合成します。
            二軸格子歪み・緩和モデルでは、基板との面内ミスマッチ ε₀ と緩和率 R（0–100%）から面内歪み
            ε∥ = (1 − R)ε₀ とポアソン弾性による面外歪み ε⊥ = −(2ν/(1 − ν))ε∥
            を計算し、緩和の進行に応じた転位モザイク広がり（ω 方向）とラウエフリンジ減衰を反映します。
            プリセット「PbTiO₃ / SrTiO₃ (001)」では PbTiO₃ の擬立方晶等価体積基準（a_pc = 3.982 Å,
            ν = 0.30）と SrTiO₃（3.905 Å）を用い、RSM (103) の完全歪み線から完全緩和線への移動を再現します。
          </p>
          <h3>同一層内の配向ドメイン</h3>
          <p>
            1つの層に最大 8 個の配向ドメイン（面法線 (hkl)・入射方向 [uvw]・体積分率・任意の面内回転とあおり）を設定できます。
            ドメイン間は運動学的な非干渉和で、各ドメインの強度は正規化した体積分率に比例します。90° 面内回転ドメインや
            ペロブスカイト向けの c/a ドメイン（正方晶では双晶傾角 ±(2·arctan(c/a) − 90°) の a1±・a2± を自動設定）をワンクリックで追加できます。
            プリセット「PbTiO₃ / SrTiO₃ (001) c/a ドメイン共存」では正方晶 PbTiO₃（P4mm: a = 3.899 Å, c = 4.153 Å）の c / a1± / a2±
            共存（双晶傾角 ±3.61°）を収録し、Qx–Qz マップで c (002) と a1± (200) の分離を確認できます。逆格子マップではドメインごとに色分けし、表示相トグルで個別に表示・非表示を切り替えられます。
          </p>
          <h3>WebMCP（AI エージェント連携）</h3>
          <p>
            W3C WebMCP（<code>document.modelContext</code>）対応ブラウザでは、装置状態取得・反射一覧・
            軸移動・反射位置移動・スキャン設定／実行・結果取得・模擬コマンドの 10 ツールを自動登録します。
            登録中はデスクトップ幅のヘッダーに <code>WebMCP</code> バッジが表示されます。
          </p>
          <h3>参照資料</h3>
          <details>
            <summary>CIF・散乱因子の出典とライセンス</summary>
            <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>
              {cifNotice}
            </pre>
          </details>
          <details>
            <summary>フォントの出典とライセンス</summary>
            <pre style={{ "white-space": "pre-wrap", "overflow-wrap": "anywhere" }}>
              {notoNotice + "\n\n" + hindNotice}
            </pre>
          </details>
          <ul>
            <li>
              SmartLab
              取扱説明書「ゴニオメーター」「χφZアタッチメントプラットフォーム」「RxRyアタッチメントヘッド」
            </li>
            <li>
              同取扱説明書の光学系配置図（pp. 13, 15）、入射・受光スリットの組図（pp. 37–39, 50–51,
              55–57）、検出器アダプターと検出窓（pp. 70, 79–80）
            </li>
            <li>SmartLab Studio II インプレーン測定 操作手順（2020年2月）pp. 2–3, 8, 15–16</li>
            <li>
              SmartLab Studio II XRD Measurement プラグイン ユーザーマニュアル pp. 21,
              32–35（0D走査・測定条件）
            </li>
            <li>SmartLab XE 薄膜モデル「装置構成」p. 3、⑦–⑨の受光側配置</li>
            <li>SmartLab + HyPix-3000/3000HE System, pp. 9–12、受光側の接続箱と配線</li>
            <li>リガクジャーナル 40(1)「薄膜X線測定法 第4回 In-plane測定」図9・11</li>
          </ul>
        </article>
      </dialog>
    </>
  );
}
