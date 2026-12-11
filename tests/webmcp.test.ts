import assert from "node:assert/strict";
import test from "node:test";
import { alignedMount, flat, validatePose, type Pose, type SampleMount } from "../src/geometry.ts";
import {
  layerStrainMetrics,
  ptoStack,
  withLayerStrain,
  type LayerStrain,
  type Sample,
} from "../src/stack.ts";
import { type Spectrum } from "../src/intensity.ts";
import {
  is1DOmegaRsm,
  is2DRsm,
  measure,
  planPoints,
  planSummary,
  preset,
  rsm2DBroadening,
  scanPoseAt,
  type Plan,
  type Scan,
} from "../src/scans.ts";
import {
  registerWebMcpTools,
  type ModelContext,
  type ModelContextRegisterToolOptions,
  type ModelContextTool,
  type WebMcpBridge,
} from "../src/webmcp.ts";
import type { View } from "../src/Instrument";

function createTestHarness() {
  let sample: Sample = "film";
  let spectrum: Spectrum = "ka1";
  let mount: SampleMount = alignedMount;
  let plan: Plan = preset("symmetric", "film", flat);
  let pose: Pose = { ...plan.base };
  let destination: Pose = { ...plan.base };
  let scans: Scan[] = [
    {
      plan,
      sample,
      spectrum,
      data: planPoints(plan).map((pt) => measure(pt, sample, spectrum, plan.slit, mount)),
      complete: true,
    },
  ];
  let scanIndex = 0;
  let busy = false;
  let moving = false;
  let returnToStart = true;
  let speed = 120;
  let view: View = "goniometer";
  let haltCalls = 0;

  const bridge: WebMcpBridge = {
    getState: () => ({
      sample,
      spectrum,
      mount,
      pose,
      destination,
      plan,
      scans,
      scanIndex,
      busy,
      moving,
      returnToStart,
      speed,
      view,
    }),
    setSample(s) {
      sample = s === "pto" ? ptoStack(0) : s;
      mount = alignedMount;
      plan = preset(plan.mode, sample, destination, plan.optics);
      pose = { ...plan.base };
      destination = { ...plan.base };
    },
    setStrain(patch: Partial<LayerStrain>) {
      const m = layerStrainMetrics(sample);
      if (typeof sample !== "object" || !m) throw Error("no strain layer");
      sample = withLayerStrain(sample, m.layerId, patch);
    },
    setSpectrum(sp) {
      spectrum = sp;
    },
    async setMount(m, targetPose) {
      mount = m;
      if (targetPose) {
        validatePose(targetPose);
        pose = { ...targetPose };
        destination = { ...targetPose };
      }
    },
    setReturnToStart(v) {
      returnToStart = v;
    },
    setPlaybackSpeed(v) {
      speed = v;
    },
    setView(v) {
      view = v;
    },
    setPlan(next) {
      plan = next;
    },
    async moveTo(target, opts) {
      if (opts?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      validatePose(target);
      pose = { ...target };
      destination = { ...target };
      return pose;
    },
    async runScan(actualPlan, opts) {
      if (opts?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const actual: Plan = { ...actualPlan, base: { ...destination } };
      const points = planPoints(actual);
      const timing = planSummary(actual);
      const broadening = rsm2DBroadening(actual);
      const data = points.map((pt) => measure(pt, sample, spectrum, actual.slit, mount, broadening));
      const scan: Scan = { plan: actual, data, sample, spectrum, complete: true };
      const history = scans.slice(-11);
      scans = [...history, scan];
      scanIndex = history.length;
      plan = actual;
      const lastPose =
        is1DOmegaRsm(actual) || is2DRsm(actual)
          ? scanPoseAt(actual, timing.end, timing.bands - 1, 0)
          : (points[points.length - 1]?.pose ?? actual.base);
      const finalPose = returnToStart ? actual.base : lastPose;
      pose = { ...finalPose };
      destination = { ...finalPose };
      return { scanIndex, scan };
    },
    halt() {
      haltCalls++;
      busy = false;
      moving = false;
    },
    runCommand(cmd) {
      return { message: `ok: ${cmd.trim()}`, pose };
    },
  };

  const registry = new Map<string, { tool: ModelContextTool; signal?: AbortSignal }>();
  let unregisteredCount = 0;
  const mockContext: ModelContext = {
    async registerTool(tool: ModelContextTool, options?: ModelContextRegisterToolOptions) {
      if (registry.has(tool.name)) throw new DOMException("duplicate", "InvalidStateError");
      registry.set(tool.name, { tool, signal: options?.signal });
      options?.signal?.addEventListener(
        "abort",
        () => {
          registry.delete(tool.name);
        },
        { once: true },
      );
    },
    unregisterTool(name: string) {
      if (registry.delete(name)) unregisteredCount++;
    },
  };

  return {
    bridge,
    mockContext,
    registry,
    getHaltCalls: () => haltCalls,
    getUnregisteredCount: () => unregisteredCount,
    async call(name: string, input: Record<string, unknown> = {}, signal?: AbortSignal) {
      const entry = registry.get(name);
      assert.ok(entry, `tool ${name} should be registered`);
      return entry.tool.execute(input, signal ? { signal } : undefined);
    },
  };
}

test("WebMCP registration obeys 2026 W3C spec (names, schemas, annotations, AbortSignal disposal)", async () => {
  const { bridge, mockContext, registry } = createTestHarness();
  const noop = registerWebMcpTools(bridge);
  assert.equal(noop.active, false);
  assert.deepEqual(await noop.ready, []);

  const reg = registerWebMcpTools(bridge, mockContext);
  assert.equal(reg.active, true);
  const names = await reg.ready;
  assert.equal(names.length, 10);
  assert.equal(registry.size, 10);

  const readOnlyExpected = new Set([
    "smartlab_get_state",
    "smartlab_list_reflections",
    "smartlab_get_scan_result",
  ]);
  for (const [name, { tool, signal }] of registry) {
    assert.match(name, /^[A-Za-z0-9_.-]{1,128}$/);
    assert.ok(tool.description.trim().length > 10);
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    // Schemas must be JSON-serializable objects per WebMCP spec.
    assert.equal(typeof JSON.stringify(tool.inputSchema), "string");
    assert.equal(typeof JSON.stringify(tool.outputSchema), "string");
    assert.equal(tool.annotations?.readOnlyHint, readOnlyExpected.has(name));
  }

  reg.dispose();
  assert.equal(registry.size, 0);
});

test("WebMCP state inspection, reflection listing, and reflection/axis moves", async () => {
  const h = createTestHarness();
  const reg = registerWebMcpTools(h.bridge, h.mockContext);
  await reg.ready;

  const state = (await h.call("smartlab_get_state")) as Record<string, any>;
  assert.equal(state.spectrum, "ka1");
  assert.equal(state.optics.train, "outOfPlane");
  assert.equal(state.scanCount, 1);

  const list = (await h.call("smartlab_list_reflections", {
    phase: "STO",
    plane: "xz",
    maxTwoTheta: 60,
  })) as Record<string, any>;
  assert.ok(list.totalMatches >= 2);
  assert.ok(list.reflections.every((r: any) => r.phase === "STO" && r.twoThetaB <= 60));

  const moved = (await h.call("smartlab_move_to_reflection", {
    phase: "STO",
    hkl: [2, 0, 0],
    mode: "coplanar",
    instant: true,
  })) as Record<string, any>;
  assert.ok(Math.abs(moved.pose.twoTheta - 46.47) < 0.05);
  assert.ok(Math.abs(moved.pose.omega - moved.pose.twoTheta / 2) < 1e-6);
  assert.ok(moved.rateCps > 1e4);

  const jogged = (await h.call("smartlab_move_axes", {
    axes: { omega: 0.25 },
    relative: true,
    instant: true,
  })) as Record<string, any>;
  assert.ok(Math.abs(jogged.pose.omega - (moved.pose.omega + 0.25)) < 1e-6);

  const coupled = (await h.call("smartlab_move_axes", {
    coupled: { kind: "twoThetaOmega", value: 48.0 },
    instant: true,
  })) as Record<string, any>;
  assert.ok(Math.abs(coupled.pose.twoTheta - 48.0) < 1e-6);
  // Preserves the 0.25° omega offset!
  assert.ok(Math.abs(coupled.pose.omega - 24.25) < 1e-3);

  await assert.rejects(() =>
    h.call("smartlab_move_axes", { axes: { twoTheta: 250 }, instant: true }),
  );
  reg.dispose();
});

test("WebMCP alignment workflow (unaligned mount -> half-cut Z scan) and 2D/In-plane RSM scans", async () => {
  const h = createTestHarness();
  const reg = registerWebMcpTools(h.bridge, h.mockContext);
  await reg.ready;

  // Set unaligned mount (true height z=1.08 mm, start pose z=0.7 mm) & run Z half-cut scan
  const setRes = (await h.call("smartlab_set_sample_and_source", {
    sample: "silicon",
    spectrum: "ka1",
    mountPreset: "unaligned",
    returnToStart: true,
  })) as Record<string, any>;
  assert.ok(Math.abs(setRes.mount.z - 1.08) < 1e-6);
  assert.ok(Math.abs(setRes.pose.z - 0.7) < 1e-6);

  // Specifying the same sample alongside another field must NOT reset the unaligned mount or pose.
  const sameSample = (await h.call("smartlab_set_sample_and_source", {
    sample: "silicon",
    spectrum: "doublet",
  })) as Record<string, any>;
  assert.equal(sameSample.spectrum, "doublet");
  assert.ok(Math.abs(sameSample.mount.z - 1.08) < 1e-6);
  assert.ok(Math.abs(sameSample.pose.z - 0.7) < 1e-6);

  // Invalid argument must fail atomically without mutating spectrum.
  await assert.rejects(() =>
    h.call("smartlab_set_sample_and_source", {
      spectrum: "ka1",
      playbackSpeed: 999,
    }),
  );
  assert.equal(((await h.call("smartlab_get_state")) as Record<string, any>).spectrum, "doublet");
  await h.call("smartlab_set_sample_and_source", { spectrum: "ka1" });

  const zScan = (await h.call("smartlab_run_scan", {
    config: { mode: "height", range: "absolute", start: 0.5, end: 1.5, step: 0.02 },
    instant: true,
  })) as Record<string, any>;
  assert.equal(zScan.complete, true);
  assert.ok(typeof zScan.halfCutZ === "number" && Math.abs(zScan.halfCutZ - 1.08) < 0.06);
  // Returned to start pose (z = 0.7)
  assert.ok(Math.abs(zScan.pose.z - 0.7) < 1e-6);

  // Switch back to thin-film aligned and configure 2D wide-area RSM
  await h.call("smartlab_set_sample_and_source", {
    sample: "film",
    mountPreset: "aligned",
    returnToStart: false,
  });
  const cfg2d = (await h.call("smartlab_configure_scan", {
    mode: "rsm",
    acquisition: "2d",
    detectorDistance: 200,
    start: 40,
    end: 50,
    step: 0.5,
    stepStart: -5,
    stepEnd: 5,
    moveToPresetBase: true,
    instant: true,
  })) as Record<string, any>;
  assert.equal(cfg2d.plan.acquisition, "2d");
  assert.equal(cfg2d.plan.optics.train, "twoDim");
  assert.equal(cfg2d.plan.detectorDistance, 200);

  const run2d = (await h.call("smartlab_run_scan", { instant: true })) as Record<string, any>;
  assert.equal(run2d.complete, true);
  assert.ok(run2d.pointCount > 100);

  const result = (await h.call("smartlab_get_scan_result", {
    scanIndex: run2d.scanIndex,
    includePoints: true,
    maxPoints: 40,
    includeCsv: true,
  })) as Record<string, any>;
  assert.ok(typeof result.stride === "number" && result.stride >= 1);
  assert.ok(Array.isArray(result.points) && result.points.length <= 40 && result.points.length > 0);
  assert.ok(typeof result.csv === "string" && result.csv.includes("detector_window_deg"));

  // Standalone range & stepRange conversion matches UI offset semantics.
  const cfgRel = (await h.call("smartlab_configure_scan", {
    mode: "rsm",
    acquisition: "continuous",
    range: "absolute",
    start: 45,
    end: 47,
    stepRange: "relative",
    stepStart: -0.3,
    stepEnd: 0.3,
    moveToPresetBase: true,
    instant: true,
  })) as Record<string, any>;
  const base2t = cfgRel.pose.twoTheta;
  const baseOm = cfgRel.pose.omega;
  const converted = (await h.call("smartlab_configure_scan", {
    range: "relative",
    stepRange: "absolute",
  })) as Record<string, any>;
  assert.equal(converted.plan.range, "relative");
  assert.ok(Math.abs(converted.plan.start - (45 - base2t)) < 1e-3);
  assert.ok(Math.abs(converted.plan.end - (47 - base2t)) < 1e-3);
  assert.equal(converted.plan.stepRange, "absolute");
  assert.ok(Math.abs(converted.plan.stepStart - (baseOm - 0.3)) < 1e-3);
  assert.ok(Math.abs(converted.plan.stepEnd - (baseOm + 0.3)) < 1e-3);

  // Unknown keys and incompatible options are rejected explicitly (never silently ignored).
  await assert.rejects(() => h.call("smartlab_configure_scan", { strat: 10 }));
  await assert.rejects(() =>
    h.call("smartlab_configure_scan", { mode: "symmetric", acquisition: "2d" }),
  );
  await assert.rejects(() =>
    h.call("smartlab_configure_scan", { mode: "symmetric", rsmScan: "omegaStepTwoTheta" }),
  );
  await assert.rejects(() =>
    h.call("smartlab_configure_scan", { mode: "symmetric", axis: "phi" }),
  );
  await assert.rejects(() => h.call("smartlab_configure_scan", { rows: 3.5 }));
  await assert.rejects(() =>
    h.call("smartlab_set_sample_and_source", { mount: { z: 999 } }),
  );

  // smartlab_run_scan exposes full config schema properties.
  const runScanTool = h.registry.get("smartlab_run_scan")?.tool;
  const configSchema = (runScanTool?.inputSchema?.properties as any)?.config;
  assert.ok(configSchema?.properties?.mode && configSchema?.properties?.acquisition);

  // In-plane RSM configuration
  const cfgIp = (await h.call("smartlab_configure_scan", {
    mode: "inplaneRsm",
    rsmScan: "phiStepTwoThetaChiPhi",
    moveToPresetBase: true,
    instant: true,
  })) as Record<string, any>;
  assert.equal(cfgIp.plan.mode, "inplaneRsm");
  assert.equal(cfgIp.plan.optics.train, "inPlane");
  assert.equal(cfgIp.plan.rsmScan, "phiStepTwoThetaChiPhi");

  // AbortSignal cancellation
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => h.call("smartlab_run_scan", { instant: true }, ac.signal),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
  );

  // Stop & SPEC command
  const stopped = (await h.call("smartlab_stop")) as Record<string, any>;
  assert.equal(stopped.stopped, true);
  assert.equal(h.getHaltCalls(), 1);

  const cmd = (await h.call("smartlab_run_command", { command: "wa" })) as Record<string, any>;
  assert.equal(cmd.message, "ok: wa");

  // PbTiO3 / SrTiO3 (001) lattice strain & relaxation via WebMCP
  const pto = (await h.call("smartlab_set_sample_and_source", {
    sample: "pto",
    relaxation: 0.5,
    poisson: 0.35,
  })) as Record<string, any>;
  assert.ok(pto.strain && Math.abs(pto.strain.relaxation - 0.5) < 1e-6);
  assert.ok(Math.abs(pto.strain.poisson - 0.35) < 1e-6);
  const ptoState = (await h.call("smartlab_get_state")) as Record<string, any>;
  assert.ok(ptoState.strain && Math.abs(ptoState.strain.inPlaneA - 3.9435) < 1e-3);

  reg.dispose();
});
