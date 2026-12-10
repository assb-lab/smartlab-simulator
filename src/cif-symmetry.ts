// Adapted from crystal-site-matcher. See cif-data/NOTICE.txt.
import sgRaw from "./cif-data/spacegroups.json" with { type: "json" };
import { cross, dot, type Vec } from "./geometry.ts";

export interface SymOp {
  R: [Vec, Vec, Vec];
  t: Vec;
}
type SgEntry = (typeof sgRaw.groups)[number];
const SG = sgRaw;

// Fractional symmetry operators are affine maps. Parse each signed term so
// arbitrary input cannot be evaluated or silently accepted as a partial number.
export function parseSymOp(text: string): SymOp {
  const rows = text.toLowerCase().replace(/\s/g, "").split(",");
  const bad = () => Error("CIF の対称操作を解釈できません: " + text);
  if (rows.length !== 3) throw bad();
  const R: [Vec, Vec, Vec] = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
    t: Vec = [0, 0, 0];
  rows.forEach((expr, row) => {
    const terms = expr.match(/[+-]?[^+-]+/g);
    if (!terms || terms.join("") !== expr) throw bad();
    for (const term of terms) {
      const variable = /^([+-]?)([xyz])$/.exec(term);
      if (variable) {
        R[row]["xyz".indexOf(variable[2])] += variable[1] === "-" ? -1 : 1;
      } else {
        const offset = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:\/(\d+))?$/.exec(term);
        if (!offset) throw bad();
        t[row] += Number(offset[1]) / Number(offset[2] ?? 1);
      }
    }
  });
  if (!t.every(Number.isFinite) || Math.abs(dot(R[0], cross(R[1], R[2]))) !== 1) throw bad();
  return { R, t };
}
function normHM(s: string): string {
  return s.toLowerCase().replace(/[\s_]/g, "");
}

// pre-2016 ITA symbols with an "e" glide that the table only lists under one name
const HM_ALIAS: Record<string, string> = { cmca: "cmce", abm2: "aem2", aba2: "aea2", cmme: "cmma" };

function normHall(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ").replace(/=/g, '"');
}

function hmParts(raw: string) {
  // ICSD suffixes S/Z denote origin 1/2, H/R denote hexagonal/rhombohedral axes.
  const suffix = /(?:\s*:\s*([\w-]+)|\s+([ZSHR])|\s*\(?origin\s*(?:choice\s*)?([12])\)?)$/i.exec(
    raw.trim(),
  );
  const name = suffix ? raw.trim().slice(0, suffix.index) : raw;
  const setting = (suffix?.[1] ?? suffix?.[2] ?? suffix?.[3])?.toLowerCase();
  const key = normHM(name);
  return {
    key: HM_ALIAS[key] ?? key,
    setting: setting === "z" ? "2" : setting === "s" ? "1" : setting,
  };
}

function matchesHM(g: SgEntry, key: string) {
  return normHM(g.hm) === key || normHM(g.s) === key;
}

export function lookupSpaceGroup(opts: {
  hm?: string;
  referenceHm?: string;
  hall?: string;
  number?: number;
  axes?: "H" | "R";
  setting?: string;
}): SgEntry | undefined {
  if (!opts.hm && !opts.referenceHm && !opts.hall && opts.number === undefined) return undefined;
  const constraints: SgEntry[][] = [];
  const bySetting = (code: string) => SG.groups.filter((g) => g.codes.includes(code.toLowerCase()));
  if (opts.number !== undefined) constraints.push(SG.groups.filter((g) => g.n === opts.number));
  if (opts.hall) {
    const hall = normHall(opts.hall);
    constraints.push(SG.groups.filter((g) => normHall(g.hall) === hall));
  }
  if (opts.hm) {
    const { key, setting } = hmParts(opts.hm);
    constraints.push(SG.groups.filter((g) => matchesHM(g, key)));
    if (setting) {
      // In a qualified H–M symbol ":2" specifies the origin within its own axis permutation.
      const named = SG.groups.filter((g) => g.u.toLowerCase().endsWith(":" + setting));
      constraints.push(named.length ? named : bySetting(setting));
    }
  }
  if (opts.referenceHm) {
    // The reference symbol names the group type; imported coordinates can have different axes.
    const { key } = hmParts(opts.referenceHm);
    const numbers = new Set(SG.groups.filter((g) => matchesHM(g, key)).map((g) => g.n));
    constraints.push(SG.groups.filter((g) => numbers.has(g.n)));
  }
  if (opts.setting) constraints.push(bySetting(opts.setting.trim()));

  const known = constraints.filter((c) => c.length > 0);
  const candidates = (known[0] ?? []).filter((g) => known.every((c) => c.includes(g)));
  if (known.length && !candidates.length)
    throw Error("CIF の空間群番号・H–M・Hall 記号・軸設定が矛盾しています。");
  // An unrecognised identifier needs explicit operators; do not guess a standard setting.
  if (known.length !== constraints.length) return undefined;
  return (
    candidates.find((g) => opts.axes && g.u.endsWith(":" + opts.axes)) ??
    candidates.find((g) => g.u.endsWith(":2")) ??
    candidates.find((g) => g.u.endsWith(":H")) ??
    candidates[0]
  );
}

export function groupOperations(group: SgEntry) {
  return group.o.map((i) => parseSymOp(SG.ops[i]));
}
