import {
  add,
  alignedMount,
  dot,
  geometry,
  K_ALPHA1,
  K_ALPHA2,
  rad,
  scale,
  type Pose,
  type SampleMount,
} from "./geometry.ts";
import { compiledLayers } from "./stack.ts";
import { nearby, type Sample } from "./crystal.ts";
export type Spectrum = "doublet" | "ka1";
type Complex = [number, number];
const times = ([a, b]: Complex, [c, d]: Complex): Complex => [a * c - b * d, a * d + b * c];
const plus = ([a, b]: Complex, [c, d]: Complex): Complex => [a + c, b + d];
const minus = ([a, b]: Complex, [c, d]: Complex): Complex => [a - c, b - d];
function divide(a: Complex, [c, d]: Complex): Complex {
  const [x, y] = times(a, [c, -d]),
    n = c * c + d * d;
  return [x / n, y / n];
}
function exponential([a, b]: Complex): Complex {
  return [Math.exp(a) * Math.cos(b), Math.exp(a) * Math.sin(b)];
}
// Parratt recursion from the upstream film model. Layer thickness, roughness and kz are in Å.
export function reflectivity(alpha: number, lambda: number, sample: Sample) {
  if (alpha <= 0) return 0;
  const layers = compiledLayers(sample);
  const densities = [0, ...layers.map((l) => l.density)];
  const thickness = [0, ...layers.map((l) => 10 * l.thickness)];
  const absorption = [Infinity, ...layers.map((l) => l.absorption)];
  const k = (2 * Math.PI) / lambda;
  const kz: Complex[] = densities.map((rho, i) => {
    const real = (k * Math.sin(alpha * rad)) ** 2 - 4 * Math.PI * 2.8179403262e-5 * rho,
      imag = k / absorption[i];
    const length = Math.hypot(real, imag);
    return [
      Math.sqrt(Math.max(0, (length + real) / 2)),
      Math.sqrt(Math.max(0, (length - real) / 2)),
    ];
  });
  let reflection: Complex = [0, 0];
  for (let j = kz.length - 2; j >= 0; j--) {
    const lower = kz[j + 1],
      product = times(kz[j], lower);
    const rough = exponential([-32 * product[0], -32 * product[1]]);
    const contrast = minus(kz[j], lower);
    const fresnel: Complex =
      contrast[0] === 0 && contrast[1] === 0
        ? [0, 0]
        : times(divide(contrast, plus(kz[j], lower)), rough);
    const delayed = times(
      reflection,
      exponential([-2 * lower[1] * thickness[j + 1], 2 * lower[0] * thickness[j + 1]]),
    );
    reflection = divide(plus(fresnel, delayed), plus([1, 0], times(fresnel, delayed)));
  }
  return Math.min(1, reflection[0] ** 2 + reflection[1] ** 2);
}
const gaussian = (x: number, sigma: number) => Math.exp(-0.5 * (x / sigma) ** 2);
export interface ResolutionBroadening {
  transverse: number;
  axial: number;
}
function rate(
  p: Pose,
  sample: Sample,
  wavelength: number,
  slit: number,
  mount: SampleMount = alignedMount,
  broadening?: ResolutionBroadening,
) {
  const g = geometry(p, wavelength, mount);
  const zOffset = p.z - mount.z;
  // Parallel-beam approximation: the incident aperture sets beam height at the 5 mm specimen.
  const halfProjection = 2.5 * Math.abs(Math.sin(g.alpha * rad));
  const offCenter = Math.max(0, Math.abs(zOffset * Math.cos(g.thetaS * rad)) - halfProjection);
  const illumination = Math.min(1, (2 * halfProjection) / slit) * gaussian(offCenter, slit / 2.355);
  // Approximate the transmission edge of the opaque substrate near the direct beam.
  const direct =
    (2e5 * gaussian(g.scatteringAngle, 0.025)) /
    (1 + Math.exp(Math.min(700, (zOffset + halfProjection) / (0.24 * slit))));
  if (g.alpha <= 0 || g.beta < -0.05 || illumination < 1e-10) return direct;
  const reflected = add(g.ki, scale(g.normal, -2 * dot(g.ki, g.normal)));
  const mismatch = Math.hypot(...add(g.kf, scale(reflected, -1)));
  const specular =
    2e5 * reflectivity(g.alpha, wavelength, sample) * gaussian(mismatch, 0.024 * rad);
  let diffracted = 0;
  const grazing = Math.abs(p.twoThetaChi) > 1 && Math.abs(g.beta) < 1;
  const sigmaT = broadening ? Math.max(0.006, broadening.transverse) : 0.006;
  const sigmaZ = broadening
    ? Math.max(grazing ? 0.035 : 0.0025, broadening.axial)
    : grazing
      ? 0.035
      : 0.0025;
  const maxMosaicRad = compiledLayers(sample).reduce((m, l) => Math.max(m, l.mosaicRad), 0);
  const maxMosaicQ = maxMosaicRad * Math.hypot(g.q[0], g.q[1], g.q[2]);
  const binSpan =
    broadening || maxMosaicQ > 0
      ? Math.max(1, Math.ceil((4 * Math.hypot(sigmaT, maxMosaicQ)) / 0.1))
      : 1;
  for (const r of nearby(sample, g.q, binSpan)) {
    if (r.grade) {
      // Depth-graded lattice relaxation: integrate smoothly from interface (qBottom) to surface (qTop).
      const { qBottom, qTop, rBottom, rTop, mosaicMaxRad } = r.grade;
      const sx = qTop[0] - qBottom[0],
        sy = qTop[1] - qBottom[1],
        sz = qTop[2] - qBottom[2];
      const segLen2 = sx * sx + sy * sy + sz * sz;
      const segLen = Math.sqrt(segLen2);
      const qMaxLen = Math.max(Math.hypot(...qBottom), Math.hypot(...qTop));
      const maxSigmaAng = Math.hypot(sigmaT, qMaxLen * mosaicMaxRad * rTop);
      const maxSigmaRad = Math.hypot(
        sigmaZ,
        0.0012 * rTop * qMaxLen,
        r.thickness ? 2.36 / (r.thickness * 10) : 0,
      );
      const cutoff = 5.5 * Math.max(maxSigmaAng, maxSigmaRad);
      const ox = g.q[0] - qBottom[0],
        oy = g.q[1] - qBottom[1],
        oz = g.q[2] - qBottom[2];
      const tProj = segLen2 > 1e-12 ? Math.max(0, Math.min(1, (ox * sx + oy * sy + oz * sz) / segLen2)) : 0;
      const distClosest = Math.hypot(ox - tProj * sx, oy - tProj * sy, oz - tProj * sz);
      if (distClosest > cutoff) continue;

      const slices = Math.max(11, Math.min(35, Math.ceil((3 * segLen) / Math.max(0.004, sigmaZ)) | 1));
      let acc = 0;
      const invSlices = 1 / slices;
      for (let k = 0; k < slices; k++) {
        const u = (k + 0.5) * invSlices;
        const rLocal = rBottom + (rTop - rBottom) * u;
        const qx = qBottom[0] + u * sx,
          qy = qBottom[1] + u * sy,
          qz = qBottom[2] + u * sz;
        const qLen = Math.hypot(qx, qy, qz);
        if (qLen < 1e-6) continue;
        const ux = qx / qLen,
          uy = qy / qLen,
          uz = qz / qLen;
        const ldx = g.q[0] - qx,
          ldy = g.q[1] - qy,
          ldz = g.q[2] - qz;
        const qRad = ldx * ux + ldy * uy + ldz * uz;
        const qPerp = Math.hypot(ldx - qRad * ux, ldy - qRad * uy, ldz - qRad * uz);
        const sigmaAng = Math.hypot(sigmaT, qLen * mosaicMaxRad * rLocal);
        const transverse = gaussian(qPerp, sigmaAng);
        if (transverse < 1e-10) continue;
        const sigmaMicro = 0.0012 * rLocal * qLen;
        const sigmaRad = r.thickness
          ? Math.hypot(sigmaZ, sigmaMicro, 2.36 / (r.thickness * 10))
          : Math.hypot(sigmaZ, sigmaMicro);
        const radial = gaussian(qRad, sigmaRad);
        acc += (sigmaT / sigmaAng) * radial * transverse;
      }
      diffracted += r.amplitude * invSlices * acc;
      continue;
    }
    const dx = g.q[0] - r.q[0],
      dy = g.q[1] - r.q[1],
      dz = g.q[2] - r.q[2];
    if (r.mosaicRad > 0 || r.relaxation > 0) {
      const qLen = Math.hypot(r.q[0], r.q[1], r.q[2]);
      const ux = r.q[0] / qLen,
        uy = r.q[1] / qLen,
        uz = r.q[2] / qLen;
      // Tilt mosaicity broadens tangentially (perpendicular to Q, i.e. along ω rocking);
      // relaxation microstrain broadens radially along Q and smoothly damps coherent Laue fringes.
      const qRad = dx * ux + dy * uy + dz * uz;
      const qPerp = Math.hypot(dx - qRad * ux, dy - qRad * uy, dz - qRad * uz);
      const sigmaAng = Math.hypot(sigmaT, qLen * r.mosaicRad);
      const transverse = gaussian(qPerp, sigmaAng);
      if (transverse < 1e-10) continue;
      const sigmaMicro = 0.0012 * r.relaxation * qLen;
      const sigmaRad = r.thickness
        ? Math.hypot(sigmaZ, sigmaMicro, 2.36 / (r.thickness * 10))
        : Math.hypot(sigmaZ, sigmaMicro);
      let radial = gaussian(qRad, sigmaRad);
      if (r.thickness && !broadening) {
        const coh = Math.exp(-((r.relaxation / 0.35) ** 2));
        if (coh > 1e-4) {
          const t = r.thickness * 10;
          const sinc2 = (q: number) => (Math.abs(q) < 1e-8 ? 1 : (Math.sin(q) / q) ** 2);
          const laue =
            (sinc2(((qRad - sigmaZ) * t) / 2) +
              2 * sinc2((qRad * t) / 2) +
              sinc2(((qRad + sigmaZ) * t) / 2)) /
            4;
          radial = coh * laue + (1 - coh) * radial;
        }
      }
      // Conserve rocking-curve integrated intensity as dislocation mosaicity widens the peak.
      const areaScale = sigmaT / sigmaAng;
      diffracted += r.amplitude * areaScale * radial * transverse;
      continue;
    }
    const transverse = gaussian(Math.hypot(dx, dy), sigmaT);
    if (transverse < 1e-10) continue;
    let axial: number;
    if (r.thickness && broadening) {
      // Combine finite-thickness Laue broadening (σ ≈ 2.36 / t) in quadrature with 2D bin width.
      const sigmaEffZ = Math.hypot(sigmaZ, 2.36 / (r.thickness * 10));
      axial = gaussian(dz, sigmaEffZ);
    } else if (r.thickness) {
      const t = r.thickness * 10;
      const sinc2 = (q: number) => (Math.abs(q) < 1e-8 ? 1 : (Math.sin(q) / q) ** 2);
      axial =
        (sinc2(((dz - sigmaZ) * t) / 2) +
          2 * sinc2((dz * t) / 2) +
          sinc2(((dz + sigmaZ) * t) / 2)) /
        4;
    } else {
      axial = gaussian(dz, sigmaZ);
    }
    diffracted += r.amplitude * axial * transverse;
  }
  return direct + illumination * (specular + diffracted);
}
export function intensity(
  p: Pose,
  sample: Sample,
  spectrum: Spectrum,
  slit = 0.1,
  mount: SampleMount = alignedMount,
  broadening?: ResolutionBroadening,
) {
  const first = rate(p, sample, K_ALPHA1, slit, mount, broadening);
  const beam =
    spectrum === "ka1"
      ? first
      : (2 * first + rate(p, sample, K_ALPHA2, slit, mount, broadening)) / 3;
  // Constant incident flux density; rate is normalized at the 0.10 mm reference aperture.
  return 2 + (slit / 0.1) * beam;
}
