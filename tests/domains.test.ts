import assert from "node:assert/strict";
import test from "node:test";
import {
  hklAt,
  nearby,
  reciprocalVector,
  reflectionInfo,
  reflections,
  type Reflection,
} from "../src/crystal.ts";
import { alignedMount, flat, geometry, K_ALPHA1, rotX, rotZ, type Vec } from "../src/geometry.ts";
import { intensity, reflectivity } from "../src/intensity.ts";
import {
  accessibleReflections,
  domainColor,
  identifyPeak,
  isOnSampleSection,
  reflectionName,
  resolveReflectionPose,
} from "../src/reciprocal.ts";
import { sampleArchive, sampleReader } from "../src/sample-session.ts";
import { csv, measure, planPoints, preset } from "../src/scans.ts";
import {
  caDomainSet,
  caTwinTiltDeg,
  compiledLayers,
  defaultStack,
  layerStrainMetrics,
  MAX_LAYER_DOMAINS,
  phaseDomainCount,
  phaseDomainInfos,
  ptoCaStack,
  ptoStack,
  quarterTurnDomain,
  sampleFilmLayers,
  samplePhases,
  validateStack,
  withLayerEnabled,
  type FilmLayer,
  type FilmStack,
  type OrientationDomain,
} from "../src/stack.ts";
import { registerWebMcpTools, type ModelContextTool, type WebMcpBridge } from "../src/webmcp.ts";

// Orthorhombic two-atom cell: in-plane a ≠ b so 90°-rotated domains give distinct reflections.
const ortho = `data_ortho
_cell_length_a 5.0
_cell_length_b 6.0
_cell_length_c 7.0
_cell_angle_alpha 90
_cell_angle_beta 90
_cell_angle_gamma 90
_space_group_IT_number 1
loop_
_atom_site_type_symbol
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
Si 0 0 0
Si 0.5 0.5 0.5
`;
// Tetragonal PbTiO3-like cell (bulk a = 3.899 Å, c = 4.153 Å).
const tetragonal = `data_pto_tet
_cell_length_a 3.899
_cell_length_b 3.899
_cell_length_c 4.153
_cell_angle_alpha 90
_cell_angle_beta 90
_cell_angle_gamma 90
_space_group_IT_number 1
loop_
_atom_site_type_symbol
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
Pb 0 0 0
Ti 0.5 0.5 0.5
O 0.5 0.5 0
O 0.5 0 0.5
O 0 0.5 0.5
`;
const substrate: FilmLayer = {
  id: "STO",
  name: "STO",
  source: { builtin: "STO" },
  normal: [0, 0, 1],
  incident: [1, 0, 0],
  thicknessNm: null,
};
function film(extra: Partial<FilmLayer> = {}): FilmLayer {
  return {
    id: "F",
    name: "film",
    source: { cif: ortho },
    normal: [0, 0, 1],
    incident: [1, 0, 0],
    thicknessNm: 20,
    ...extra,
  };
}
function stackOf(layer: FilmLayer): FilmStack {
  return validateStack({ kind: "stack", name: "domains", layers: [layer, substrate] });
}
function close(a: number, b: number, tolerance = 1e-9, message = "") {
  assert.ok(Math.abs(a - b) <= tolerance, `${message} ${a} != ${b}`);
}
function closeVec(a: Vec, b: Vec, tolerance = 1e-9) {
  a.forEach((x, i) => close(x, b[i], tolerance, `component ${i}`));
}
const find = (sample: FilmStack, hkl: Vec, domain?: number) =>
  reflections(sample).find(
    (r) => r.phase === "F" && r.hkl.join() === hkl.join() && (r.domain ?? 0) === (domain ?? 0),
  )!;
const twoDomains = (a = 7, b = 3): OrientationDomain[] => [
  { normal: [0, 0, 1], incident: [1, 0, 0], fraction: a, label: "A" },
  { normal: [0, 0, 1], incident: [0, 1, 0], fraction: b, label: "B" },
];

test("a single explicit domain reproduces the plain layer exactly and plain layers stay unchanged", () => {
  const plain = stackOf(film());
  const single = stackOf(film({ domains: [{ normal: [0, 0, 1], incident: [1, 0, 0], fraction: 5 }] }));
  assert.equal(single.layers[0].domains![0].fraction, 1, "a single fraction normalizes to 1");
  const a = reflections(plain).filter((r) => r.phase === "F");
  const b = reflections(single).filter((r) => r.phase === "F");
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) {
    assert.deepEqual(a[i].q, b[i].q);
    assert.equal(a[i].amplitude, b[i].amplitude);
    assert.equal(a[i].domain, undefined, "plain layers carry no domain tag");
    assert.equal(b[i].domain, 0);
  }
  for (const omega of [10, 22.5, 31]) {
    const pose = { ...flat, omega, twoTheta: 2 * omega };
    assert.equal(intensity(pose, single, "ka1"), intensity(pose, plain, "ka1"));
  }
  assert.equal(reflectivity(0.4, K_ALPHA1, single), reflectivity(0.4, K_ALPHA1, plain));
  // Built-in presets and default stacks expose no domain fields.
  assert.ok(reflections(validateStack(defaultStack())).every((r) => r.domain === undefined));
  assert.equal(phaseDomainCount(plain, "F"), 1);
});

test("multi-domain layers weight each domain by its normalized volume fraction (incoherent sum)", () => {
  const stack = stackOf(film({ domains: twoDomains(7, 3) }));
  const [d0, d1] = stack.layers[0].domains!;
  close(d0.fraction, 0.7);
  close(d1.fraction, 0.3);
  assert.equal(phaseDomainCount(stack, "F"), 2);
  const singleA = stackOf(film());
  const singleB = stackOf(film({ incident: [0, 1, 0] }));

  // Amplitudes scale with the volume fraction; domain B is domain A rotated by −90° about +Z.
  // Body-centred motif: only h + k + l even reflections survive.
  for (const hkl of [
    [1, 0, 3],
    [0, 1, 1],
    [2, 1, 1],
  ] as Vec[]) {
    const a = find(stack, hkl, 0),
      b = find(stack, hkl, 1),
      plain = find(singleA, hkl);
    close(a.amplitude / plain.amplitude, 0.7, 1e-12);
    close(b.amplitude / plain.amplitude, 0.3, 1e-12);
    close(a.amplitude / b.amplitude, 7 / 3, 1e-12);
    closeVec(b.q, rotZ(a.q, -90));
    assert.equal(a.domainLabel, "A");
    assert.equal(b.domainLabel, "B");
    close(b.domainFraction!, 0.3);
  }

  // Intensity is exactly the fraction-weighted mix of the two single-orientation layers.
  const target = find(stack, [1, 0, 3], 1);
  const pose = resolveReflectionPose(target, K_ALPHA1, "bisect").pose;
  for (const p of [pose, { ...pose, omega: pose.omega + 0.02 }, { ...flat, omega: 14, twoTheta: 28 }]) {
    const mixed = intensity(p, stack, "ka1");
    const expected = 0.7 * intensity(p, singleA, "ka1") + 0.3 * intensity(p, singleB, "ka1");
    close(mixed, expected, 1e-9 * Math.max(1, expected));
  }
  // At a B-only reflection, the diffracted signal is 30% of a pure B layer.
  const background = intensity(pose, singleA, "ka1");
  const pureB = intensity(pose, singleB, "ka1");
  assert.ok(pureB - background > 100, "B-only reflection is well above background");
  close((intensity(pose, stack, "ka1") - background) / (pureB - background), 0.3, 1e-9);
  assert.equal(reflectivity(0.4, K_ALPHA1, stack), reflectivity(0.4, K_ALPHA1, singleA));
});

test("domain reflections reach reciprocal-space APIs, peak identification and labels", () => {
  const stack = stackOf(film({ domains: twoDomains() }));
  const b = find(stack, [1, 0, 3], 1);
  closeVec(reciprocalVector("F", [1, 0, 3], stack, 1), b.q);
  closeVec(reciprocalVector("F", [1, 0, 3], stack), find(stack, [1, 0, 3], 0).q);
  hklAt("F", b.q, stack, 1).forEach((n, i) => close(n, [1, 0, 3][i], 1e-9));
  close(reflectionInfo(stack, "F", [1, 0, 3], 1).d, reflectionInfo(stack, "F", [1, 0, 3]).d);
  assert.throws(() => reflectionInfo(stack, "F", [1, 0, 3], 2), /ドメイン/);
  assert.throws(() => reciprocalVector("F", [1, 0, 3], stack, 5), /ドメイン/);

  const accessible = accessibleReflections(stack, K_ALPHA1);
  assert.ok(accessible.includes(b), "accessible reflections keep the second domain");
  assert.ok(nearby(stack, b.q).includes(b));
  assert.equal(reflectionName(stack, b), "film 1 0 3（B ドメイン）");
  assert.equal(reflectionName(stack, find(stackOf(film()), [1, 0, 3])), "film 1 0 3");

  const pose = resolveReflectionPose(b, K_ALPHA1, "bisect").pose;
  const point = measure({ x: 0, row: 0, pose }, stack, "ka1");
  const peak = identifyPeak(point, stack, "ka1");
  assert.ok(peak, "domain reflection is identified");
  assert.equal(peak!.reflection.domainLabel, "B");
  assert.deepEqual(peak!.reflection.hkl, [1, 0, 3]);
});

test("tilts and azimuth rigidly rotate a domain lattice", () => {
  const stack = stackOf(
    film({
      domains: [
        { normal: [0, 0, 1], incident: [1, 0, 0], fraction: 1 },
        { normal: [0, 0, 1], incident: [1, 0, 0], fraction: 1, tiltXDeg: 2 },
        { normal: [0, 0, 1], incident: [1, 0, 0], fraction: 1, azimuthDeg: 30, label: "rot" },
      ],
    }),
  );
  const base = find(stack, [0, 0, 2], 0);
  const tilted = find(stack, [0, 0, 2], 1);
  closeVec(tilted.q, rotX(base.q, 2));
  const tiltAngle = Math.acos(tilted.q[2] / Math.hypot(...tilted.q)) * (180 / Math.PI);
  close(tiltAngle, 2, 1e-9);
  closeVec(find(stack, [1, 0, 3], 2).q, rotZ(find(stack, [1, 0, 3], 0).q, 30));
  assert.equal(find(stack, [1, 0, 3], 1).domainLabel, "D2");
  for (const r of [tilted, find(stack, [1, 0, 3], 2)]) close(r.domainFraction!, 1 / 3);
});

test("strained layers strain every domain coherently from its own in-plane spacing", () => {
  // c/a polydomain tetragonal film on SrTiO3: each domain is clamped to a_sub = 3.905 Å.
  const strained = (relaxation: number, gradient = 0) =>
    stackOf(
      film({
        source: { cif: tetragonal },
        thicknessNm: 40,
        strain: { relaxation, poisson: 0.3, mosaicMaxDeg: 0.35, ...(gradient ? { gradient } : {}) },
        domains: caDomainSet({ cif: tetragonal }).map((d) => ({
          ...d,
          tiltXDeg: undefined,
          tiltYDeg: undefined,
        })),
      }),
    );
  const coherent = strained(0);
  const tau = 2 * Math.PI;
  // c-domain: (100) in-plane spacing 3.905 Å; c ⟂ surface expands by Poisson elasticity.
  const c100 = find(coherent, [1, 0, 0], 0);
  close(Math.hypot(c100.q[0], c100.q[1]), tau / 3.905, 1e-9);
  const epsC = (3.905 - 3.899) / 3.899;
  close(find(coherent, [0, 0, 1], 0).q[2], tau / (4.153 * (1 - (0.6 / 0.7) * epsC)), 1e-9);
  // a1-domain: c-axis [001] lies along +X and is compressed to 3.905 Å; its (100) normal expands.
  const a1c = find(coherent, [0, 0, 1], 1);
  close(a1c.q[0], tau / 3.905, 1e-9);
  close(Math.abs(a1c.q[2]), 0, 1e-9);
  const epsA = (3.905 - 4.153) / 4.153;
  close(find(coherent, [1, 0, 0], 1).q[2], tau / (3.899 * (1 - (0.6 / 0.7) * epsA)), 1e-9);
  // Layer-level strain metrics follow the primary (c) domain.
  close(layerStrainMetrics(coherent)!.misfit, epsC, 1e-12);
  // Full relaxation returns every domain to the bulk tetragonal lattice.
  const relaxed = strained(1);
  close(find(relaxed, [0, 0, 1], 0).q[2], tau / 4.153, 1e-9);
  close(find(relaxed, [0, 0, 1], 1).q[0], tau / 4.153, 1e-9);
  // Depth-graded relaxation builds a streak for every domain.
  const graded = strained(1, 1);
  const streaks = reflections(graded).filter((r) => r.phase === "F" && r.grade);
  assert.ok(new Set(streaks.map((r) => r.domain)).size === 5, "all domains carry graded streaks");
  const a1Grade = find(graded, [0, 0, 1], 1).grade!;
  close(a1Grade.qBottom[0], tau / 3.905, 1e-9);
  close(a1Grade.qTop[0], tau / 4.153, 1e-9);
  // The PbTiO3 / SrTiO3 preset keeps working with domains layered on top.
  const pto = ptoStack(0.5);
  const withDomains = validateStack({
    ...pto,
    layers: [{ ...pto.layers[0], domains: caDomainSet({ builtin: "PTO" }) }, pto.layers[1]],
  });
  assert.deepEqual(layerStrainMetrics(withDomains), layerStrainMetrics(pto));
  // Builtin pseudocubic PTO: the a-domain (100) and c-domain (001) coincide on the surface normal.
  closeVec(reciprocalVector("PTO", [1, 0, 0], withDomains, 1), reciprocalVector("PTO", [0, 0, 1], withDomains));
  // Structure-factor reuse keys by actual strained reciprocal metric (|Q| differs for (004) in c vs a1).
  const pto0 = ptoStack(0);
  const strainedCa = validateStack({
    ...pto0,
    layers: [{ ...pto0.layers[0], domains: caDomainSet({ builtin: "PTO" }) }, pto0.layers[1]],
  });
  const a1_004 = reflections(strainedCa).find(
    (r) => r.phase === "PTO" && r.domain === 1 && r.hkl.join(",") === "0,0,4",
  )!;
  close(a1_004.fSquared, reflectionInfo(strainedCa, "PTO", [0, 0, 4], 1).fSquared, 1e-6);
  // Non-primitive direction/normal indices like [200] or (002) reduce to primitive triplets for misfit.
  const nonPrim = validateStack({
    ...pto0,
    layers: [
      { ...pto0.layers[0], normal: [0, 0, 2], incident: [2, 0, 0] },
      { ...pto0.layers[1], normal: [0, 0, 2], incident: [2, 0, 0] },
    ],
  });
  assert.deepEqual(layerStrainMetrics(nonPrim), layerStrainMetrics(pto0));
});

test("c/a and quarter-turn helpers build physically consistent domain sets", () => {
  assert.equal(caTwinTiltDeg({ builtin: "PTO" }), 0);
  close(caTwinTiltDeg({ cif: tetragonal }), (2 * Math.atan(4.153 / 3.899) * 180) / Math.PI - 90, 1e-3);
  const set = caDomainSet({ cif: tetragonal });
  assert.deepEqual(
    set.map((d) => [d.label, d.normal, d.incident, d.fraction]),
    [
      ["c", [0, 0, 1], [1, 0, 0], 0.6],
      ["a1+", [1, 0, 0], [0, 0, 1], 0.1],
      ["a1-", [1, 0, 0], [0, 0, 1], 0.1],
      ["a2+", [0, 1, 0], [1, 0, 0], 0.1],
      ["a2-", [0, 1, 0], [1, 0, 0], 0.1],
    ],
  );
  close(set[1].tiltYDeg!, 3.614, 1e-3);
  close(set[2].tiltYDeg!, -3.614, 1e-3);
  close(set[3].tiltXDeg!, 3.614, 1e-3);
  close(set[4].tiltXDeg!, -3.614, 1e-3);
  const caStack = stackOf(film({ source: { cif: tetragonal }, domains: set }));
  closeVec(find(caStack, [1, 0, 0], 1).q, [
    Math.sin(3.614 * (Math.PI / 180)) * ((2 * Math.PI) / 3.899),
    0,
    Math.cos(3.614 * (Math.PI / 180)) * ((2 * Math.PI) / 3.899),
  ], 1e-4);
  closeVec(find(caStack, [1, 0, 0], 2).q, [
    -Math.sin(3.614 * (Math.PI / 180)) * ((2 * Math.PI) / 3.899),
    0,
    Math.cos(3.614 * (Math.PI / 180)) * ((2 * Math.PI) / 3.899),
  ], 1e-4);

  assert.deepEqual(quarterTurnDomain({ builtin: "STO" }, { normal: [0, 0, 1], incident: [1, 0, 0] }), {
    normal: [0, 0, 1],
    incident: [0, 1, 0],
  });
  // Every quarter turn (integer [uvw] or azimuth fallback) is a −90° rotation about +Z.
  for (const [source, d] of [
    [{ builtin: "LCO" }, { normal: [1, 0, 4], incident: [0, 1, 0] }],
    [{ builtin: "Si" }, { normal: [1, 0, 0], incident: [0, 1, -1] }],
    [{ cif: ortho }, { normal: [0, 0, 1], incident: [1, 0, 0] }],
    [{ cif: ortho }, { normal: [1, 1, 0], incident: [0, 0, 1] }],
  ] as [FilmLayer["source"], OrientationDomain][]) {
    const turned = { ...quarterTurnDomain(source, d), fraction: 1 };
    const s = stackOf(film({ source, normal: d.normal, incident: d.incident, domains: [{ ...d, fraction: 1 }, turned] }));
    for (const hkl of [
      [1, 0, 1],
      [0, 1, 2],
      [1, 1, 3],
    ] as Vec[])
      closeVec(reciprocalVector("F", hkl, s, 1), rotZ(reciprocalVector("F", hkl, s, 0), -90), 1e-9);
  }
});

test("validateStack strictly checks, normalizes and freezes orientation domains", () => {
  const tryDomains = (domains: unknown, extra: Record<string, unknown> = {}) =>
    validateStack({
      kind: "stack",
      name: "x",
      layers: [{ ...film(), ...extra, domains }, substrate],
    });
  assert.throws(() => tryDomains([]), /1 ～ 8/);
  assert.throws(() => tryDomains("A"), /配向ドメイン/);
  assert.throws(
    () => tryDomains(Array.from({ length: MAX_LAYER_DOMAINS + 1 }, () => twoDomains()[0])),
    /配向ドメイン/,
  );
  const bad = (patch: Record<string, unknown>) => [twoDomains()[0], { ...twoDomains()[1], ...patch }];
  assert.throws(() => tryDomains(bad({ incident: [1, 0, 1] })), /ドメイン 2.*hu\+kv\+lw=0/);
  assert.throws(() => tryDomains(bad({ normal: [0, 0, 0] })), /ドメイン 2/);
  assert.throws(() => tryDomains(bad({ normal: [0, 0.5, 1] })), /ドメイン 2/);
  for (const fraction of [0, -1, NaN, Infinity, "0.3", undefined])
    assert.throws(() => tryDomains(bad({ fraction })), /体積分率/, String(fraction));
  assert.throws(() => tryDomains(bad({ weight: 0.3 })), /fraction と weight/);
  assert.throws(() => tryDomains(bad({ tiltXDeg: 46 })), /あおり X/);
  assert.throws(() => tryDomains(bad({ tiltYDeg: "1" })), /あおり Y/);
  assert.throws(() => tryDomains(bad({ azimuthDeg: 400 })), /面内回転/);
  assert.throws(() => tryDomains(bad({ label: "x".repeat(41) })), /ラベル/);
  assert.throws(() => tryDomains(bad({ label: 3 })), /ラベル/);
  assert.throws(() => tryDomains(twoDomains(), { normal: [1, 0, 0], incident: [0, 1, 0] }), /1 番目/);
  assert.throws(() => stackOf(film({ normal: undefined as unknown as Vec })), /方位/);
  // `weight` is accepted as an alias of `fraction`; top-level orientation may be omitted.
  const { fraction: _, ...weighted } = twoDomains()[1];
  const { normal: __, incident: ___, ...noOrientation } = film();
  const ok = validateStack({
    kind: "stack",
    name: "alias",
    layers: [
      { ...noOrientation, domains: [twoDomains()[0], { ...weighted, weight: 3, label: "  B  ", tiltXDeg: 0 }] },
      substrate,
    ],
  });
  const layer = ok.layers[0];
  assert.deepEqual(layer.normal, [0, 0, 1]);
  assert.deepEqual(layer.incident, [1, 0, 0]);
  assert.deepEqual(layer.domains![1], { normal: [0, 0, 1], incident: [0, 1, 0], fraction: 0.3, label: "B" });
  close(layer.domains![0].fraction + layer.domains![1].fraction, 1, 1e-15);
  assert.ok(
    Object.isFrozen(layer.domains) &&
      Object.isFrozen(layer.domains![1]) &&
      Object.isFrozen(layer.domains![1].normal) &&
      Object.isFrozen(layer.domains![1].incident),
  );
  // Re-validating normalized fractions is stable (no floating drift).
  const again = validateStack(JSON.parse(JSON.stringify(ok)));
  assert.deepEqual(again, ok);
  // Domains multiply the reflection catalog and are bounded by the browser computation cap.
  const big = ortho.replace("5.0", "20").replace("6.0", "20").replace("7.0", "20");
  const bigLayer = film({ source: { cif: big } });
  assert.doesNotThrow(() => stackOf(bigLayer));
  assert.throws(
    () => stackOf({ ...bigLayer, domains: twoDomains() }),
    /計算上限/,
  );
});

test("multi-domain stacks round-trip through session JSON and CSV stack_json without loss", () => {
  const stack = stackOf(
    film({
      domains: [
        { normal: [0, 0, 1], incident: [1, 0, 0], fraction: 0.5, label: "A" },
        { normal: [0, 0, 1], incident: [0, 1, 0], fraction: 0.3, tiltXDeg: 1.25, azimuthDeg: -15 },
        { normal: [1, 0, 0], incident: [0, 0, 1], fraction: 0.2, tiltYDeg: -0.75, label: "c∥X" },
      ],
      strain: { relaxation: 0.4, poisson: 0.31, mosaicMaxDeg: 0.2, gradient: 0.5 },
    }),
  );
  const archive = sampleArchive();
  const ref = archive.reference(stack);
  const restored = sampleReader(2, JSON.parse(JSON.stringify(archive.stacks)))(ref) as FilmStack;
  assert.deepEqual(restored, stack);
  const qs = (s: FilmStack) => reflections(s).map((r: Reflection) => [r.domain, ...r.q, r.amplitude]);
  assert.deepEqual(qs(restored), qs(stack));

  const plan = { ...preset("symmetric", stack, flat), step: undefined, points: 3 };
  const data = planPoints(plan).map((p) => measure(p, stack, "ka1"));
  const lines = csv({ sample: stack, spectrum: "ka1", plan, data, complete: true }).split("\n");
  const cell = lines[1].slice(lines[1].indexOf(',"{') + 1);
  const json = JSON.parse(cell.slice(1, -1).replaceAll('""', '"'));
  assert.deepEqual(validateStack(json), stack);
  assert.equal(json.layers[0].domains.length, 3);
  assert.equal(compiledLayers(restored)[0].domains.length, 3);
});

test("WebMCP lists, filters and moves to reflections of a specific orientation domain", async () => {
  const sample = stackOf(film({ domains: twoDomains() }));
  let pose = { ...flat };
  const state = () => ({
    sample,
    spectrum: "ka1" as const,
    mount: alignedMount,
    pose,
    destination: pose,
    plan: preset("symmetric", sample, flat),
    scans: [],
    scanIndex: -1,
    busy: false,
    moving: false,
    returnToStart: true,
    speed: 120,
    view: "goniometer" as const,
  });
  const bridge = {
    getState: state,
    async moveTo(target: typeof pose) {
      pose = { ...target };
      return pose;
    },
  } as unknown as WebMcpBridge;
  const tools = new Map<string, ModelContextTool>();
  const reg = registerWebMcpTools(bridge, {
    async registerTool(tool: ModelContextTool) {
      tools.set(tool.name, tool);
    },
    unregisterTool() {},
  });
  await reg.ready;
  const call = async (name: string, input: Record<string, unknown>) =>
    (await tools.get(name)!.execute(input)) as Record<string, any>;

  const st = await call("smartlab_get_state", {});
  assert.deepEqual(
    st.domains[0].domains.map((d: OrientationDomain) => [d.label, d.fraction]),
    [
      ["A", 0.7],
      ["B", 0.3],
    ],
  );
  const listB = await call("smartlab_list_reflections", { phase: "F", domain: "B", limit: 200 });
  assert.ok(listB.totalMatches > 5);
  assert.ok(listB.reflections.every((r: any) => r.domain === 1 && r.domainLabel === "B"));
  const listIndex = await call("smartlab_list_reflections", { phase: "F", domain: 0, limit: 5 });
  assert.ok(listIndex.reflections.every((r: any) => r.domainLabel === "A" && r.domainFraction === 0.7));
  await assert.rejects(() => call("smartlab_list_reflections", { domain: -1 }), /domain/);

  const moved = await call("smartlab_move_to_reflection", {
    phase: "F",
    hkl: [1, 0, 3],
    domain: "B",
    mode: "bisect",
    instant: true,
  });
  assert.equal(moved.domainLabel, "B");
  const q = geometry(moved.pose, K_ALPHA1).q;
  closeVec(q, find(sample, [1, 0, 3], 1).q, 1e-6);
  reg.dispose();
});

test("PbTiO3/SrTiO3 c/a polydomain preset splits c and symmetric a1±/a2± reflections in Qx-Qz and Qy-Qz", () => {
  const sample = ptoCaStack();
  assert.equal(phaseDomainCount(sample, "PTO"), 5);
  assert.deepEqual(
    phaseDomainInfos(sample, "PTO").map((d) => d.label),
    ["c", "a1+", "a1-", "a2+", "a2-"],
  );
  // Every domain gets a distinct color.
  const colors = new Set([0, 1, 2, 3, 4].map((i) => domainColor(sample, "PTO", i)));
  assert.equal(colors.size, 5);

  const acc = accessibleReflections(sample, K_ALPHA1);
  const xz = acc.filter((r) => r.phase === "PTO" && isOnSampleSection(r.q, "xz"));
  const yz = acc.filter((r) => r.phase === "PTO" && isOnSampleSection(r.q, "yz"));
  const c002 = xz.find((r) => r.domainLabel === "c" && r.hkl.join(",") === "0,0,2");
  const a1p200 = xz.find((r) => r.domainLabel === "a1+" && r.hkl.join(",") === "2,0,0");
  const a1m200 = xz.find((r) => r.domainLabel === "a1-" && r.hkl.join(",") === "2,0,0");
  const a2p020 = yz.find((r) => r.domainLabel === "a2+" && r.hkl.join(",") === "0,2,0");
  const a2m020 = yz.find((r) => r.domainLabel === "a2-" && r.hkl.join(",") === "0,2,0");
  assert.ok(c002 && a1p200 && a1m200, "Qx-Qz shows c (002) and symmetric a1+/a1- (200)");
  assert.ok(a2p020 && a2m020, "Qy-Qz shows symmetric a2+/a2- (020)");
  close(c002!.q[0], 0, 1e-6);
  close(c002!.q[2], (4 * Math.PI) / 4.153, 1e-4);
  assert.ok(a1p200!.q[0] > 0.18 && a1m200!.q[0] < -0.18, "a1+ and a1- split symmetrically in Qx");
  close(a1p200!.q[0], -a1m200!.q[0], 1e-6);
  close(a1p200!.q[2], a1m200!.q[2], 1e-6);
  assert.ok(a1p200!.q[2] > c002!.q[2] + 0.15, "a-domain (200) sits at larger Qz than c-domain (002)");
  close(a2p020!.q[1], -a2m020!.q[1], 1e-6);

  // Overlapping (100) from c and a2+ on Qx-Qz are both retained in accessibleReflections.
  assert.ok(
    xz.some((r) => r.domainLabel === "a2+" && r.hkl.join(",") === "1,0,0"),
    "accessibleReflections preserves domain-distinct overlapping reflections",
  );

  // RSM preset automatically covers STO (002), PTO c (002), and tilted a1+/a1- (200).
  const rsmPlan = preset("rsm", sample, flat);
  assert.ok(rsmPlan.start < 43.5 && rsmPlan.end > 46.6, `RSM 2θ covers c(002) and a1(200): ${rsmPlan.start}..${rsmPlan.end}`);
  assert.ok(rsmPlan.omegaSpan >= 4.0, `RSM ω span covers ±3.61° twin tilt: ${rsmPlan.omegaSpan}`);
});

test("temporary layer toggle excludes disabled film layers from reflections, intensity and reflectivity while preserving config", () => {
  const full = ptoCaStack();
  const disabled = withLayerEnabled(full, "PTO", false);
  assert.deepEqual(sampleFilmLayers(disabled), [{ id: "PTO", name: "PTO", enabled: false }]);
  assert.deepEqual(samplePhases(disabled), ["STO"]);
  assert.equal(reflections(disabled).filter((r) => r.phase === "PTO").length, 0);
  // Domains & thickness stay preserved on the disabled layer and return identically when re-enabled.
  assert.equal(disabled.layers[0].domains?.length, 5);
  const reEnabled = withLayerEnabled(disabled, "PTO", true);
  assert.deepEqual(reEnabled, full);
  // Disabling LCO on the default film stack matches an SRO/STO-only stack in reflectivity and reflections.
  const noLco = withLayerEnabled("film", "LCO", false);
  assert.deepEqual(samplePhases(noLco), ["SRO", "STO"]);
  assert.ok(reflectivity(0.5, K_ALPHA1, noLco) !== reflectivity(0.5, K_ALPHA1, "film"));
  // Substrate layer cannot be disabled.
  assert.throws(() => withLayerEnabled(full, "STO", false), /基板層/);
  // Session JSON preserves enabled: false cleanly.
  const archive = sampleArchive();
  const ref = archive.reference(disabled);
  const restored = sampleReader(2, JSON.parse(JSON.stringify(archive.stacks)))(ref) as FilmStack;
  assert.deepEqual(restored, disabled);
});
