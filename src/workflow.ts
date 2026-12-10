import { braggAngle, reflections, type Reflection, type Sample } from "./crystal.ts";
import {
  alignedMount,
  flat,
  K_ALPHA1,
  rad,
  type Pose,
  type SampleMount,
} from "./geometry.ts";
import { opticsForMode, preset, type Plan, type ScanPoint } from "./scans.ts";
import { phaseName, samplePhases } from "./stack.ts";

/** Realistic initial mounting offset for the alignment workflow. */
export const unalignedMount: SampleMount = {
  z: 1.08,
  rx: 0.25,
  ry: -0.3,
  miscutY: 0.14,
};

/** Initial motor pose before half-cut Z alignment when loading an unaligned specimen. */
export const unalignedStartPose: Pose = {
  ...flat,
  z: 0.7,
};

export function isAlignedMount(mount: SampleMount) {
  return (
    mount.z === alignedMount.z &&
    mount.rx === alignedMount.rx &&
    mount.ry === alignedMount.ry &&
    mount.miscutY === alignedMount.miscutY
  );
}

export interface OutOfPlaneTarget {
  phase: string;
  phaseLabel: string;
  hkl: [number, number, number];
  twoTheta: number;
}

function strongestOutOfPlane(
  sample: Sample,
  phaseIds: string[],
  preferredAngle = 45,
): OutOfPlaneTarget | undefined {
  let best: { r: Reflection; twoTheta: number; score: number } | undefined;
  for (const r of reflections(sample)) {
    if (!phaseIds.includes(r.phase)) continue;
    const [x, y, z] = r.q;
    if (!(z > 1e-6) || Math.hypot(x, y) > 1e-5) continue;
    const sine = (Math.hypot(x, y, z) * K_ALPHA1) / (4 * Math.PI);
    if (sine <= 0 || sine >= 1) continue;
    const twoTheta = (2 * Math.asin(sine)) / rad;
    if (twoTheta < 12 || twoTheta > 98) continue;
    // Prefer strong peaks near the middle of the standard 10–100° symmetric range.
    const score = Math.log10(1 + r.amplitude) - Math.abs(twoTheta - preferredAngle) * 0.04;
    if (!best || score > best.score) best = { r, twoTheta, score };
  }
  if (!best) return undefined;
  return {
    phase: best.r.phase,
    phaseLabel: phaseName(sample, best.r.phase),
    hkl: best.r.hkl as [number, number, number],
    twoTheta: best.twoTheta,
  };
}

export function substrateTarget(sample: Sample): OutOfPlaneTarget {
  if (sample === "film") {
    return {
      phase: "STO",
      phaseLabel: "STO",
      hkl: [2, 0, 0],
      twoTheta: braggAngle("STO", [2, 0, 0], K_ALPHA1),
    };
  }
  if (sample === "silicon") {
    return {
      phase: "Si",
      phaseLabel: "Si",
      hkl: [4, 0, 0],
      twoTheta: braggAngle("Si", [4, 0, 0], K_ALPHA1),
    };
  }
  const substrateId = sample.layers.at(-1)?.id;
  const found = substrateId ? strongestOutOfPlane(sample, [substrateId]) : undefined;
  return (
    found ?? {
      phase: substrateId ?? samplePhases(sample)[0],
      phaseLabel: phaseName(sample, substrateId ?? samplePhases(sample)[0]),
      hkl: [0, 0, 1],
      twoTheta: 45,
    }
  );
}

export function filmTarget(sample: Sample): OutOfPlaneTarget {
  if (sample === "film") {
    return {
      phase: "LCO",
      phaseLabel: "LCO",
      hkl: [1, 0, 4],
      twoTheta: braggAngle("LCO", [1, 0, 4], K_ALPHA1),
    };
  }
  if (sample === "silicon") return substrateTarget(sample);
  const filmIds = sample.layers.slice(0, -1).map((l) => l.id);
  const found = filmIds.length ? strongestOutOfPlane(sample, filmIds) : undefined;
  return found ?? substrateTarget(sample);
}

/** Find the Z coordinate where a height scan crosses 50% of its intensity span. */
export function halfCutZ(data: ScanPoint[]): number | undefined {
  if (data.length < 3) return undefined;
  let min = Infinity,
    max = -Infinity;
  for (const p of data) {
    if (p.rate < min) min = p.rate;
    if (p.rate > max) max = p.rate;
  }
  if (!(max > min * 4) || max < 1e3) return undefined;
  const half = (max + min) / 2;
  for (let i = 1; i < data.length; i++) {
    const a = data[i - 1],
      b = data[i];
    if ((a.rate >= half && b.rate <= half) || (a.rate <= half && b.rate >= half)) {
      const denom = b.rate - a.rate;
      return denom === 0 ? a.x : a.x + ((b.x - a.x) * (half - a.rate)) / denom;
    }
  }
  return undefined;
}

/** Find the strongest peak coordinate with quadratic sub-step refinement. */
export function peakCenter(data: ScanPoint[]): { x: number; rate: number } | undefined {
  if (data.length < 3) return undefined;
  let best = 0,
    min = data[0].rate;
  for (let i = 1; i < data.length; i++) {
    if (data[i].rate > data[best].rate) best = i;
    if (data[i].rate < min) min = data[i].rate;
  }
  const peak = data[best];
  if (!(peak.rate > Math.max(20, min * 1.5))) return undefined;
  if (best > 0 && best < data.length - 1) {
    const a = data[best - 1],
      b = peak,
      c = data[best + 1];
    const denom = 2 * (a.rate - 2 * b.rate + c.rate);
    const step = b.x - a.x;
    if (Math.abs(denom) > 1e-12 && Math.abs(c.x - b.x - step) < 1e-6) {
      const shift = Math.max(-0.5, Math.min(0.5, (a.rate - c.rate) / denom));
      return { x: b.x + shift * step, rate: b.rate };
    }
  }
  return { x: peak.x, rate: peak.rate };
}

function keepStageAxes(current: Pose, override: Partial<Pose> = {}): Pose {
  return {
    ...flat,
    phi: current.phi,
    chi: current.chi,
    z: current.z,
    rx: current.rx,
    ry: current.ry,
    ...override,
  };
}

export function halfCutPlan(sample: Sample, current: Pose): Plan {
  const base = keepStageAxes(current, { omega: 0, twoTheta: 0, twoThetaChi: 0 });
  return {
    ...preset("height", sample, base, { inPlane: false }),
    optics: opticsForMode("height", { inPlane: false }),
    base,
    start: 0.5,
    end: 1.5,
    step: 0.01,
    points: 101,
    speed: 0.5,
  };
}

export function directOmegaPlan(sample: Sample, current: Pose): Plan {
  const base = keepStageAxes(current, { omega: 0, twoTheta: 0, twoThetaChi: 0 });
  return {
    ...preset("single", sample, base, { inPlane: false }),
    optics: { inPlane: false },
    axis: "omega",
    base,
    range: "absolute",
    start: -1,
    end: 1,
    step: 0.01,
    points: 201,
    speed: 3,
  };
}

export function substrateOmegaPlan(sample: Sample, current: Pose): Plan {
  const sub = substrateTarget(sample);
  const base = keepStageAxes(current, {
    twoTheta: sub.twoTheta,
    omega: sub.twoTheta / 2,
    twoThetaChi: 0,
  });
  return {
    ...preset("rocking", sample, base, { inPlane: false }),
    optics: { inPlane: false },
    base,
    range: "relative",
    start: -0.6,
    end: 0.6,
    step: 0.005,
    points: 241,
    speed: 3,
  };
}

export function substrateRxPlan(sample: Sample, current: Pose): Plan {
  const sub = substrateTarget(sample);
  const base = keepStageAxes(current, {
    twoTheta: sub.twoTheta,
    omega: sub.twoTheta / 2,
    twoThetaChi: 0,
  });
  return {
    ...preset("single", sample, base, { inPlane: false }),
    optics: { inPlane: false },
    axis: "rx",
    base,
    range: "relative",
    start: -1,
    end: 1,
    step: 0.02,
    points: 101,
    speed: 3,
  };
}

export function alignedSymmetricPlan(sample: Sample, current: Pose): Plan {
  const sub = substrateTarget(sample);
  const base = keepStageAxes(current, {
    twoTheta: sub.twoTheta,
    omega: sub.twoTheta / 2,
    twoThetaChi: 0,
  });
  return {
    ...preset("symmetric", sample, base, { inPlane: false }),
    base,
  };
}

export function filmRockingPlan(sample: Sample, current: Pose, twoTheta?: number): Plan {
  const angle = twoTheta ?? filmTarget(sample).twoTheta;
  const base = keepStageAxes(current, {
    twoTheta: angle,
    omega: angle / 2,
    twoThetaChi: 0,
  });
  return {
    ...preset("rocking", sample, base, { inPlane: false }),
    optics: { inPlane: false },
    base,
    range: "relative",
    start: -0.5,
    end: 0.5,
    step: 0.005,
    points: 201,
    speed: 3,
  };
}
