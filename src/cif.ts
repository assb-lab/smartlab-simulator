// Kinematic neutral-atom diffraction. Direct lengths are Å and reciprocal vectors include 2π.
import table from "./cif-data/scattering.json" with { type: "json" };
import { getItem, getLoop, parseCif, type CifBlock } from "./cif-reader.ts";
import { groupOperations, lookupSpaceGroup, parseSymOp } from "./cif-symmetry.ts";
import { add, cross, dot, rad, scale, unit, type Vec } from "./geometry.ts";
type Basis = [Vec, Vec, Vec];
type Scatterer = [number, [number, number][]];
const scatterers = table as unknown as Record<string, Scatterer>;
const tau = 2 * Math.PI;
export interface CifCrystal {
  name: string;
  spaceGroup: string;
  direct: Basis;
  reciprocal: Basis;
  volume: number;
  electronDensity: number;
  atoms: { element: string; frac: Vec; occupancy: number; bIso: number }[];
}
function cifNumber(raw: string | undefined, field: string) {
  const m = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\(\d+\))?([Ee][+-]?\d+)?$/.exec(raw ?? "");
  const n = m ? Number(m[1] + (m[2] ?? "")) : NaN;
  if (!Number.isFinite(n)) throw Error("CIF の数値を確認してください: " + field);
  return n;
}
function cell(block: CifBlock) {
  const value = (key: string) => cifNumber(getItem(block, "_cell_" + key), "_cell_" + key);
  const a = value("length_a"),
    b = value("length_b"),
    c = value("length_c");
  const alpha = value("angle_alpha"),
    beta = value("angle_beta"),
    gamma = value("angle_gamma");
  if (![a, b, c].every((n) => n > 0) || ![alpha, beta, gamma].every((n) => n > 0 && n < 180))
    throw Error("CIF の格子定数または格子角が不正です。");
  const ca = Math.cos(alpha * rad),
    cb = Math.cos(beta * rad),
    cg = Math.cos(gamma * rad),
    sg = Math.sin(gamma * rad);
  const cy = (ca - cb * cg) / sg,
    cz2 = 1 - cb * cb - cy * cy;
  if (!(cz2 > 0)) throw Error("CIF の格子ベクトルから正の体積を計算できません。");
  const direct: Basis = [
    [a, 0, 0],
    [b * cg, b * sg, 0],
    [c * cb, c * cy, c * Math.sqrt(cz2)],
  ];
  const [u, v, w] = direct,
    volume = dot(u, cross(v, w));
  const reciprocal: Basis = [
    scale(cross(v, w), tau / volume),
    scale(cross(w, u), tau / volume),
    scale(cross(u, v), tau / volume),
  ];
  if (!(volume > 0 && Number.isFinite(volume)) || !reciprocal.flat().every(Number.isFinite))
    throw Error("CIF の格子体積または逆格子が数値範囲を超えています。");
  const near = (x: number, y: number, tolerance: number) => Math.abs(x - y) < tolerance;
  const sameA = near(a, b, 0.001 * Math.max(a, b));
  const axes =
    sameA && near(alpha, 90, 0.1) && near(beta, 90, 0.1) && near(gamma, 120, 0.1)
      ? ("H" as const)
      : sameA &&
          near(a, c, 0.001 * Math.max(a, c)) &&
          near(alpha, beta, 0.1) &&
          near(beta, gamma, 0.1) &&
          !near(alpha, 90, 0.1)
        ? ("R" as const)
        : undefined;
  return { direct, reciprocal, volume, axes };
}
function symmetry(block: CifBlock, axes?: "H" | "R") {
  const hm = getItem(
    block,
    "_space_group_name_h-m_alt",
    "_space_group_name_h-m_full",
    "_symmetry_space_group_name_h-m",
  );
  const referenceHm = getItem(block, "_space_group_name_h-m_ref");
  const hall = getItem(block, "_space_group_name_hall", "_symmetry_space_group_name_hall");
  const it = getItem(block, "_space_group_it_number", "_symmetry_int_tables_number");
  const tags = ["_space_group_symop_operation_xyz", "_symmetry_equiv_pos_as_xyz"];
  const loop = getLoop(block, ...tags),
    col = loop ? Math.max(...tags.map(loop.col)) : -1;
  const single = getItem(block, ...tags);
  const entries = loop ? loop.loop.rows.map((row) => row[col]) : single ? [single] : [];
  if (entries.length > 192) throw Error("1単位胞あたり192件までの対称操作を扱えます。");
  const number = it ? cifNumber(it, "空間群番号") : undefined;
  const setting = getItem(block, "_space_group_it_coordinate_system_code");
  const group = lookupSpaceGroup({ hm, referenceHm, hall, number, axes, setting });
  if (entries.length)
    return {
      spaceGroup:
        (setting ? group?.u : undefined) ??
        hm ??
        hall ??
        referenceHm ??
        (it ? "#" + it : "CIF 対称操作"),
      ops: entries.map(parseSymOp),
    };
  if (!group)
    throw Error(
      "CIF の空間群・軸設定を特定できません。完全な H–M 記号、Hall 記号または明示的な対称操作を指定してください。",
    );
  return { spaceGroup: group.u, ops: groupOperations(group) };
}
export function parseCrystalCif(text: string): CifCrystal {
  if (typeof text !== "string" || text.length > 2_000_000)
    throw Error("CIF は200万文字以内で指定してください。");
  const structures = parseCif(text.replace(/^\uFEFF/, "")).filter((b) =>
    getLoop(b, "_atom_site_fract_x"),
  );
  if (structures.length !== 1) throw Error("分率座標を持つ結晶構造1件の CIF を指定してください。");
  const block = structures[0];
  const { direct, reciprocal, volume, axes } = cell(block);
  const { spaceGroup, ops } = symmetry(block, axes);
  const sites = getLoop(block, "_atom_site_fract_x")!;
  const col = (field: string) => sites.col("_atom_site_" + field);
  const x = col("fract_x"),
    y = col("fract_y"),
    z = col("fract_z"),
    type = col("type_symbol"),
    label = col("label"),
    multiplicity = Math.max(col("symmetry_multiplicity"), col("site_symmetry_multiplicity")),
    occ = col("occupancy"),
    b = col("b_iso_or_equiv"),
    u = col("u_iso_or_equiv"),
    flag = col("calc_flag");
  if (y < 0 || z < 0 || (type < 0 && label < 0))
    throw Error("CIF の元素記号と分率座標 x, y, z が必要です。");
  const atoms: CifCrystal["atoms"] = [];
  let electrons = 0;
  if (sites.loop.rows.length * ops.length > 200000)
    throw Error("CIF の原子サイトと対称操作の組み合わせが多すぎます。");
  const anisoLabels = new Set<string>();
  const aniso = getLoop(block, "_atom_site_aniso_label");
  if (aniso)
    for (const row of aniso.loop.rows) anisoLabels.add(row[aniso.col("_atom_site_aniso_label")]);
  for (const row of sites.loop.rows) {
    if (row[flag]?.toLowerCase() === "dum") continue;
    const rawElement = row[type] ?? row[label];
    // Type symbols may carry an oxidation state, e.g. FE3+ or O2−.
    // Labels are used only when no type-symbol column was supplied.
    const token =
      type >= 0
        ? /^([a-z]{1,2})(?:\d+[+−-]|[+−-]\d*)?$/i.exec(rawElement)?.[1]
        : /^([a-z]+)(?:\d+[a-z\d_]*|_\d+[a-z\d_]*|\(\d+\))?$/i.exec(rawElement)?.[1];
    const element = token && token[0].toUpperCase() + token.slice(1).toLowerCase();
    if (!element || !Object.hasOwn(scatterers, element))
      throw Error(
        "元素記号を特定できないか、X線散乱因子が未収録です。_atom_site_type_symbol を確認してください: " +
          rawElement,
      );
    const xyz: Vec = [
      cifNumber(row[x], "fract_x"),
      cifNumber(row[y], "fract_y"),
      cifNumber(row[z], "fract_z"),
    ];
    const occupancy = occ < 0 ? 1 : cifNumber(row[occ], "occupancy");
    const has = (c: number) => c >= 0 && row[c] !== "?" && row[c] !== ".";
    if (!has(b) && !has(u) && anisoLabels.has(row[label]))
      throw Error("異方性変位を持つサイトには等価 Biso または Uiso を指定してください。");
    const bIso = has(b)
      ? cifNumber(row[b], "Biso")
      : has(u)
        ? 8 * Math.PI ** 2 * cifNumber(row[u], "Uiso")
        : 0;
    if (!(occupancy >= 0 && occupancy <= 1 && bIso >= 0))
      throw Error("占有率は0〜1、等方性変位は0以上で指定してください。");
    if (!occupancy) continue;
    // Compare symmetry mates of this site only. Independent occupants at one position are additive.
    const positions: Vec[] = [];
    for (const { R, t } of ops) {
      const p = R.map((r, i) => {
        const n = dot(r, xyz) + t[i];
        return n - Math.floor(n);
      }) as Vec;
      if (!p.every(Number.isFinite)) throw Error("CIF の原子座標の数値範囲を確認してください。");
      if (
        positions.some((q) => p.every((n, i) => Math.abs(n - q[i] - Math.round(n - q[i])) <= 1e-5))
      )
        continue;
      positions.push(p);
      atoms.push({ element, frac: p, occupancy, bIso });
      if (atoms.length > 4096) throw Error("単位胞の占有原子は4096サイト以内で指定してください。");
      electrons += scatterers[element][0] * occupancy;
    }
    if (has(multiplicity) && positions.length !== cifNumber(row[multiplicity], "multiplicity")) {
      throw Error(
        "CIF のサイト多重度と対称操作で展開した原子数が一致しません: " + (row[label] ?? element),
      );
    }
  }
  if (!atoms.length) throw Error("CIF に占有原子がありません。");
  const name = getItem(block, "_chemical_formula_sum", "_chemical_name_common") ?? block.name;
  return {
    name,
    spaceGroup,
    direct,
    reciprocal,
    volume,
    electronDensity: electrons / volume,
    atoms,
  };
}
function combination(basis: Basis, v: Vec): Vec {
  return add(add(scale(basis[0], v[0]), scale(basis[1], v[1])), scale(basis[2], v[2]));
}
export function orientedBasis(
  crystal: Pick<CifCrystal, "direct" | "reciprocal">,
  normalHKL: Vec,
  incidentUVW: Vec,
): Basis {
  for (const direction of [normalHKL, incidentUVW]) {
    if (
      direction.length !== 3 ||
      !direction.every(Number.isSafeInteger) ||
      !direction.some((n) => n !== 0)
    )
      throw Error("法線(hkl)と面内入射方向[uvw]を、0ベクトル以外の整数で指定してください。");
  }
  if (dot(normalHKL, incidentUVW) !== 0)
    throw Error("入射方向 [uvw] は指定面 (hkl) 内の方向（hu+kv+lw=0）を選んでください。");
  const ez = unit(combination(crystal.reciprocal, normalHKL)),
    ex = unit(combination(crystal.direct, incidentUVW)),
    ey = unit(cross(ez, ex));
  return crystal.reciprocal.map((v) => [dot(v, ex), dot(v, ey), dot(v, ez)]) as Basis;
}
export function cifStructureFactor(crystal: CifCrystal, hkl: Vec, q?: Vec) {
  const g = q ?? combination(crystal.reciprocal, hkl),
    s2 = dot(g, g) / (16 * Math.PI ** 2);
  const factors = new Map<string, number>();
  let real = 0,
    imag = 0;
  for (const atom of crystal.atoms) {
    let f = factors.get(atom.element);
    if (f === undefined) {
      const [atomicNumber, terms] = scatterers[atom.element];
      let sum = 0;
      for (const [a, b] of terms) sum += a * Math.exp(-b * s2);
      f = atomicNumber - 41.78214 * s2 * sum;
      factors.set(atom.element, f);
    }
    const weight = f * atom.occupancy * Math.exp(-atom.bIso * s2);
    const phase = tau * dot(hkl, atom.frac);
    real += weight * Math.cos(phase);
    imag += weight * Math.sin(phase);
  }
  return { real, imag, squared: real * real + imag * imag };
}
