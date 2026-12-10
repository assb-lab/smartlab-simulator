import assert from "node:assert/strict";
import test from "node:test";
import { parseCrystalCif, cifStructureFactor, orientedBasis } from "../src/cif.ts";
import { lookupSpaceGroup } from "../src/cif-symmetry.ts";
import spaceGroups from "../src/cif-data/spacegroups.json" with { type: "json" };
import { cross, dot, type Vec } from "../src/geometry.ts";

const silicon = `data_diamond
_cell_length_a 5.431(1)
_cell_length_b 5.431
_cell_length_c 5.431
_cell_angle_alpha 90
_cell_angle_beta 90
_cell_angle_gamma 90
_space_group_name_H-M_alt 'F d -3 m :2'
loop_
_atom_site_label
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
Si1 .125 .125 .125
`;
test("CIF expands diamond from the space-group table and reproduces F-centering and basis extinctions", () => {
  const s = parseCrystalCif(silicon);
  assert.equal(s.atoms.length, 8);
  assert.equal(cifStructureFactor(s, [0, 0, 0]).real, 112);
  for (const hkl of [
    [1, 0, 0],
    [2, 0, 0],
    [2, 2, 2],
  ] as Vec[])
    assert.ok(cifStructureFactor(s, hkl).squared < 1e-20);
  for (const hkl of [
    [1, 1, 1],
    [2, 2, 0],
    [4, 0, 0],
  ] as Vec[])
    assert.ok(cifStructureFactor(s, hkl).squared > 100);
  assert.ok(Math.abs(s.volume - 5.431 ** 3) < 1e-8);
  assert.ok(Math.abs(s.electronDensity - 112 / s.volume) < 1e-12);
});
const triclinic = `data_layer
_cell_length_a 3.1
_cell_length_b 4.2
_cell_length_c 5.3
_cell_angle_alpha 75
_cell_angle_beta 95
_cell_angle_gamma 110
loop_
_space_group_symop.operation_xyz
'x, y, z'
'-x,-y,-z'
loop_
_atom_site_label
_atom_site_type_symbol
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
_atom_site_occupancy
_atom_site_U_iso_or_equiv
Li1 Li+ 0 0 0 0.5 0.02
Na1 Na+ 0 0 0 0.5 0
O1 O2- 0.25 0.75 0 1 0
`;
test("mixed occupants, special positions, and isotropic U contribute to complex structure factors", () => {
  const s = parseCrystalCif(triclinic);
  assert.equal(s.atoms.length, 4);
  assert.equal(cifStructureFactor(s, [0, 0, 0]).real, 23);
  assert.ok(Math.abs(s.atoms[0].bIso - 8 * Math.PI ** 2 * 0.02) < 1e-12);
  const a = cifStructureFactor(s, [1, 0, 0]);
  const b = cifStructureFactor(
    { ...s, atoms: s.atoms.map((atom) => ({ ...atom, bIso: 0 })) },
    [1, 0, 0],
  );
  assert.ok(Math.abs(a.imag) < 1e-10);
  assert.ok(a.real < b.real);
  const siP1 = parseCrystalCif(silicon.replace("F d -3 m :2", "P 1"));
  const phase = cifStructureFactor(siP1, [1, 1, 0]);
  assert.ok(phase.imag > 0 && Math.abs(phase.real) < 1e-9);
});
test("a triclinic surface normal uses reciprocal indices and the incident zone direction uses direct indices", () => {
  const s = parseCrystalCif(triclinic);
  const g = orientedBasis(s, [1, 1, 1], [1, -1, 0]);
  const twoPi = 2 * Math.PI;
  const volume = dot(g[0], cross(g[1], g[2]));
  const sampleDirect = g.map((_, i) =>
    cross(g[(i + 1) % 3], g[(i + 2) % 3]).map((n) => (n * twoPi) / volume),
  );
  const incident = sampleDirect[0].map((n, i) => n - sampleDirect[1][i]);
  assert.ok(incident[0] > 0 && Math.hypot(incident[1], incident[2]) < 1e-10);
  const normal = g[0].map((n, i) => n + g[1][i] + g[2][i]);
  assert.ok(normal[2] > 0 && Math.hypot(normal[0], normal[1]) < 1e-10);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      assert.ok(Math.abs(dot(s.direct[i], s.reciprocal[j]) - (i === j ? twoPi : 0)) < 1e-10);
  assert.throws(() => orientedBasis(s, [1, 1, 1], [1, 0, 0]), /面内|指定面/);
  assert.throws(() => orientedBasis(s, [0, 0, 0], [1, 0, 0]), /0ベクトル/);
});
test("invalid or ambiguous CIF inputs give errors before being used in calculations", () => {
  assert.throws(
    () => parseCrystalCif(silicon.replace("_space_group_name_H-M_alt 'F d -3 m :2'", "")),
    /空間群/,
  );
  assert.throws(() => parseCrystalCif(silicon.replace("5.431(1)", "5.431mm")), /数値/);
  assert.throws(() => parseCrystalCif(triclinic.replace("'-x,-y,-z'", "'notx,-y,-z'")), /対称操作/);
  assert.throws(() => parseCrystalCif(triclinic.replace("0.5 0.02", "? 0.02")), /occupancy/);
  assert.throws(() => parseCrystalCif(silicon + "\n" + silicon), /構造1件/);
  assert.throws(() => parseCrystalCif(silicon.replace("Si1 .125 .125 .125", "Si1 .125")), /列数/);
});

const diamondGroup = "_space_group_name_H-M_alt 'F d -3 m :2'";
const group14 = "_space_group_IT_number 14";
const settingC = "_space_group_IT_coordinate_system_code c1";
const hallC = "_space_group_name_Hall '-P 2ac'";
const fullC = "_space_group_name_H-M_alt 'P 1 1 21/a'";
const fullB = "_space_group_name_H-M_alt 'P 1 21/c 1'";
const uniqueC = silicon
  .replace(diamondGroup, group14 + "\n" + settingC)
  .replace(".125 .125 .125", ".12 .21 .34")
  .replace("_cell_angle_gamma 90", "_cell_angle_gamma 102");

test("IT 14 unique-c chooses the 21 screw along c and the a glide, independently of the reference setting", () => {
  const c = parseCrystalCif(uniqueC);
  assert.equal(c.spaceGroup, "P 1 1 21/a");
  assert.equal(c.atoms.length, 4);
  for (const hkl of [
    [1, 0, 0],
    [0, 0, 1],
  ] as Vec[])
    assert.ok(cifStructureFactor(c, hkl).squared < 1e-20);
  const single = parseCrystalCif(
    uniqueC.replace(group14 + "\n" + settingC, "_space_group_IT_number 1"),
  );
  const scattering = Math.sqrt(cifStructureFactor(single, [0, 1, 0]).squared);
  const expected = 4 * scattering * Math.cos(2 * Math.PI * 0.21);
  assert.ok(Math.abs(cifStructureFactor(c, [0, 1, 0]).real - expected) < 1e-10);
  for (const equivalent of [
    fullC,
    hallC,
    [fullC, hallC, settingC].join("\n"),
    [settingC, "_space_group_name_H-M_ref 'P 1 21/c 1'"].join("\n"),
  ]) {
    const copy = parseCrystalCif(uniqueC.replace(settingC, equivalent));
    assert.deepEqual(copy.atoms, c.atoms);
  }
  const b = parseCrystalCif(
    uniqueC
      .replace(settingC, "_space_group_IT_coordinate_system_code b1")
      .replace("_cell_angle_gamma 102", "_cell_angle_gamma 90")
      .replace("_cell_angle_beta 90", "_cell_angle_beta 102"),
  );
  assert.equal(b.spaceGroup, "P 1 21/c 1");
  assert.ok(cifStructureFactor(b, [0, 1, 0]).squared < 1e-20);
});

test("conflicting or unrecognised identifiers never select a fallback setting", () => {
  for (const spec of [
    [group14, settingC, fullB],
    [fullB, hallC],
    [hallC, "_space_group_IT_number 1"],
    [group14, hallC, "_space_group_IT_coordinate_system_code b1"],
    [diamondGroup, "_space_group_IT_coordinate_system_code 1"],
    [fullB, hallC, "_space_group_symop_operation_xyz 'x,y,z'"],
  ])
    assert.throws(() => parseCrystalCif(silicon.replace(diamondGroup, spec.join("\n"))), /矛盾/);
  for (const spec of [
    [group14, "_space_group_IT_coordinate_system_code unknown"],
    [fullC, "_space_group_name_Hall 'unrecognised'"],
  ])
    assert.throws(
      () => parseCrystalCif(silicon.replace(diamondGroup, spec.join("\n"))),
      /明示的な対称操作/,
    );
  const ordinary = parseCrystalCif(silicon);
  const origin2 = parseCrystalCif(
    silicon.replace(
      diamondGroup,
      "_space_group_IT_number 227\n_space_group_IT_coordinate_system_code 2",
    ),
  );
  assert.deepEqual(origin2.atoms, ordinary.atoms);
});

test("label-only sites use the complete element token and reject ambiguous site names", () => {
  const labels = silicon
    .replace(diamondGroup, "_space_group_IT_number 1")
    .replace("Si1 .125 .125 .125", "FE1 0 0 0\nSI1 .25 .25 .25\nCL1 .5 .5 .5");
  const s = parseCrystalCif(labels);
  assert.deepEqual(
    s.atoms.map((a) => a.element),
    ["Fe", "Si", "Cl"],
  );
  assert.equal(cifStructureFactor(s, [0, 0, 0]).real, 26 + 14 + 17);
  for (const ambiguous of ["SER1", "CAlpha1", "GLY", "C_alpha", "Qz1"])
    assert.throws(
      () => parseCrystalCif(labels.replace("FE1", ambiguous)),
      /_atom_site_type_symbol/,
    );
  const explicit = labels
    .replace("_atom_site_label\n", "_atom_site_label\n_atom_site_type_symbol\n")
    .replace("FE1 ", "SER1 Fe3+ ")
    .replace("SI1 ", "CA Si ")
    .replace("CL1 ", "CL1 Cl- ");
  assert.deepEqual(parseCrystalCif(explicit).atoms, s.atoms);
});

test("all bundled Hall and full H–M symbols agree, including the origin choice on permuted axes", () => {
  for (const g of spaceGroups.groups) {
    assert.equal(lookupSpaceGroup({ number: g.n, hall: g.hall, hm: g.u })?.hall, g.hall);
    for (const code of g.codes)
      assert.equal(
        lookupSpaceGroup({ number: g.n, hall: g.hall, hm: g.u, setting: code })?.hall,
        g.hall,
      );
  }
});
