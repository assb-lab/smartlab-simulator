import assert from "node:assert/strict";
import test from "node:test";
import { defaultStack, validateStack, samplePhases, type FilmLayer } from "../src/stack.ts";
import {
  reciprocalVector,
  hklAt,
  reflectionInfo,
  reflections,
  braggAngle,
} from "../src/crystal.ts";
import { reflectivity, intensity } from "../src/intensity.ts";
import { bisectReflection, csv, measure, planPoints, preset } from "../src/scans.ts";
import { K_ALPHA1, flat, geometry, type Vec } from "../src/geometry.ts";
const cif = `data_salt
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
function layer(id: string, t: number): FilmLayer {
  return { id, name: id, thicknessNm: t, source: { cif }, normal: [0, 0, 1], incident: [1, 0, 0] };
}
function close(a: number, b: number, tolerance = 1e-8) {
  assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);
}
test("the editable reference stack reproduces preset diffraction, specular reflectivity and HKLs", () => {
  const stack = validateStack(defaultStack());
  for (const l of stack.layers) {
    const hkl: Vec = [1, 0, 1];
    const old = reciprocalVector(l.id, hkl),
      q = reciprocalVector(l.id, hkl, stack);
    for (let i = 0; i < 3; i++) close(q[i], old[i]);
    hklAt(l.id, q, stack).forEach((n, i) => close(n, hkl[i]));
  }
  for (const angle of [0.08, 0.4, 1.25])
    close(reflectivity(angle, K_ALPHA1, stack), reflectivity(angle, K_ALPHA1, "film"));
  const p = bisectReflection("LCO", [1, 0, 4], stack);
  close(intensity(p, stack, "ka1"), intensity(p, "film", "ka1"), 1e-6);
  assert.ok(Object.isFrozen(stack) && Object.isFrozen(stack.layers[0].normal));
});
test("CIF layers retain separate orientations and thickness broadening, and order changes Parratt reflectivity", () => {
  const upper = layer("cap", 12),
    lower = layer("under", 24);
  lower.normal = [1, 0, 0];
  lower.incident = [0, 0, 1];
  const substrate = defaultStack().layers[2];
  const stack = validateStack({
    kind: "stack",
    name: "multilayer",
    layers: [upper, lower, substrate],
  });
  assert.deepEqual(samplePhases(stack), ["cap", "under", "STO"]);
  close(reflectionInfo(stack, "cap", [0, 0, 2]).d, 3.5);
  assert.ok(reflectionInfo(stack, "cap", [0, 0, 1]).fSquared < 1e-9);
  assert.ok(reflectionInfo(stack, "cap", [0, 0, 2]).fSquared > 10);
  const ref = reflections(stack).find((p) => p.phase === "cap" && p.hkl.join() === "0,0,2")!;
  close(ref.q[2], (2 * Math.PI) / 3.5);
  const under = reflections(stack).find((p) => p.phase === "under" && p.hkl.join() === "0,0,2")!;
  close(under.q[0], (2 * Math.PI) / 3.5);
  close(under.q[2], 0);
  close(under.amplitude / ref.amplitude, 4);
  const target = bisectReflection("cap", [0, 0, 2], stack);
  close(2 * target.omega, braggAngle("cap", [0, 0, 2], K_ALPHA1, stack));
  geometry(target).q.forEach((n, i) => close(n, ref.q[i]));
  const a = defaultStack(),
    b = defaultStack();
  [b.layers[0], b.layers[1]] = [b.layers[1], b.layers[0]];
  assert.ok(
    Math.abs(
      reflectivity(0.5, K_ALPHA1, validateStack(a)) - reflectivity(0.5, K_ALPHA1, validateStack(b)),
    ) > 1e-7,
  );
});
test("stack CSV stores one recoverable snapshot including original CIF and quoted names", () => {
  const a = layer("top", 6);
  const stack = validateStack({
    kind: "stack",
    name: 'sample, "A"',
    layers: [a, defaultStack().layers[2]],
  });
  const plan = { ...preset("symmetric", stack, flat), step: undefined, points: 4 };
  const data = planPoints(plan).map((p) => measure(p, stack, "ka1"));
  const lines = csv({ sample: stack, spectrum: "ka1", plan, data, complete: true }).split("\n");
  assert.equal(lines.length, 5);
  assert.ok(lines[1].startsWith('"sample, ""A""",'));
  assert.ok(lines[1].endsWith('"' + JSON.stringify(stack).replaceAll('"', '""') + '"'));
  assert.ok(lines.slice(2).every((l) => !l.includes("data_salt") && l.endsWith(",")));
});
test("invalid stacks cannot overwrite saved samples or create unsupported catalogs", () => {
  const a = layer("x", 1),
    base = defaultStack().layers[2];
  const tryLayers = (layers: FilmLayer[]) => validateStack({ kind: "stack", name: "A", layers });
  assert.throws(() => tryLayers([a, a, base]));
  assert.throws(() => tryLayers([{ ...a, thicknessNm: null }, base]));
  assert.throws(() => tryLayers([a]));
  assert.throws(() => tryLayers([{ ...a, incident: [0, 0, 1] }, base]));
  assert.throws(() => tryLayers([{ ...a, source: { cif: cif.replace("5.0", "50000") } }, base]));
});
