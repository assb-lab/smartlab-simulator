import {
  alignedMount,
  axes,
  coupledPose,
  geometry,
  K_ALPHA1,
  K_ALPHA2,
  validatePose,
  type Axis,
  type CoupledAxis,
  type Pose,
  type SampleMount,
} from "./geometry.ts";
import { type Reflection, type Sample } from "./crystal.ts";
import { intensity, type Spectrum } from "./intensity.ts";
import {
  accessibleReflections,
  braggTwoTheta,
  coplanarBlind,
  identifyPeak,
  isOnSampleSection,
  resolveReflectionPose,
  type ReflectionMoveMode,
} from "./reciprocal.ts";
import {
  csv,
  detectorDistanceMm,
  detectorWindowDeg,
  HYPIX_1D_MAX_WINDOW,
  HYPIX_1D_MIN_WINDOW,
  HYPIX_2D_DISTANCES,
  is1DAcquisition,
  is1DOmegaRsm,
  is2DRsm,
  isRsmMode,
  modes,
  mountedTrain,
  opticalTrains,
  peakWidth,
  planSummary,
  preset,
  rsm2DBroadening,
  rsmScanKind,
  rsmScans,
  rsmStepBounds,
  scanPoseAt,
  supports1D,
  supports1DSingle,
  supports2D,
  switchAcquisition,
  switchRsmScan,
  type Mode,
  type Plan,
  type RsmScan,
  type Scan,
} from "./scans.ts";
import {
  domainLabel,
  layerStrainMetrics,
  phaseName,
  sampleName,
  samplePhases,
  type LayerStrain,
} from "./stack.ts";
import { halfCutZ, unalignedMount, unalignedStartPose } from "./workflow.ts";
import type { View } from "./Instrument";

/** W3C WebMCP ToolAnnotations dictionary. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
  debugging?: boolean;
}

/** W3C WebMCP ToolExecuteCallbackOptions dictionary. */
export interface ToolExecuteCallbackOptions {
  signal: AbortSignal;
}

/** W3C WebMCP ModelContextTool dictionary. */
export interface ModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  execute: (
    input: Record<string, unknown>,
    options?: ToolExecuteCallbackOptions,
  ) => unknown | Promise<unknown>;
}

/** W3C WebMCP ModelContextRegisterToolOptions dictionary. */
export interface ModelContextRegisterToolOptions {
  exposedTo?: string[];
  signal?: AbortSignal;
}

/** W3C WebMCP ModelContext interface (document.modelContext, with legacy navigator.modelContext fallback). */
export interface ModelContext {
  registerTool: (
    tool: ModelContextTool,
    options?: ModelContextRegisterToolOptions,
  ) => Promise<void> | void;
  unregisterTool?: (name: string) => void;
}

declare global {
  interface Document {
    modelContext?: ModelContext;
  }
  interface Navigator {
    modelContext?: ModelContext;
  }
}

export function getModelContext(): ModelContext | undefined {
  if (typeof document !== "undefined" && document.modelContext) return document.modelContext;
  if (typeof navigator !== "undefined" && navigator.modelContext) return navigator.modelContext;
  return undefined;
}

export interface WebMcpBridge {
  getState: () => {
    sample: Sample;
    spectrum: Spectrum;
    mount: SampleMount;
    pose: Pose;
    destination: Pose;
    plan: Plan;
    scans: Scan[];
    scanIndex: number;
    busy: boolean;
    moving: boolean;
    returnToStart: boolean;
    countingNoise?: boolean;
    speed: number;
    view: View;
  };
  setSample: (sample: "film" | "silicon" | "pto" | "ptoCa") => void;
  setStrain?: (patch: Partial<LayerStrain>) => void;
  setSpectrum: (spectrum: Spectrum) => void;
  setMount: (mount: SampleMount, moveTo?: Pose) => Promise<void>;
  setReturnToStart: (enabled: boolean) => void;
  setCountingNoise?: (enabled: boolean) => void;
  setPlaybackSpeed: (speed: number) => void;
  setView: (view: View) => void;
  setPlan: (plan: Plan) => void;
  moveTo: (target: Pose, options?: { instant?: boolean; signal?: AbortSignal }) => Promise<Pose>;
  runScan: (
    plan: Plan,
    options?: { instant?: boolean; playbackSpeed?: number; signal?: AbortSignal },
  ) => Promise<{ scanIndex: number; scan: Scan }>;
  halt: () => void;
  runCommand: (command: string) => { message: string; pose: Pose };
}

const AXIS_KEYS = Object.keys(axes) as Axis[];
const MODE_KEYS = Object.keys(modes) as Mode[];
const RSM_SCAN_KEYS = Object.keys(rsmScans) as RsmScan[];
const IN_PLANE_RSM_SCAN_KEYS = [
  "phiStepTwoThetaChiPhi",
  "phiStepTwoThetaChi",
  "twoThetaChiStepPhi",
  "twoThetaChiPhiStepPhi",
] as const;
const OUT_OF_PLANE_RSM_SCAN_KEYS = [
  "omegaStepTwoTheta",
  "omegaStepTwoThetaOmega",
  "twoThetaStepOmega",
  "twoThetaOmegaStepOmega",
  "chiStepTwoThetaOmega",
] as const;
const ACQUISITION_KEYS = ["continuous", "step", "1d", "1d-single", "2d"] as const;
const COUPLED_KEYS = ["twoThetaTheta", "twoThetaOmega", "twoThetaChiPhi"] as const;
const VIEW_KEYS = ["goniometer", "instrument", "sample", "optics", "reciprocal"] as const;

const CONFIGURE_SCAN_PROPERTIES = {
  mode: { type: "string", enum: [...MODE_KEYS] },
  acquisition: { type: "string", enum: [...ACQUISITION_KEYS] },
  rsmScan: { type: "string", enum: [...RSM_SCAN_KEYS] },
  axis: { type: "string", enum: [...AXIS_KEYS], description: "Axis for 'single' mode." },
  range: { type: "string", enum: ["absolute", "relative"] },
  start: { type: "number" },
  end: { type: "number" },
  step: { type: "number" },
  stepRange: { type: "string", enum: ["absolute", "relative"] },
  stepStart: { type: "number" },
  stepEnd: { type: "number" },
  rows: { type: "integer" },
  speed: { type: "number" },
  dwell: { type: "number" },
  slit: { type: "number" },
  detectorWindow: {
    type: "number",
    minimum: HYPIX_1D_MIN_WINDOW,
    maximum: HYPIX_1D_MAX_WINDOW,
  },
  detectorDistance: { type: "number", enum: [...HYPIX_2D_DISTANCES] },
  moveToPresetBase: {
    type: "boolean",
    description:
      "When switching mode, also move the goniometer to the mode's default preset pose (default: false — preserves current pose so you can configure a scan around a previously targeted reflection; set true when switching to modes like in-plane that expect a grazing starting pose).",
  },
  instant: { type: "boolean", description: "Move immediately if moveToPresetBase is true." },
} as const;
const CONFIGURE_SCAN_ALLOWED_KEYS = new Set<string>(Object.keys(CONFIGURE_SCAN_PROPERTIES));

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label = "入力",
) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw Error(`${label}に未知のパラメータ "${key}" が含まれています。`);
    }
  }
}

function abortError(signal?: AbortSignal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException("Tool execution was aborted.", "AbortError");
}

function checkNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

function readFiniteNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v))
    throw Error(`パラメータ "${key}" には有限数を指定してください。`);
  return v;
}

function readBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw Error(`パラメータ "${key}" には真偽値を指定してください。`);
  return v;
}

function readEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v))
    throw Error(`パラメータ "${key}" は ${allowed.join(" / ")} のいずれかを指定してください。`);
  return v as T;
}

const DOMAIN_INPUT_SCHEMA = {
  type: ["string", "integer"],
  description:
    "Optional orientation domain of a multi-domain layer: its label (e.g. 'c', 'a1', 'D2') or 0-based index.",
} as const;

function readDomain(obj: Record<string, unknown>): string | number | undefined {
  const v = obj.domain;
  if (v === undefined) return undefined;
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v;
  throw Error('パラメータ "domain" にはドメインのラベル文字列または 0 以上の整数インデックスを指定してください。');
}

function matchesDomain(r: Reflection, domain: string | number | undefined) {
  if (domain === undefined) return true;
  const index = r.domain ?? 0;
  return typeof domain === "number" ? index === domain : (r.domainLabel ?? "D1") === domain;
}

function domainFields(r: Reflection) {
  return r.domain === undefined
    ? {}
    : { domain: r.domain, domainLabel: r.domainLabel, domainFraction: r.domainFraction };
}

function validatePlanCorners(plan: Plan) {
  const s = planSummary(plan);
  if (is1DOmegaRsm(plan) || is2DRsm(plan)) {
    const half = s.bandSpan / 2;
    const bands = s.bands > 1 ? [0, s.bands - 1] : [0];
    for (const band of bands)
      for (const x of [s.start, s.end]) {
        scanPoseAt(plan, x, band, -half);
        scanPoseAt(plan, x, band, 0);
        scanPoseAt(plan, x, band, half);
      }
  } else {
    for (const row of [0, s.rows - 1]) {
      scanPoseAt(plan, s.start, row);
      scanPoseAt(plan, s.end, row);
    }
  }
  return s;
}

function summarizeScanPeaks(scan: Scan, maxPeaks = 8) {
  const data = scan.data;
  if (!data.length) return [];
  const broadening = rsm2DBroadening(scan.plan);
  const candidates: {
    index: number;
    x: number;
    rate: number;
    q: [number, number, number];
    pose: Pose;
    identified?: ReturnType<typeof identifyPeak>;
  }[] = [];
  if (isRsmMode(scan.plan.mode)) {
    const sorted = data
      .map((pt, index) => ({ pt, index }))
      .sort((a, b) => b.pt.rate - a.pt.rate);
    for (const { pt, index } of sorted) {
      if (pt.rate < 25) break;
      const tooClose = candidates.some(
        (c) => Math.hypot(c.q[0] - pt.q[0], c.q[1] - pt.q[1], c.q[2] - pt.q[2]) < 0.08,
      );
      if (tooClose) continue;
      candidates.push({
        index,
        x: pt.x,
        rate: pt.rate,
        q: pt.q,
        pose: pt.pose,
        identified: identifyPeak(pt, scan.sample, scan.spectrum, broadening),
      });
      if (candidates.length >= maxPeaks) break;
    }
  } else {
    for (let i = 0; i < data.length; i++) {
      const r = data[i].rate;
      if (r < 25) continue;
      const left = i > 0 ? data[i - 1].rate : -Infinity;
      const right = i + 1 < data.length ? data[i + 1].rate : -Infinity;
      if (r >= left && r > right) {
        candidates.push({
          index: i,
          x: data[i].x,
          rate: r,
          q: data[i].q,
          pose: data[i].pose,
          identified: identifyPeak(data[i], scan.sample, scan.spectrum),
        });
      }
    }
    candidates.sort((a, b) => b.rate - a.rate);
  }
  return candidates.slice(0, maxPeaks).map((c) => ({
    pointIndex: c.index,
    x: c.x,
    rateCps: c.rate,
    q: c.q,
    ...(c.identified
      ? {
          phase: c.identified.reflection.phase,
          phaseLabel: phaseName(scan.sample, c.identified.reflection.phase),
          hkl: c.identified.reflection.hkl,
          ...domainFields(c.identified.reflection),
          line: c.identified.line,
          dAngstrom: c.identified.d,
          twoThetaB: c.identified.twoThetaB,
        }
      : {}),
  }));
}

function serializePlan(plan: Plan) {
  const train = mountedTrain(plan.optics);
  let summary: ReturnType<typeof planSummary> | undefined;
  let error = "";
  try {
    summary = validatePlanCorners(plan);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return {
    mode: plan.mode,
    modeLabel: modes[plan.mode].label,
    modeName: modes[plan.mode].name,
    axis: plan.axis,
    acquisition: plan.acquisition,
    rsmScan: isRsmMode(plan.mode) ? rsmScanKind(plan) : undefined,
    range: plan.range,
    start: plan.start,
    end: plan.end,
    step: plan.step ?? Math.abs(plan.end - plan.start) / Math.max(1, plan.points - 1),
    points: plan.points,
    ...(isRsmMode(plan.mode)
      ? {
          stepAxis: rsmStepBounds(plan).axis,
          stepRange: rsmStepBounds(plan).mode,
          stepStart: rsmStepBounds(plan).rawStart,
          stepEnd: rsmStepBounds(plan).rawEnd,
          rows: plan.rows,
        }
      : {}),
    speed: plan.speed,
    dwell: plan.dwell,
    slit: plan.slit,
    ...(is1DAcquisition(plan.acquisition) ? { detectorWindow: detectorWindowDeg(plan) } : {}),
    ...(is2DRsm(plan) ? { detectorDistance: detectorDistanceMm(plan) } : {}),
    optics: { train, ...opticalTrains[train] },
    summary,
    ...(error ? { error } : {}),
  };
}

function buildConfiguredPlan(
  currentPlan: Plan,
  sample: Sample,
  pose: Pose,
  input: Record<string, unknown>,
): Plan {
  assertAllowedKeys(input, CONFIGURE_SCAN_ALLOWED_KEYS, "スキャン設定");
  let next: Plan = { ...currentPlan, base: pose };
  const mode = readEnum(input, "mode", MODE_KEYS);
  if (mode && mode !== next.mode) {
    next = preset(mode, sample, pose, next.optics);
    if (!readBoolean(input, "moveToPresetBase")) {
      next = { ...next, base: pose };
    }
  }
  const acquisition = readEnum(input, "acquisition", ACQUISITION_KEYS);
  if (acquisition) {
    if (
      (acquisition === "1d" && !supports1D(next.mode)) ||
      (acquisition === "1d-single" && !supports1DSingle(next.mode)) ||
      (acquisition === "2d" && !supports2D(next.mode))
    ) {
      throw Error(`モード "${next.mode}" ではスキャンモード "${acquisition}" は使用できません。`);
    }
    if (acquisition !== next.acquisition) {
      next = switchAcquisition(next, acquisition, next.base);
    }
  }
  const rsmScan = readEnum(input, "rsmScan", RSM_SCAN_KEYS);
  if (rsmScan) {
    if (!isRsmMode(next.mode)) {
      throw Error("rsmScan は rsm / inplaneRsm モードでのみ指定できます。");
    }
    if (
      next.mode === "inplaneRsm" &&
      !(IN_PLANE_RSM_SCAN_KEYS as readonly string[]).includes(rsmScan)
    ) {
      throw Error(`inplaneRsm モードでは rsmScan "${rsmScan}" は使用できません。`);
    }
    if (
      next.mode === "rsm" &&
      !(OUT_OF_PLANE_RSM_SCAN_KEYS as readonly string[]).includes(rsmScan)
    ) {
      throw Error(`rsm モードでは面内用の rsmScan "${rsmScan}" は使用できません。`);
    }
    if (next.acquisition === "2d" && rsmScan !== "chiStepTwoThetaOmega") {
      throw Error('2D 広域 RSM では rsmScan は "chiStepTwoThetaOmega" のみ使用できます。');
    }
    if (next.acquisition === "1d-single" && rsmScan !== "twoThetaStepOmega") {
      throw Error('1D シングル露光 RSM では rsmScan は "twoThetaStepOmega" のみ使用できます。');
    }
    if (
      next.acquisition === "1d" &&
      (rsmScan === "omegaStepTwoThetaOmega" || rsmScan === "twoThetaOmegaStepOmega")
    ) {
      throw Error(`1D RSM では連動方式 "${rsmScan}" は使用できません（0D で指定してください）。`);
    }
    next = switchRsmScan(next, rsmScan, next.base);
  }
  const axis = readEnum(input, "axis", AXIS_KEYS);
  if (axis) {
    if (next.mode !== "single") {
      throw Error('axis は "single"（任意軸）モードでのみ指定できます。');
    }
    next = { ...next, axis };
  }
  const prevStep =
    next.step ?? Math.abs(next.end - next.start) / Math.max(1, next.points - 1);
  const range = readEnum(input, "range", ["absolute", "relative"] as const);
  const start = readFiniteNumber(input, "start");
  const end = readFiniteNumber(input, "end");
  const step = readFiniteNumber(input, "step");
  if (range && range !== next.range) {
    const offset = next.base[next.axis] * (range === "relative" ? -1 : 1);
    next = {
      ...next,
      range,
      start: start ?? Number((next.start + offset).toFixed(4)),
      end: end ?? Number((next.end + offset).toFixed(4)),
    };
  } else if (range) {
    next = { ...next, range };
  }
  if (start !== undefined) next = { ...next, start };
  if (end !== undefined) next = { ...next, end };
  if (step !== undefined) {
    next = { ...next, step };
  } else if (start !== undefined || end !== undefined) {
    // Keep step explicit so points recompute cleanly from the updated span.
    next = { ...next, step: prevStep };
  }
  const stepRange = readEnum(input, "stepRange", ["absolute", "relative"] as const);
  const stepStart = readFiniteNumber(input, "stepStart");
  const stepEnd = readFiniteNumber(input, "stepEnd");
  if (stepRange !== undefined || stepStart !== undefined || stepEnd !== undefined) {
    if (!isRsmMode(next.mode)) {
      throw Error("stepRange / stepStart / stepEnd は rsm / inplaneRsm モードでのみ指定できます。");
    }
    const b = rsmStepBounds(next);
    const targetMode = stepRange ?? b.mode;
    const offset =
      targetMode !== b.mode ? next.base[b.axis] * (targetMode === "relative" ? -1 : 1) : 0;
    const sStart = stepStart ?? Number((b.rawStart + offset).toFixed(4));
    const sEnd = stepEnd ?? Number((b.rawEnd + offset).toFixed(4));
    const half = Math.abs(sEnd - sStart) / 2;
    next = {
      ...next,
      stepRange: targetMode,
      stepStart: sStart,
      stepEnd: sEnd,
      ...(b.axis === "twoTheta" || b.axis === "twoThetaChi"
        ? { twoThetaSpan: half }
        : b.axis === "omega" || b.axis === "phi"
          ? { omegaSpan: half }
          : {}),
    };
  }
  const rows = readFiniteNumber(input, "rows");
  if (rows !== undefined) {
    if (!Number.isInteger(rows) || rows < 1) {
      throw Error("rows には 1 以上の整数を指定してください。");
    }
    next = { ...next, rows };
  }
  const speed = readFiniteNumber(input, "speed");
  if (speed !== undefined) next = { ...next, speed };
  const dwell = readFiniteNumber(input, "dwell");
  if (dwell !== undefined) next = { ...next, dwell };
  const slit = readFiniteNumber(input, "slit");
  if (slit !== undefined) next = { ...next, slit };
  const detectorWindow = readFiniteNumber(input, "detectorWindow");
  if (detectorWindow !== undefined) {
    if (!is1DAcquisition(next.acquisition)) {
      throw Error("detectorWindow は 1D / 1D シングル露光モードでのみ指定できます。");
    }
    next = { ...next, detectorWindow };
  }
  const detectorDistance = readFiniteNumber(input, "detectorDistance");
  if (detectorDistance !== undefined) {
    if (!is2DRsm(next)) {
      throw Error("detectorDistance は 2D 広域 RSM モードでのみ指定できます。");
    }
    next = { ...next, detectorDistance };
  }

  const summary = validatePlanCorners(next);
  return { ...next, points: summary.points, step: summary.step };
}

/** Build the complete list of W3C WebMCP tools exposing the SmartLab diffractometer simulator. */
export function createWebMcpTools(bridge: WebMcpBridge): ModelContextTool[] {
  return [
    {
      name: "smartlab_get_state",
      title: "装置状態の取得",
      description:
        "Read the complete live state of the SmartLab thin-film XRD diffractometer: active sample, X-ray source, mounting tilt/height, mounted optical train, all 8 goniometer axis positions, scattering geometry (θs, θd, α, β, Q), live detector rate (cps), current scan plan & estimate, and recorded scan history count.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: {
        type: "object",
        properties: {
          sample: { type: "string" },
          phases: { type: "array", items: { type: "string" } },
          spectrum: { type: "string", enum: ["ka1", "doublet"] },
          mount: { type: "object" },
          pose: { type: "object" },
          geometry: { type: "object" },
          rateCps: { type: "number" },
          optics: { type: "object" },
          busy: { type: "boolean" },
          moving: { type: "boolean" },
          returnToStart: { type: "boolean" },
          countingNoise: { type: "boolean" },
          playbackSpeed: { type: "number" },
          view: { type: "string" },
          strain: { type: "object" },
          domains: {
            type: "array",
            items: { type: "object" },
            description: "Orientation domains of multi-domain layers (label, (hkl), [uvw], normalized volume fraction, tilts).",
          },
          plan: { type: "object" },
          scanCount: { type: "number" },
          currentScanIndex: { type: "number" },
        },
        required: ["sample", "spectrum", "pose", "geometry", "rateCps", "optics", "busy", "plan"],
      },
      annotations: { readOnlyHint: true },
      execute(input) {
        assertAllowedKeys(input ?? {}, new Set(), "状態取得");
        const st = bridge.getState();
        const g = geometry(st.pose, K_ALPHA1, st.mount);
        const rateCps = intensity(st.pose, st.sample, st.spectrum, st.plan.slit, st.mount);
        const train = mountedTrain(st.plan.optics);
        const strain = layerStrainMetrics(st.sample);
        const domains =
          typeof st.sample === "object"
            ? st.sample.layers
                .filter((l) => l.domains?.length)
                .map((l) => ({
                  layer: l.id,
                  layerName: l.name,
                  domains: l.domains!.map((d, i) => ({ ...d, label: domainLabel(d, i) })),
                }))
            : [];
        return {
          sample: sampleName(st.sample),
          phases: samplePhases(st.sample).map((p) => phaseName(st.sample, p)),
          spectrum: st.spectrum,
          mount: st.mount,
          pose: st.pose,
          geometry: {
            thetaS: g.thetaS,
            thetaD: g.thetaD,
            alpha: g.alpha,
            beta: g.beta,
            scatteringAngle: g.scatteringAngle,
            q: g.q,
            qParallel: g.qParallel,
          },
          rateCps,
          optics: { train, ...opticalTrains[train] },
          busy: st.busy,
          moving: st.moving,
          returnToStart: st.returnToStart,
          countingNoise: Boolean(st.countingNoise),
          playbackSpeed: st.speed,
          view: st.view,
          ...(strain ? { strain } : {}),
          ...(domains.length ? { domains } : {}),
          plan: serializePlan(st.plan),
          scanCount: st.scans.length,
          currentScanIndex: st.scanIndex,
        };
      },
    },

    {
      name: "smartlab_list_reflections",
      title: "回折反射リストの取得",
      description:
        "List Bragg reflections reachable by the modeled SmartLab goniometer for the current sample and wavelength, with (hkl), phase, Q vector (Å⁻¹), d-spacing (Å), Bragg angle 2θB (°), |F(hkl)|², and whether the reflection lies inside the out-of-plane coplanar blind region.",
      inputSchema: {
        type: "object",
        properties: {
          phase: { type: "string", description: "Filter by phase ID (e.g. STO, SRO, LCO, Si)." },
          domain: DOMAIN_INPUT_SCHEMA,
          line: {
            type: "string",
            enum: ["ka1", "ka2"],
            description: "X-ray line for 2θB calculation (default: ka1).",
          },
          plane: {
            type: "string",
            enum: ["all", "xz", "yz", "xy"],
            description: "Optional reciprocal-space section filter (default: all).",
          },
          minTwoTheta: { type: "number", description: "Minimum 2θB in degrees." },
          maxTwoTheta: { type: "number", description: "Maximum 2θB in degrees." },
          limit: {
            type: "number",
            description: "Maximum number of reflections to return, sorted by amplitude descending (default: 30, max: 200).",
          },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          sample: { type: "string" },
          wavelengthAngstrom: { type: "number" },
          totalMatches: { type: "number" },
          reflections: { type: "array", items: { type: "object" } },
        },
        required: ["sample", "wavelengthAngstrom", "totalMatches", "reflections"],
      },
      annotations: { readOnlyHint: true },
      execute(input) {
        assertAllowedKeys(
          input,
          new Set(["phase", "domain", "line", "plane", "minTwoTheta", "maxTwoTheta", "limit"]),
          "反射一覧フィルタ",
        );
        const st = bridge.getState();
        const line = readEnum(input, "line", ["ka1", "ka2"] as const) ?? "ka1";
        const plane = readEnum(input, "plane", ["all", "xz", "yz", "xy"] as const) ?? "all";
        const phaseFilter = typeof input.phase === "string" ? input.phase : undefined;
        const domainFilter = readDomain(input);
        const min2t = readFiniteNumber(input, "minTwoTheta");
        const max2t = readFiniteNumber(input, "maxTwoTheta");
        const limit = Math.min(200, Math.max(1, Math.round(readFiniteNumber(input, "limit") ?? 30)));
        const lambda = line === "ka2" ? K_ALPHA2 : K_ALPHA1;
        const list = accessibleReflections(st.sample, lambda)
          .filter((r) => !phaseFilter || r.phase === phaseFilter || phaseName(st.sample, r.phase) === phaseFilter)
          .filter((r) => matchesDomain(r, domainFilter))
          .filter((r) => plane === "all" || isOnSampleSection(r.q, plane))
          .map((r) => {
            const qLen = Math.hypot(...r.q);
            const twoThetaB = braggTwoTheta(qLen, lambda);
            return {
              phase: r.phase,
              phaseLabel: phaseName(st.sample, r.phase),
              hkl: r.hkl,
              ...domainFields(r),
              q: r.q,
              dAngstrom: (2 * Math.PI) / qLen,
              twoThetaB,
              fSquared: r.fSquared,
              amplitude: r.amplitude,
              coplanarBlind: coplanarBlind(Math.hypot(r.q[0], r.q[1]), Math.max(0, r.q[2]), lambda),
            };
          })
          .filter((r) => (min2t === undefined || (r.twoThetaB ?? -Infinity) >= min2t))
          .filter((r) => (max2t === undefined || (r.twoThetaB ?? Infinity) <= max2t))
          .sort((a, b) => b.amplitude - a.amplitude);
        return {
          sample: sampleName(st.sample),
          wavelengthAngstrom: lambda,
          totalMatches: list.length,
          reflections: list.slice(0, limit),
        };
      },
    },

    {
      name: "smartlab_get_scan_result",
      title: "測定データの解析・取得",
      description:
        "Inspect a recorded scan from the rolling history (up to 12 most recent scans; defaults to the active scan), including peak position, FWHM, identified Bragg reflections (phase, hkl, d, 2θB), Z half-cut height (for Z scans), optional sampled data points (preserving endpoints and strongest peak), and optional full CSV text.",
      inputSchema: {
        type: "object",
        properties: {
          scanIndex: {
            type: "number",
            description: "0-based index into scan history (default: active scan).",
          },
          includePoints: {
            type: "boolean",
            description: "Include sampled data points (downsampled to maxPoints if needed).",
          },
          maxPoints: {
            type: "number",
            description: "Maximum points returned when includePoints is true (default: 200, max: 2000).",
          },
          includeCsv: {
            type: "boolean",
            description: "Include full SmartLab CSV export text.",
          },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          scanIndex: { type: "number" },
          complete: { type: "boolean" },
          pointCount: { type: "number" },
          sample: { type: "string" },
          spectrum: { type: "string" },
          plan: { type: "object" },
          peak: { type: "object" },
          halfCutZ: { type: "number" },
          topPeaks: { type: "array", items: { type: "object" } },
          stride: { type: "number" },
          points: { type: "array", items: { type: "object" } },
          csv: { type: "string" },
        },
        required: ["scanIndex", "complete", "pointCount", "sample", "spectrum", "plan", "topPeaks"],
      },
      annotations: { readOnlyHint: true },
      execute(input) {
        assertAllowedKeys(
          input,
          new Set(["scanIndex", "includePoints", "maxPoints", "includeCsv"]),
          "結果取得条件",
        );
        const st = bridge.getState();
        if (!st.scans.length) throw Error("測定履歴が空です。");
        const idx = readFiniteNumber(input, "scanIndex") ?? st.scanIndex;
        if (!Number.isInteger(idx) || idx < 0 || idx >= st.scans.length)
          throw Error(`scanIndex は 0 ～ ${st.scans.length - 1} の整数で指定してください。`);
        const sc = st.scans[idx];
        const peak = isRsmMode(sc.plan.mode) ? undefined : peakWidth(sc.data);
        const zHalf = sc.plan.axis === "z" ? halfCutZ(sc.data) : undefined;
        const includePoints = readBoolean(input, "includePoints") ?? false;
        const maxPoints = Math.min(2000, Math.max(1, Math.round(readFiniteNumber(input, "maxPoints") ?? 200)));
        const includeCsv = readBoolean(input, "includeCsv") ?? false;
        let stride: number | undefined;
        let points: { x: number; row: number; q: [number, number, number]; rateCps: number }[] | undefined;
        if (includePoints && sc.data.length) {
          stride = Math.max(1, Math.ceil(sc.data.length / maxPoints));
          const indices = new Set<number>();
          for (let i = 0; i < sc.data.length; i += stride) indices.add(i);
          if (sc.data.length > 1) indices.add(sc.data.length - 1);
          // Preserve the strongest peak index so sharp Bragg peaks are never dropped by striding.
          let peakIdx = 0;
          for (let i = 1; i < sc.data.length; i++) {
            if (sc.data[i].rate > sc.data[peakIdx].rate) peakIdx = i;
          }
          indices.add(peakIdx);
          const sortedIndices = [...indices].sort((a, b) => a - b);
          while (sortedIndices.length > maxPoints) {
            const dropPos = sortedIndices.findIndex(
              (idxVal, pos) => pos > 0 && pos < sortedIndices.length - 1 && idxVal !== peakIdx,
            );
            if (dropPos < 0) sortedIndices.pop();
            else sortedIndices.splice(dropPos, 1);
          }
          points = sortedIndices.map((i) => {
            const p = sc.data[i];
            return { x: p.x, row: p.row, q: p.q, rateCps: p.rate };
          });
        }
        return {
          scanIndex: idx,
          complete: sc.complete,
          pointCount: sc.data.length,
          sample: sampleName(sc.sample),
          spectrum: sc.spectrum,
          plan: serializePlan(sc.plan),
          ...(peak ? { peak } : {}),
          ...(zHalf !== undefined ? { halfCutZ: zHalf } : {}),
          topPeaks: summarizeScanPeaks(sc),
          ...(stride !== undefined ? { stride } : {}),
          ...(points ? { points } : {}),
          ...(includeCsv ? { csv: csv(sc) } : {}),
        };
      },
    },

    {
      name: "smartlab_set_sample_and_source",
      title: "試料・線源・マウント・表示設定の変更",
      description:
        "Configure the specimen preset ('film' = LCO/SRO/STO thin film, 'pto' = PbTiO₃/SrTiO₃ (001) biaxial strain & relaxation model, 'ptoCa' = tetragonal PbTiO₃/SrTiO₃ (001) c/a1/a2 polydomain coexistence, 'silicon' = Si (100) wafer), lattice relaxation parameters (relaxation 0..1, poisson 0..0.49, mosaicMaxDeg 0..5), X-ray source ('ka1' = monochromated Cu Kα₁, 'doublet' = Cu Kα₁+Kα₂), specimen mount ('aligned', 'unaligned', or custom z/rx/ry/miscutY), post-scan return-to-start toggle, playback speed, or 3D camera view.",
      inputSchema: {
        type: "object",
        properties: {
          sample: { type: "string", enum: ["film", "pto", "ptoCa", "silicon"] },
          relaxation: {
            type: "number",
            minimum: 0,
            maximum: 1,
            description: "Lattice relaxation degree R (0 = fully coherent to substrate, 1 = fully relaxed bulk).",
          },
          gradient: {
            type: "number",
            minimum: 0,
            maximum: 1,
            description:
              "Depth-graded relaxation spread (0 = uniform, 1 = graded continuously from R_interface=0 to R_surface=R, creating a diagonal RSM relaxation streak).",
          },
          poisson: {
            type: "number",
            minimum: 0,
            maximum: 0.49,
            description: "Poisson's ratio ν for biaxial out-of-plane coupling.",
          },
          mosaicMaxDeg: {
            type: "number",
            minimum: 0,
            maximum: 5,
            description: "Maximum transverse mosaic broadening FWHM (deg) at R = 1.",
          },
          spectrum: { type: "string", enum: ["ka1", "doublet"] },
          mountPreset: {
            type: "string",
            enum: ["aligned", "unaligned"],
            description: "'unaligned' loads a realistic offset specimen at Z=0.7 mm for half-cut and tilt alignment.",
          },
          mount: {
            type: "object",
            properties: {
              z: { type: "number" },
              rx: { type: "number" },
              ry: { type: "number" },
              miscutY: { type: "number" },
            },
          },
          returnToStart: {
            type: "boolean",
            description: "Return goniometer to the scan's starting pose automatically after scan completion.",
          },
          countingNoise: {
            type: "boolean",
            description: "Add realistic Poisson photon-counting shot noise to simulated scan intensities (default: true).",
          },
          playbackSpeed: { type: "number", enum: [1, 16, 120, 600] },
          view: { type: "string", enum: [...VIEW_KEYS] },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          sample: { type: "string" },
          spectrum: { type: "string" },
          mount: { type: "object" },
          pose: { type: "object" },
          returnToStart: { type: "boolean" },
          countingNoise: { type: "boolean" },
          view: { type: "string" },
          strain: { type: "object" },
        },
        required: ["sample", "spectrum", "mount", "pose"],
      },
      annotations: { readOnlyHint: false },
      async execute(input, options) {
        checkNotAborted(options?.signal);
        assertAllowedKeys(
          input,
          new Set([
            "sample",
            "relaxation",
            "gradient",
            "poisson",
            "mosaicMaxDeg",
            "spectrum",
            "mountPreset",
            "mount",
            "returnToStart",
            "countingNoise",
            "playbackSpeed",
            "view",
          ]),
          "試料・線源設定",
        );
        const initial = bridge.getState();
        if (initial.busy) throw Error("走査中は条件を変更できません。先に停止してください。");
        // Validate every argument before mutating any state so partial failures cannot occur.
        const sampleChoice = readEnum(input, "sample", ["film", "pto", "ptoCa", "silicon"] as const);
        const relaxation = readFiniteNumber(input, "relaxation");
        const gradient = readFiniteNumber(input, "gradient");
        const poisson = readFiniteNumber(input, "poisson");
        const mosaicMaxDeg = readFiniteNumber(input, "mosaicMaxDeg");
        if (relaxation !== undefined && (relaxation < 0 || relaxation > 1))
          throw Error("relaxation は 0 ～ 1 の範囲で指定してください。");
        if (gradient !== undefined && (gradient < 0 || gradient > 1))
          throw Error("gradient は 0 ～ 1 の範囲で指定してください。");
        if (poisson !== undefined && (poisson < 0 || poisson > 0.49))
          throw Error("poisson は 0 ～ 0.49 の範囲で指定してください。");
        if (mosaicMaxDeg !== undefined && (mosaicMaxDeg < 0 || mosaicMaxDeg > 5))
          throw Error("mosaicMaxDeg は 0 ～ 5° の範囲で指定してください。");
        const hasStrainPatch =
          relaxation !== undefined ||
          gradient !== undefined ||
          poisson !== undefined ||
          mosaicMaxDeg !== undefined;
        const willHaveStrain =
          sampleChoice === "pto"
            ? true
            : sampleChoice === "film" || sampleChoice === "silicon" || sampleChoice === "ptoCa"
              ? false
              : layerStrainMetrics(initial.sample) !== undefined;
        if (hasStrainPatch && (!willHaveStrain || !bridge.setStrain)) {
          throw Error("格子歪み・緩和パラメータは歪み設定のある試料（例: sample='pto'）でのみ変更できます。");
        }
        const spectrumChoice = readEnum(input, "spectrum", ["ka1", "doublet"] as const);
        const mountPreset = readEnum(input, "mountPreset", ["aligned", "unaligned"] as const);
        if (mountPreset !== undefined && input.mount !== undefined) {
          throw Error("mountPreset と mount は同時に指定できません。");
        }
        let customMountPatch: Partial<SampleMount> | undefined;
        if (input.mount !== undefined) {
          if (!input.mount || typeof input.mount !== "object" || Array.isArray(input.mount)) {
            throw Error("mount にはオブジェクトを指定してください。");
          }
          const mObj = input.mount as Record<string, unknown>;
          assertAllowedKeys(mObj, new Set(["z", "rx", "ry", "miscutY"]), "mount");
          const z = readFiniteNumber(mObj, "z");
          const rx = readFiniteNumber(mObj, "rx");
          const ry = readFiniteNumber(mObj, "ry");
          const miscutY = readFiniteNumber(mObj, "miscutY");
          if (z !== undefined && (z < -5 || z > 10))
            throw Error("mount.z は -5 ～ 10 mm の範囲で指定してください。");
          for (const [k, v] of [
            ["rx", rx],
            ["ry", ry],
            ["miscutY", miscutY],
          ] as const) {
            if (v !== undefined && (v < -10 || v > 10))
              throw Error(`mount.${k} は -10 ～ 10° の範囲で指定してください。`);
          }
          customMountPatch = {
            ...(z !== undefined ? { z } : {}),
            ...(rx !== undefined ? { rx } : {}),
            ...(ry !== undefined ? { ry } : {}),
            ...(miscutY !== undefined ? { miscutY } : {}),
          };
        }
        const ret = readBoolean(input, "returnToStart");
        const noise = readBoolean(input, "countingNoise");
        const playbackSpeed = readFiniteNumber(input, "playbackSpeed");
        if (playbackSpeed !== undefined && ![1, 16, 120, 600].includes(playbackSpeed)) {
          throw Error("playbackSpeed は 1 / 16 / 120 / 600 のいずれかを指定してください。");
        }
        const view = readEnum(input, "view", VIEW_KEYS);

        // Apply validated mutations. Only reset sample/mount when sample actually changes.
        const alreadySameSample =
          sampleChoice === "pto"
            ? typeof initial.sample === "object" &&
              initial.sample.layers[0]?.id === "PTO" &&
              initial.sample.layers[1]?.id === "STO" &&
              initial.sample.layers.length === 2 &&
              initial.sample.layers[0]?.strain !== undefined
            : sampleChoice === "ptoCa"
              ? typeof initial.sample === "object" &&
                initial.sample.layers[0]?.id === "PTO" &&
                initial.sample.layers[1]?.id === "STO" &&
                initial.sample.layers.length === 2 &&
                (initial.sample.layers[0]?.domains?.length ?? 0) > 1
              : initial.sample === sampleChoice;
        if (sampleChoice && !alreadySameSample) {
          bridge.setSample(sampleChoice);
        }
        if (hasStrainPatch && bridge.setStrain) {
          bridge.setStrain({
            ...(relaxation !== undefined ? { relaxation } : {}),
            ...(gradient !== undefined ? { gradient } : {}),
            ...(poisson !== undefined ? { poisson } : {}),
            ...(mosaicMaxDeg !== undefined ? { mosaicMaxDeg } : {}),
          });
        }
        if (spectrumChoice) bridge.setSpectrum(spectrumChoice);
        if (mountPreset === "aligned") {
          await bridge.setMount(alignedMount);
        } else if (mountPreset === "unaligned") {
          await bridge.setMount(unalignedMount, unalignedStartPose);
        } else if (customMountPatch) {
          const cur = bridge.getState().mount;
          await bridge.setMount({
            z: customMountPatch.z ?? cur.z,
            rx: customMountPatch.rx ?? cur.rx,
            ry: customMountPatch.ry ?? cur.ry,
            miscutY: customMountPatch.miscutY ?? cur.miscutY,
          });
        }
        if (ret !== undefined) bridge.setReturnToStart(ret);
        if (noise !== undefined) bridge.setCountingNoise?.(noise);
        if (playbackSpeed !== undefined) bridge.setPlaybackSpeed(playbackSpeed);
        if (view) bridge.setView(view);
        const st = bridge.getState();
        const strain = layerStrainMetrics(st.sample);
        return {
          sample: sampleName(st.sample),
          spectrum: st.spectrum,
          mount: st.mount,
          pose: st.destination,
          returnToStart: st.returnToStart,
          countingNoise: Boolean(st.countingNoise),
          view: st.view,
          ...(strain ? { strain } : {}),
        };
      },
    },

    {
      name: "smartlab_move_axes",
      title: "ゴニオメータ軸の移動",
      description:
        "Move one or more SmartLab goniometer axes (omega, twoTheta, twoThetaChi, phi, chi, z, rx, ry) or a coupled axis (twoThetaTheta = 2θ/θ, twoThetaOmega = 2θ/ω offset-preserving, twoThetaChiPhi = 2θχ/φ). Supports absolute or relative positioning and validates all motor limits.",
      inputSchema: {
        type: "object",
        properties: {
          axes: {
            type: "object",
            description: "Map of physical axis names to target values (degrees, or mm for z).",
            properties: Object.fromEntries(
              AXIS_KEYS.map((k) => [
                k,
                { type: "number", description: `${axes[k].symbol} (${axes[k].name}, ${axes[k].min}..${axes[k].max} ${axes[k].unit})` },
              ]),
            ),
            additionalProperties: false,
          },
          coupled: {
            type: "object",
            description: "Optional coupled axis move.",
            properties: {
              kind: { type: "string", enum: [...COUPLED_KEYS] },
              value: { type: "number" },
            },
            required: ["kind", "value"],
            additionalProperties: false,
          },
          relative: {
            type: "boolean",
            description: "Treat provided axis values as relative offsets from the current pose (default: false).",
          },
          instant: {
            type: "boolean",
            description: "Jump immediately without 3D motion animation (default: false).",
          },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          pose: { type: "object" },
          geometry: { type: "object" },
          rateCps: { type: "number" },
        },
        required: ["pose", "geometry", "rateCps"],
      },
      annotations: { readOnlyHint: false },
      async execute(input, options) {
        checkNotAborted(options?.signal);
        assertAllowedKeys(input, new Set(["axes", "coupled", "relative", "instant"]), "軸移動");
        const st = bridge.getState();
        if (st.busy) throw Error("走査中は軸を移動できません。先に停止してください。");
        const relative = readBoolean(input, "relative") ?? false;
        const instant = readBoolean(input, "instant") ?? false;
        let target: Pose = { ...st.destination };
        if (input.coupled !== undefined) {
          if (!input.coupled || typeof input.coupled !== "object" || Array.isArray(input.coupled))
            throw Error("coupled にはオブジェクトを指定してください。");
          const cObj = input.coupled as Record<string, unknown>;
          assertAllowedKeys(cObj, new Set(["kind", "value"]), "coupled");
          const kind = readEnum(cObj, "kind", COUPLED_KEYS);
          const value = readFiniteNumber(cObj, "value");
          if (!kind || value === undefined)
            throw Error("coupled には kind と value を指定してください。");
          const primary: Axis = kind === "twoThetaChiPhi" ? "twoThetaChi" : "twoTheta";
          target = coupledPose(kind, (relative ? target[primary] : 0) + value, target);
        }
        if (input.axes !== undefined) {
          if (!input.axes || typeof input.axes !== "object" || Array.isArray(input.axes))
            throw Error("axes にはオブジェクトを指定してください。");
          const aObj = input.axes as Record<string, unknown>;
          for (const [key, raw] of Object.entries(aObj)) {
            if (!(AXIS_KEYS as string[]).includes(key)) throw Error(`未知の軸 "${key}" です。`);
            if (typeof raw !== "number" || !Number.isFinite(raw))
              throw Error(`軸 "${key}" には有限数を指定してください。`);
            const axisKey = key as Axis;
            target[axisKey] = (relative ? target[axisKey] : 0) + raw;
          }
        }
        validatePose(target);
        const arrived = await bridge.moveTo(target, { instant, signal: options?.signal });
        const after = bridge.getState();
        const g = geometry(arrived, K_ALPHA1, after.mount);
        return {
          pose: arrived,
          geometry: {
            thetaS: g.thetaS,
            thetaD: g.thetaD,
            alpha: g.alpha,
            beta: g.beta,
            scatteringAngle: g.scatteringAngle,
            q: g.q,
            qParallel: g.qParallel,
          },
          rateCps: intensity(arrived, after.sample, after.spectrum, after.plan.slit, after.mount),
        };
      },
    },

    {
      name: "smartlab_move_to_reflection",
      title: "指定 hkl 反射位置への移動",
      description:
        "Move the goniometer to satisfy the Bragg condition for a specified crystal phase and (h, k, l) reflection. Preserves current Z/Rx/Ry alignment and compensates mounting offsets. Defaults to out-of-plane coplanar (ω, 2θ) mode with automatic fallback inside the blind region or motor limits.",
      inputSchema: {
        type: "object",
        properties: {
          phase: { type: "string", description: "Phase ID (e.g. STO, SRO, LCO, Si)." },
          hkl: {
            type: "array",
            items: { type: "integer" },
            minItems: 3,
            maxItems: 3,
            description: "Miller indices [h, k, l].",
          },
          domain: DOMAIN_INPUT_SCHEMA,
          mode: {
            type: "string",
            enum: ["coplanar", "bisect"],
            description: "'coplanar' uses ω and 2θ (default for out-of-plane); 'bisect' uses equal-angle 2θχ/φ or χ/φ.",
          },
          line: { type: "string", enum: ["ka1", "ka2"], description: "X-ray line (default: ka1)." },
          instant: { type: "boolean", description: "Jump immediately without animation (default: false)." },
        },
        required: ["phase", "hkl"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          phase: { type: "string" },
          hkl: { type: "array", items: { type: "integer" } },
          method: { type: "string", enum: ["coplanar", "bisect", "chiPhi"] },
          fallbackReason: { type: "string" },
          twoThetaB: { type: "number" },
          pose: { type: "object" },
          geometry: { type: "object" },
          rateCps: { type: "number" },
        },
        required: ["phase", "hkl", "method", "pose", "geometry", "rateCps"],
      },
      annotations: { readOnlyHint: false },
      async execute(input, options) {
        checkNotAborted(options?.signal);
        assertAllowedKeys(input, new Set(["phase", "hkl", "domain", "mode", "line", "instant"]), "反射移動");
        const st = bridge.getState();
        if (st.busy) throw Error("走査中は移動できません。先に停止してください。");
        const phase = typeof input.phase === "string" ? input.phase : "";
        const hkl = input.hkl;
        if (
          !phase ||
          !Array.isArray(hkl) ||
          hkl.length !== 3 ||
          !hkl.every((n) => typeof n === "number" && Number.isInteger(n))
        )
          throw Error("phase と整数 3 要素の hkl ([h, k, l]) を指定してください。");
        const line = readEnum(input, "line", ["ka1", "ka2"] as const) ?? "ka1";
        const lambda = line === "ka2" ? K_ALPHA2 : K_ALPHA1;
        const moveMode: ReflectionMoveMode =
          readEnum(input, "mode", ["coplanar", "bisect"] as const) ??
          (st.plan.optics.inPlane ? "bisect" : "coplanar");
        const instant = readBoolean(input, "instant") ?? false;
        const domain = readDomain(input);
        const match = accessibleReflections(st.sample, lambda).find(
          (r) =>
            (r.phase === phase || phaseName(st.sample, r.phase) === phase) &&
            r.hkl[0] === hkl[0] &&
            r.hkl[1] === hkl[1] &&
            r.hkl[2] === hkl[2] &&
            matchesDomain(r, domain),
        );
        if (!match)
          throw Error(
            `反射 ${phase} (${hkl.join(" ")})${domain === undefined ? "" : `（ドメイン ${domain}）`} は現在の試料・波長の到達範囲に見つかりません。`,
          );
        const resolved = resolveReflectionPose(match, lambda, moveMode, {
          base: st.destination,
          mount: st.mount,
        });
        const arrived = await bridge.moveTo(resolved.pose, { instant, signal: options?.signal });
        const after = bridge.getState();
        const g = geometry(arrived, K_ALPHA1, after.mount);
        return {
          phase: match.phase,
          hkl: match.hkl,
          ...domainFields(match),
          method: resolved.method,
          ...(resolved.fallbackReason ? { fallbackReason: resolved.fallbackReason } : {}),
          twoThetaB: braggTwoTheta(Math.hypot(...match.q), lambda),
          pose: arrived,
          geometry: {
            thetaS: g.thetaS,
            thetaD: g.thetaD,
            alpha: g.alpha,
            beta: g.beta,
            scatteringAngle: g.scatteringAngle,
            q: g.q,
            qParallel: g.qParallel,
          },
          rateCps: intensity(arrived, after.sample, after.spectrum, after.plan.slit, after.mount),
        };
      },
    },

    {
      name: "smartlab_configure_scan",
      title: "スキャン条件の設定",
      description:
        "Configure the SmartLab scan plan: mode (symmetric 2θ/ω, grazing 2θ, rocking ω, inplane 2θχ/φ, detector 2θχ, azimuth φ, xrr, height Z, rsm, inplaneRsm, single), acquisition (continuous 0D, step 0D, 1d, 1d-single, 2d wide-area), RSM scan sequence, independent absolute/relative & asymmetric scan/step bounds, speed/dwell/slit, 1D detector window (0.2–7.35°), and 2D detector distance (150/200/250/300 mm). Automatically mounts the matching optical train (out-of-plane, in-plane, or 2D-XRD).",
      inputSchema: {
        type: "object",
        properties: { ...CONFIGURE_SCAN_PROPERTIES },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          plan: { type: "object" },
          pose: { type: "object" },
        },
        required: ["plan", "pose"],
      },
      annotations: { readOnlyHint: false },
      async execute(input, options) {
        checkNotAborted(options?.signal);
        const st = bridge.getState();
        if (st.busy) throw Error("走査中はスキャン設定を変更できません。先に停止してください。");
        const next = buildConfiguredPlan(st.plan, st.sample, st.destination, input);
        let pose = st.destination;
        if (readBoolean(input, "moveToPresetBase")) {
          pose = await bridge.moveTo(next.base, {
            instant: readBoolean(input, "instant") ?? false,
            signal: options?.signal,
          });
        }
        bridge.setPlan(next);
        return { plan: serializePlan(next), pose };
      },
    },

    {
      name: "smartlab_run_scan",
      title: "スキャンの実行",
      description:
        "Execute the currently configured SmartLab scan (or apply optional inline scan configuration overrides before running). Updates the 3D diffractometer, reciprocal-space map, profile/RSM plot, and scan history. Set instant=true for fast synchronous simulation or instant=false for animated playback; respects AbortSignal cancellation and returnToStart.",
      inputSchema: {
        type: "object",
        properties: {
          config: {
            type: "object",
            description: "Optional scan configuration overrides (same fields as smartlab_configure_scan).",
            properties: { ...CONFIGURE_SCAN_PROPERTIES },
            additionalProperties: false,
          },
          instant: {
            type: "boolean",
            description: "Compute and record the full scan immediately without waiting for real-time animation (default: false).",
          },
          playbackSpeed: {
            type: "number",
            enum: [1, 16, 120, 600],
            description: "Temporary playback speed when instant is false.",
          },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          scanIndex: { type: "number" },
          complete: { type: "boolean" },
          pointCount: { type: "number" },
          plan: { type: "object" },
          pose: { type: "object" },
          peak: { type: "object" },
          halfCutZ: { type: "number" },
          topPeaks: { type: "array", items: { type: "object" } },
        },
        required: ["scanIndex", "complete", "pointCount", "plan", "pose", "topPeaks"],
      },
      annotations: { readOnlyHint: false },
      async execute(input, options) {
        checkNotAborted(options?.signal);
        assertAllowedKeys(input, new Set(["config", "instant", "playbackSpeed"]), "スキャン実行");
        const st = bridge.getState();
        if (st.busy) throw Error("別のスキャンが実行中です。先に停止してください。");
        const instant = readBoolean(input, "instant") ?? false;
        const playbackSpeed = readFiniteNumber(input, "playbackSpeed");
        if (playbackSpeed !== undefined && ![1, 16, 120, 600].includes(playbackSpeed))
          throw Error("playbackSpeed は 1 / 16 / 120 / 600 のいずれかを指定してください。");
        let planToRun: Plan = { ...st.plan, base: st.destination };
        if (input.config !== undefined) {
          if (!input.config || typeof input.config !== "object" || Array.isArray(input.config))
            throw Error("config にはオブジェクトを指定してください。");
          const cfg = input.config as Record<string, unknown>;
          planToRun = buildConfiguredPlan(st.plan, st.sample, st.destination, cfg);
          if (readBoolean(cfg, "moveToPresetBase")) {
            await bridge.moveTo(planToRun.base, { instant, signal: options?.signal });
          }
          bridge.setPlan(planToRun);
        } else {
          validatePlanCorners(planToRun);
        }
        const { scanIndex, scan } = await bridge.runScan(planToRun, {
          instant,
          playbackSpeed,
          signal: options?.signal,
        });
        const after = bridge.getState();
        const peak = isRsmMode(scan.plan.mode) ? undefined : peakWidth(scan.data);
        const zHalf = scan.plan.axis === "z" ? halfCutZ(scan.data) : undefined;
        return {
          scanIndex,
          complete: scan.complete,
          pointCount: scan.data.length,
          plan: serializePlan(scan.plan),
          pose: after.destination,
          ...(peak ? { peak } : {}),
          ...(zHalf !== undefined ? { halfCutZ: zHalf } : {}),
          topPeaks: summarizeScanPeaks(scan),
        };
      },
    },

    {
      name: "smartlab_stop",
      title: "走査・軸移動の停止",
      description: "Immediately stop any running scan or goniometer motion and return the resting pose.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: {
        type: "object",
        properties: {
          stopped: { type: "boolean" },
          pose: { type: "object" },
        },
        required: ["stopped", "pose"],
      },
      annotations: { readOnlyHint: false },
      execute(input) {
        assertAllowedKeys(input ?? {}, new Set(), "停止");
        bridge.halt();
        return { stopped: true, pose: bridge.getState().pose };
      },
    },

    {
      name: "smartlab_run_command",
      title: "模擬コマンド実行（wa / ct / mv / mvr / ascan）",
      description:
        "Execute a SPEC-style SmartLab terminal command: 'wa' (where all), 'ct' (count live rate), 'mv <axis> <pos> ...', 'mvr <axis> <delta> ...', or 'ascan <axis> <start> <end> <points>'.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Command string, e.g. 'wa', 'ct', 'mv omega 23.236 tth 46.472', 'mv 2θ/ω 46.472'.",
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          message: { type: "string" },
          pose: { type: "object" },
        },
        required: ["message", "pose"],
      },
      annotations: { readOnlyHint: false },
      execute(input) {
        assertAllowedKeys(input, new Set(["command"]), "コマンド実行");
        if (typeof input.command !== "string" || !input.command.trim())
          throw Error("実行するコマンド文字列を指定してください。");
        return bridge.runCommand(input.command);
      },
    },
  ];
}

export interface WebMcpRegistration {
  active: boolean;
  tools: string[];
  ready: Promise<string[]>;
  dispose: () => void;
}

/**
 * Register all SmartLab tools on the browser's W3C WebMCP ModelContext
 * (`document.modelContext`, falling back to legacy `navigator.modelContext`).
 * Safe no-op in browsers without WebMCP.
 */
export function registerWebMcpTools(
  bridge: WebMcpBridge,
  explicitContext?: ModelContext,
): WebMcpRegistration {
  const context = explicitContext ?? getModelContext();
  if (!context || typeof context.registerTool !== "function") {
    return { active: false, tools: [], ready: Promise.resolve([]), dispose: () => {} };
  }
  const controller = new AbortController();
  const tools = createWebMcpTools(bridge);
  const registeredNames: string[] = [];
  let disposed = false;
  const ready = Promise.all(
    tools.map(async (tool) => {
      try {
        await context.registerTool(tool, { signal: controller.signal });
        if (disposed) {
          if (typeof context.unregisterTool === "function") {
            try {
              context.unregisterTool(tool.name);
            } catch {
              // Already unregistered by AbortSignal.
            }
          }
          return;
        }
        registeredNames.push(tool.name);
      } catch {
        // Ignore individual registration rejections (e.g. restricted Permissions-Policy or duplicate).
      }
    }),
  ).then(() => [...registeredNames]);

  return {
    active: true,
    tools: tools.map((t) => t.name),
    ready,
    dispose() {
      disposed = true;
      controller.abort();
      if (typeof context.unregisterTool === "function") {
        for (const name of registeredNames) {
          try {
            context.unregisterTool(name);
          } catch {
            // Already unregistered by AbortSignal.
          }
        }
      }
    },
  };
}
