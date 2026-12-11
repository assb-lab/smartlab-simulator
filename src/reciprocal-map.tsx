import { createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import type { Sample } from "./stack.ts";
import { type Reflection } from "./crystal.ts";
import {
  applyRotation,
  sampleRotationMatrix,
  type Pose,
  type ReciprocalFrame,
  type SampleMount,
  type ScatteringTriangle,
  type Vec,
} from "./geometry.ts";
import {
  braggTwoTheta,
  domainColor,
  formatStructureFactor,
  isOnOpticalPlane,
  isOnSampleSection,
  LIVE_SLICE_TOLERANCE,
  projectQ,
  reflectionName,
  projectionAxes,
  strainRelaxationGuide,
  vectorColors,
  type MapBounds,
  type MapZoom,
  type Projection,
  type QRows,
} from "./reciprocal.ts";

type Pixel = readonly [number, number];
type MapHover =
  | { kind: "reflection"; px: number; py: number; r: Reflection; q: Vec; coincident: Reflection[] }
  | { kind: "coord"; px: number; py: number; x: number; y: number };

const fmtQ = (n: number) => (Math.abs(n) < 0.0005 ? 0 : n).toFixed(3);

function drawArrow(
  ctx: CanvasRenderingContext2D,
  a: Pixel,
  b: Pixel,
  color: string,
  label: string,
  side: number,
) {
  const dx = b[0] - a[0],
    dy = b[1] - a[1],
    len = Math.hypot(dx, dy);
  if (len < 0.7) return;
  const ux = dx / len,
    uy = dy / len,
    tip = Math.min(9, len / 2),
    wing = tip * 0.5;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(...a);
  ctx.lineTo(...b);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(...b);
  ctx.lineTo(b[0] - ux * tip - uy * wing, b[1] - uy * tip + ux * wing);
  ctx.lineTo(b[0] - ux * tip + uy * wing, b[1] - uy * tip - ux * wing);
  ctx.closePath();
  ctx.fill();
  if (len < 27) return;
  const x = a[0] + dx * 0.54 - uy * 8 * side,
    y = a[1] + dy * 0.54 + ux * 8 * side;
  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "italic 600 12px system-ui, sans-serif";
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#ffffffec";
  ctx.strokeText(label, x, y);
  ctx.fillText(label, x, y);
  ctx.restore();
}

// Q∥ is a magnitude. The main radial map can show O→Q, but connecting folded
// endpoint projections would misrepresent kᵢ and k_f. Resolve both vectors
// in their actual scattering plane for the separate, angle-preserving diagram.
function ScatteringPlane(props: { triangle: ScatteringTriangle }) {
  const scale = 11,
    origin = [50, 61] as const;
  const f = () => [origin[0] + props.triangle.k * scale, origin[1]];
  const source = () => [
    origin[0] - props.triangle.k * scale * Math.cos((props.triangle.angle * Math.PI) / 180),
    origin[1] - props.triangle.k * scale * Math.sin((props.triangle.angle * Math.PI) / 180),
  ];
  const q = () => [f()[0] + source()[0] - origin[0], f()[1] + source()[1] - origin[1]];
  return (
    <div class="scattering-inset" aria-label="散乱面の入射・出射・Qベクトル">
      <svg viewBox="0 0 141 77" role="img" aria-label="散乱面内の入射・出射・Qベクトル">
        <defs>
          {Object.entries(vectorColors).map(([key, color]) => (
            <marker
              id={"scat-head-" + key}
              markerWidth="5"
              markerHeight="5"
              refX="4"
              refY="2.5"
              orient="auto"
            >
              <path d="M0 0 L5 2.5 L0 5 Z" fill={color} />
            </marker>
          ))}
        </defs>
        <line
          x1={source()[0]}
          y1={source()[1]}
          x2={origin[0]}
          y2={origin[1]}
          stroke={vectorColors.incident}
          stroke-width="2"
          marker-end="url(#scat-head-incident)"
        />
        <line
          x1={origin[0]}
          y1={origin[1]}
          x2={f()[0]}
          y2={f()[1]}
          stroke={vectorColors.outgoing}
          stroke-width="2"
          marker-end="url(#scat-head-outgoing)"
        />
        {Math.hypot(...props.triangle.q) > 1e-6 && (
          <line
            x1={origin[0]}
            y1={origin[1]}
            x2={q()[0]}
            y2={q()[1]}
            stroke={vectorColors.q}
            stroke-width="2"
            marker-end="url(#scat-head-q)"
          />
        )}
      </svg>
      <span>
        散乱面 · 散乱角 {props.triangle.angle.toFixed(2)}°
        <small>入射の終点と出射の始点が原点です。</small>
      </span>
    </div>
  );
}

export function ReciprocalProjection(props: {
  sample: Sample;
  plane: Projection;
  frame: ReciprocalFrame;
  pose: Pose;
  mount?: SampleMount;
  inPlaneOptics?: boolean;
  wavelength: number;
  braggLabel?: string;
  zoom: MapZoom;
  coplanar: boolean;
  onZoom: (bounds: MapBounds) => void;
  limit: number;
  lattice: Reflection[];
  selected?: Reflection;
  axis: QRows;
  planned: QRows;
  plannedRegion?: Vec[];
  plannedRegions?: Vec[][];
  acquired: QRows;
  acquiredRegion?: Vec[];
  acquiredRegions?: Vec[][];
  detectorArc?: Vec[];
  triangle: ScatteringTriangle;
  showTriangle: boolean;
  onPick: (r: Reflection) => void;
}) {
  let canvas!: HTMLCanvasElement;
  const [size, setSize] = createSignal([640, 330]);
  const [gesture, setGesture] = createSignal<
    { id: number; start: Pixel; end: Pixel } | undefined
  >();
  const [hover, setHover] = createSignal<MapHover>();
  const hasHoverTip = createMemo(() => Boolean(hover() && !gesture()));
  const hoveredReflection = createMemo(() => {
    const h = hover();
    return h?.kind === "reflection" ? h.r : undefined;
  });
  const rotation = createMemo(() =>
    props.frame === "lab" ? sampleRotationMatrix(props.pose, props.mount) : undefined,
  );
  const viewport = createMemo(() => {
    const [w, h] = size(),
      l = 45,
      t = 17,
      r = w - 17,
      b = h - 38;
    let xmax = props.limit + 0.4,
      xmin = props.plane === "radial" ? -0.28 : -xmax;
    let ymin = props.plane === "xy" ? -xmax : -0.28,
      ymax = xmax;
    if (typeof props.zoom === "object") {
      ({ xmin, xmax, ymin, ymax } = props.zoom);
    } else if (
      props.zoom === "plan" &&
      (props.planned.length || props.plannedRegion?.length || props.plannedRegions?.length)
    ) {
      const rot = rotation();
      let left = Infinity,
        right = -Infinity,
        lower = Infinity,
        upper = -Infinity;
      const includePoint = (q: Vec) => {
        const [x, y] = projectQ(rot ? applyRotation(rot, q) : q, props.plane);
        left = Math.min(left, x);
        right = Math.max(right, x);
        lower = Math.min(lower, y);
        upper = Math.max(upper, y);
      };
      for (const row of props.planned) for (const q of row) includePoint(q);
      if (props.plannedRegions?.length) {
        for (const poly of props.plannedRegions) for (const q of poly) includePoint(q);
      } else if (props.plannedRegion) {
        for (const q of props.plannedRegion) includePoint(q);
      }
      const sx = Math.max(0.04, (right - left) * 1.35),
        sy = Math.max(0.04, (upper - lower) * 1.35);
      const unit = Math.max(sx / (r - l), sy / (b - t));
      xmin = (left + right) / 2 - (unit * (r - l)) / 2;
      xmax = (left + right) / 2 + (unit * (r - l)) / 2;
      ymin = (lower + upper) / 2 - (unit * (b - t)) / 2;
      ymax = (lower + upper) / 2 + (unit * (b - t)) / 2;
    }
    const s = Math.min((r - l) / (xmax - xmin), (b - t) / (ymax - ymin));
    const ox = l + (r - l - (xmax - xmin) * s) / 2 - xmin * s,
      oy = b - (b - t - (ymax - ymin) * s) / 2 + ymin * s;
    return {
      w,
      h,
      l,
      t,
      r,
      b,
      s,
      ox,
      oy,
      X: (x: number) => ox + x * s,
      Y: (y: number) => oy - y * s,
      xmin,
      xmax,
      ymin,
      ymax,
    };
  });
  const k = createMemo(() => props.triangle.k);
  const latticeEntries = createMemo(() =>
    props.lattice.map((r) => ({
      r,
      color: domainColor(props.sample, r.phase, r.domain),
      radius: Math.min(3.7, Math.max(1.5, 1.25 + 0.42 * Math.log10(1 + r.amplitude))),
    })),
  );
  const projected = createMemo(() => {
    const plane = props.plane;
    return latticeEntries()
      .filter((entry) => isOnSampleSection(entry.r.q, plane))
      .map((entry) => ({ ...entry, xy: projectQ(entry.r.q, plane) }));
  });
  let observer: ResizeObserver | undefined;
  let hoverFrame = 0,
    pendingHover: Pixel | undefined,
    lastVisibleCount = "",
    lastRegionFlag = "",
    lastArcFlag = "";
  let backdropCanvas: HTMLCanvasElement | undefined,
    staticBgCanvas: HTMLCanvasElement | undefined;
  // Cache the grid, limit boundary, blind region and axis labels separately from
  // the specimen lattice so Live mode can rotate 3D reflections at 60 fps.
  const backdrop = createMemo(() => {
    const v = viewport(),
      plane = props.plane,
      d = Math.min(devicePixelRatio, 2);
    if (!backdropCanvas) backdropCanvas = document.createElement("canvas");
    const base = backdropCanvas;
    const pw = Math.round(v.w * d),
      ph = Math.round(v.h * d);
    if (base.width !== pw) base.width = pw;
    if (base.height !== ph) base.height = ph;
    const ctx = base.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(d, d);
    ctx.fillStyle = "#f8f9fc";
    ctx.fillRect(0, 0, v.w, v.h);
    ctx.beginPath();
    ctx.save();
    ctx.rect(v.X(v.xmin), v.Y(v.ymax), (v.xmax - v.xmin) * v.s, (v.ymax - v.ymin) * v.s);
    ctx.clip();
    ctx.beginPath();
    const start = plane === "radial" ? -Math.PI / 2 : -Math.PI;
    const end = plane === "xy" ? Math.PI : 0;
    ctx.moveTo(v.ox, v.oy);
    ctx.arc(v.ox, v.oy, props.limit * v.s, start, end);
    ctx.closePath();
    ctx.fillStyle = "#f2f4f9";
    ctx.fill();
    if (props.coplanar) {
      // Clip the two k-radius discs to the model angle limit and upper surface.
      // The radial projection folds the left and right discs onto the positive one.
      ctx.save();
      ctx.clip();
      const kr = k() * v.s;
      for (const sign of plane === "radial" ? [1] : [-1, 1]) {
        ctx.beginPath();
        ctx.arc(v.ox + sign * kr, v.oy, kr, Math.PI, 2 * Math.PI);
        ctx.closePath();
        ctx.fillStyle = "#c9cdd5";
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "#949ca9";
        ctx.stroke();
      }
      ctx.restore();
      ctx.beginPath();
      ctx.moveTo(v.ox, v.oy);
      ctx.arc(v.ox, v.oy, props.limit * v.s, start, end);
      ctx.closePath();
    }
    ctx.strokeStyle = "#7f96c2";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
    ctx.font = "11px ui-monospace, monospace";
    ctx.fillStyle = "#595959";
    ctx.lineWidth = 0.7;
    const ideal = 52 / v.s,
      decade = 10 ** Math.floor(Math.log10(ideal));
    const step = ([1, 2, 5, 10].find((n) => n * decade >= ideal) ?? 10) * decade;
    for (const axis of ["x", "y"] as const) {
      const horizontal = axis === "x",
        min = horizontal ? v.xmin : v.ymin,
        max = horizontal ? v.xmax : v.ymax;
      for (let j = Math.ceil(min / step); j <= Math.floor(max / step); j++) {
        const i = Number((j * step).toPrecision(10));
        ctx.strokeStyle = i === 0 ? "#7f96c2" : "#e8eaf1";
        ctx.beginPath();
        if (horizontal) {
          ctx.moveTo(v.X(i), v.Y(v.ymin));
          ctx.lineTo(v.X(i), v.Y(v.ymax));
          ctx.stroke();
          ctx.textAlign = "center";
          ctx.fillText(String(i), v.X(i), v.Y(v.ymin) + 15);
        } else {
          ctx.moveTo(v.X(v.xmin), v.Y(i));
          ctx.lineTo(v.X(v.xmax), v.Y(i));
          ctx.stroke();
          ctx.textAlign = "right";
          ctx.fillText(String(i), v.X(v.xmin) - 7, v.Y(i) + 4);
        }
      }
    }
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(projectionAxes[plane][0] + " (Å⁻¹)", (v.X(v.xmin) + v.X(v.xmax)) / 2, v.h - 6);
    ctx.save();
    ctx.translate(Math.max(12, v.X(v.xmin) - 27), (v.Y(v.ymin) + v.Y(v.ymax)) / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(projectionAxes[plane][1] + " (Å⁻¹)", 0, 0);
    ctx.restore();
    return { canvas: base };
  });
  const background = createMemo(() => {
    const gridCanvas = backdrop().canvas;
    if (props.frame === "lab") return { canvas: gridCanvas };
    const v = viewport();
    if (!staticBgCanvas) staticBgCanvas = document.createElement("canvas");
    const base = staticBgCanvas;
    if (base.width !== gridCanvas.width) base.width = gridCanvas.width;
    if (base.height !== gridCanvas.height) base.height = gridCanvas.height;
    const ctx = base.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(gridCanvas, 0, 0);
    ctx.scale(base.width / v.w, base.height / v.h);
    ctx.save();
    ctx.beginPath();
    ctx.rect(v.X(v.xmin), v.Y(v.ymax), (v.xmax - v.xmin) * v.s, (v.ymax - v.ymin) * v.s);
    ctx.clip();
    for (const { r, color, radius, xy } of projected()) {
      if (r.grade) {
        const pBot = projectQ(r.grade.qBottom, props.plane);
        const pTop = projectQ(r.grade.qTop, props.plane);
        const x0 = v.X(pBot[0]),
          y0 = v.Y(pBot[1]),
          x1 = v.X(pTop[0]),
          y1 = v.Y(pTop[1]);
        const grad = ctx.createLinearGradient(x0, y0, x1, y1);
        grad.addColorStop(0, color + "dd");
        grad.addColorStop(1, color + "55");
        ctx.save();
        ctx.strokeStyle = grad;
        ctx.lineCap = "round";
        ctx.lineWidth = Math.max(3, radius * 2.1);
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.72;
        ctx.beginPath();
        ctx.arc(v.X(xy[0]), v.Y(xy[1]), radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
    return { canvas: base };
  });
  function draw() {
    if (!canvas) return;
    const v = viewport(),
      base = background().canvas,
      rot = rotation(),
      plane = props.plane;
    if (canvas.width !== base.width) canvas.width = base.width;
    if (canvas.height !== base.height) canvas.height = base.height;
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(base, 0, 0);
    ctx.scale(canvas.width / v.w, canvas.height / v.h);
    const framePixel = (q: Vec) => {
      const [x, y] = projectQ(q, plane);
      return [v.X(x), v.Y(y)] as const;
    };
    const pixel = (q: Vec) => framePixel(rot ? applyRotation(rot, q) : q);
    ctx.save();
    ctx.beginPath();
    ctx.rect(v.X(v.xmin), v.Y(v.ymax), v.s * (v.xmax - v.xmin), v.s * (v.ymax - v.ymin));
    ctx.clip();
    if (rot) {
      // Draw subtle rotating specimen reference axes (surface in-plane and normal) in Live mode.
      const guides: Vec[] =
        plane === "xy"
          ? [
              [-props.limit, 0, 0],
              [props.limit, 0, 0],
              [0, -props.limit, 0],
              [0, props.limit, 0],
            ]
          : plane === "yz"
            ? [
                [0, -props.limit, 0],
                [0, props.limit, 0],
                [0, 0, 0],
                [0, 0, props.limit],
              ]
            : [
                [-props.limit, 0, 0],
                [props.limit, 0, 0],
                [0, 0, 0],
                [0, 0, props.limit],
              ];
      ctx.save();
      ctx.strokeStyle = "#435ea566";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      for (let i = 0; i < guides.length; i += 2) {
        ctx.moveTo(...pixel(guides[i]));
        ctx.lineTo(...pixel(guides[i + 1]));
      }
      ctx.stroke();
      ctx.restore();
      const pad = 6 / v.s;
      const checkZ = plane === "xy" || (plane === "radial" && Boolean(props.inPlaneOptics));
      const checkX = plane === "yz";
      const m0 = rot[0],
        m1 = rot[1],
        m2 = rot[2];
      const m00 = m0[0],
        m01 = m0[1],
        m02 = m0[2],
        m10 = m1[0],
        m11 = m1[1],
        m12 = m1[2],
        m20 = m2[0],
        m21 = m2[1],
        m22 = m2[2];
      const entries = latticeEntries();
      let visibleCount = 0;
      for (let i = 0; i < entries.length; i++) {
        const { r, color, radius } = entries[i];
        const [rx, ry, rz] = r.q;
        // Compute only the out-of-plane component first to reject off-plane points early.
        const off = checkZ
          ? m02 * rx + m12 * ry + m22 * rz
          : checkX
            ? m00 * rx + m10 * ry + m20 * rz
            : m01 * rx + m11 * ry + m21 * rz;
        const offPlane = Math.abs(off);
        if (offPlane > LIVE_SLICE_TOLERANCE) continue;
        visibleCount++;
        const lx = checkX ? off : m00 * rx + m10 * ry + m20 * rz;
        const ly = checkZ || checkX ? m01 * rx + m11 * ry + m21 * rz : off;
        const lz = checkZ ? off : m02 * rx + m12 * ry + m22 * rz;
        const px = plane === "radial" ? Math.hypot(lx, ly) : plane === "yz" ? ly : lx;
        const py = plane === "xy" ? ly : lz;
        if (px < v.xmin - pad || px > v.xmax + pad || py < v.ymin - pad || py > v.ymax + pad)
          continue;
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.25 + 0.65 * (1 - offPlane / LIVE_SLICE_TOLERANCE);
        ctx.beginPath();
        ctx.arc(v.X(px), v.Y(py), radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      const countText = String(visibleCount);
      if (countText !== lastVisibleCount) {
        lastVisibleCount = countText;
        canvas.dataset.visibleCount = countText;
      }
    } else {
      const countText = String(projected().length);
      if (countText !== lastVisibleCount) {
        lastVisibleCount = countText;
        canvas.dataset.visibleCount = countText;
      }
    }
    const plannedPolys = props.plannedRegions?.length
      ? props.plannedRegions
      : props.plannedRegion && props.plannedRegion.length >= 3
        ? [props.plannedRegion]
        : [];
    const acquiredPolys = props.acquiredRegions?.length
      ? props.acquiredRegions
      : props.acquiredRegion && props.acquiredRegion.length >= 3
        ? [props.acquiredRegion]
        : [];
    const hasPlannedRegion = plannedPolys.some((poly) => poly.length >= 3);
    const hasAcquiredRegion = acquiredPolys.some((poly) => poly.length >= 3);
    const regionFlag = hasPlannedRegion ? "1" : "0";
    if (regionFlag !== lastRegionFlag) {
      lastRegionFlag = regionFlag;
      canvas.dataset.hasPlannedRegion = regionFlag;
    }
    const drawRegion = (
      poly: Vec[],
      fill: string,
      stroke: string,
      width: number,
      dash: readonly number[],
    ) => {
      if (poly.length < 3) return;
      ctx.save();
      ctx.beginPath();
      poly.forEach((q, i) => {
        const p = pixel(q);
        if (i === 0) ctx.moveTo(...p);
        else ctx.lineTo(...p);
      });
      ctx.closePath();
      // In radial (Q∥) projection, Qx folding around 0 can self-intersect symmetric RSM regions.
      if (plane !== "radial") {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.setLineDash([...dash]);
      ctx.stroke();
      ctx.restore();
    };
    for (const poly of plannedPolys) drawRegion(poly, "#1c31771c", "#1c3177", 1.9, [6, 3]);
    for (const poly of acquiredPolys) drawRegion(poly, "#b8480d1e", "#b8480d", 1.8, []);
    const strainGuide =
      props.frame === "sample" && (plane === "xz" || plane === "radial")
        ? strainRelaxationGuide(props.sample, props.wavelength)
        : undefined;
    if (strainGuide) {
      ctx.save();
      ctx.lineWidth = 1.25;
      // Coherent line (R = 0%, constant Qx)
      ctx.strokeStyle = "#435ea5bb";
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(v.X(strainGuide.coherentStart[0]), v.Y(strainGuide.coherentStart[1]));
      ctx.lineTo(v.X(strainGuide.coherentEnd[0]), v.Y(strainGuide.coherentEnd[1]));
      ctx.stroke();
      // Relaxation line (R = 100%, constant Qx / Qz)
      ctx.strokeStyle = "#0d9488bb";
      ctx.setLineDash([6, 3]);
      ctx.beginPath();
      ctx.moveTo(v.X(strainGuide.relaxStart[0]), v.Y(strainGuide.relaxStart[1]));
      ctx.lineTo(v.X(strainGuide.relaxEnd[0]), v.Y(strainGuide.relaxEnd[1]));
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = "600 10px system-ui, sans-serif";
      const plotRight = v.w - v.r;
      const plotBottom = v.h - v.b;
      const cohX = v.X(strainGuide.coherentStart[0]);
      const cohY = v.Y(strainGuide.coherentStart[1]);
      if (cohX > v.l + 8 && cohX < plotRight - 8 && cohY > v.t + 8 && cohY < plotBottom - 6) {
        ctx.fillStyle = "#435ea5";
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        ctx.fillText("R=0% 歪み", cohX + 4, cohY - 12);
      }
      const relX = v.X(strainGuide.relaxStart[0]);
      const relY = v.Y(strainGuide.relaxStart[1]);
      if (relX > v.l + 20 && relX < plotRight - 8 && relY > v.t + 8 && relY < plotBottom - 6) {
        ctx.fillStyle = "#0d9488";
        ctx.textAlign = "right";
        ctx.textBaseline = "top";
        ctx.fillText("R=100% 緩和", relX - 4, relY - 12);
      }
      ctx.restore();
    }
    for (const [rows, color, width, dash] of [
      [props.axis, "#595959", 1.6, [4, 3]],
      [props.acquired, hasAcquiredRegion ? "#b8480d40" : "#b8480d", hasAcquiredRegion ? 0.85 : 2.6, []],
      [
        props.planned,
        hasPlannedRegion ? "#1c317750" : "#1c3177",
        hasPlannedRegion ? 0.95 : 3.2,
        hasPlannedRegion ? [4, 4] : [7, 3],
      ],
    ] as const) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash([...dash]);
      ctx.beginPath();
      for (const row of rows)
        row.forEach((q, i) => {
          const p = pixel(q);
          if (i === 0) ctx.moveTo(...p);
          else ctx.lineTo(...p);
        });
      ctx.stroke();
    }
    ctx.setLineDash([]);
    const arc = props.detectorArc;
    const hasArc = Boolean(arc && arc.length >= 2);
    const arcFlag = hasArc ? "1" : "0";
    if (arcFlag !== lastArcFlag) {
      lastArcFlag = arcFlag;
      canvas.dataset.hasDetectorArc = arcFlag;
    }
    if (hasArc) {
      ctx.save();
      ctx.strokeStyle = "#007384";
      ctx.lineWidth = 3;
      ctx.beginPath();
      arc!.forEach((q, i) => {
        const p = pixel(q);
        if (i === 0) ctx.moveTo(...p);
        else ctx.lineTo(...p);
      });
      ctx.stroke();
      for (const endQ of [arc![0], arc![arc!.length - 1]]) {
        const [ex, ey] = pixel(endQ);
        ctx.fillStyle = "#fff";
        ctx.strokeStyle = "#007384";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(ex, ey, 2.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
    const first = props.planned[0]?.[0],
      last = props.planned.at(-1)?.at(-1);
    if (first && last) {
      const a = pixel(first),
        b = pixel(last);
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 36) {
        for (const [pos, label] of [
          [a, "開始"],
          [b, "終了"],
        ] as const) {
          const [x, y] = pos;
          ctx.strokeStyle = "#1c3177";
          ctx.fillStyle = "#fff";
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
          ctx.fill();
          ctx.stroke();
          const tx = x + 32 > v.X(v.xmax) ? x - 30 : x + 7;
          ctx.fillStyle = "#fffffff0";
          ctx.fillRect(tx - 1, y - 8, 24, 14);
          ctx.fillStyle = "#1c3177";
          ctx.font = "600 10px system-ui,sans-serif";
          ctx.fillText(label, tx, y + 3);
        }
      }
    }
    const hovered = hoveredReflection();
    if (hovered && hovered !== props.selected) {
      const p = pixel(hovered.q);
      ctx.strokeStyle = "#435ea5";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(...p, 6, 0, 2 * Math.PI);
      ctx.stroke();
    }
    if (props.selected) {
      const selectedQ = rot ? applyRotation(rot, props.selected.q) : props.selected.q;
      const visible = rot
        ? isOnOpticalPlane(selectedQ, plane, Boolean(props.inPlaneOptics))
        : isOnSampleSection(selectedQ, plane);
      if (visible) {
        const p = framePixel(selectedQ);
        ctx.strokeStyle = "#173c56";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(...p, 7, 0, 2 * Math.PI);
        ctx.stroke();
        const label = reflectionName(props.sample, props.selected, true);
        ctx.font = "600 11px system-ui, sans-serif";
        const width = ctx.measureText(label).width;
        const tx = p[0] + width + 13 > v.X(v.xmax) ? p[0] - width - 10 : p[0] + 10;
        const ty = p[1] < v.Y(v.ymax) + 15 ? p[1] + 16 : p[1] - 8;
        ctx.fillStyle = "#fffffff0";
        ctx.fillRect(tx - 3, ty - 11, width + 6, 15);
        ctx.fillStyle = "#263d46";
        ctx.fillText(label, tx, ty);
      }
    }
    if (props.showTriangle) {
      const t = props.triangle,
        o = framePixel([0, 0, 0]),
        tip = framePixel(t.q);
      if (plane !== "radial") {
        const f = framePixel(t.outgoing);
        drawArrow(ctx, framePixel(t.centre), o, vectorColors.incident, "kᵢ", -1);
        drawArrow(ctx, o, f, vectorColors.outgoing, "kf", 1);
      }
      drawArrow(ctx, o, tip, vectorColors.q, "Q", -1);
    }
    const [x, y] = framePixel(props.triangle.q);
    ctx.strokeStyle = "#202e30";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x - 7, y);
    ctx.lineTo(x + 7, y);
    ctx.moveTo(x, y - 7);
    ctx.lineTo(x, y + 7);
    ctx.stroke();
    const g = gesture();
    if (g && Math.hypot(g.end[0] - g.start[0], g.end[1] - g.start[1]) > 5) {
      ctx.fillStyle = "#435ea528";
      ctx.strokeStyle = "#1c3177";
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 3]);
      ctx.fillRect(...g.start, g.end[0] - g.start[0], g.end[1] - g.start[1]);
      ctx.strokeRect(...g.start, g.end[0] - g.start[0], g.end[1] - g.start[1]);
    }
    ctx.restore();
  }
  onSettled(() => {
    observer = new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect();
      // During a panel switch, both chart margins can briefly exceed its layout box.
      if (rect.width > 62 && rect.height > 55) setSize([rect.width, rect.height]);
    });
    observer.observe(canvas);
    untrack(draw);
  });
  onCleanup(() => {
    observer?.disconnect();
    cancelAnimationFrame(hoverFrame);
  });
  createEffect(
    () => [
      background(),
      rotation(),
      props.inPlaneOptics,
      props.lattice,
      props.sample,
      props.axis,
      props.planned,
      props.plannedRegion,
      props.plannedRegions,
      props.acquired,
      props.acquiredRegion,
      props.acquiredRegions,
      props.detectorArc,
      props.triangle,
      props.showTriangle,
      gesture(),
      hoveredReflection(),
      props.selected,
    ],
    () => untrack(draw),
  );
  function pointerPosition(e: PointerEvent): [number, number] {
    if (e.target === canvas) return [e.offsetX, e.offsetY];
    const rect = canvas.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  }
  function clampPoint([x, y]: Pixel): Pixel {
    const v = viewport();
    return [
      Math.max(v.X(v.xmin), Math.min(v.X(v.xmax), x)),
      Math.max(v.Y(v.ymax), Math.min(v.Y(v.ymin), y)),
    ];
  }
  function findReflection(
    [x, y]: Pixel,
    maxDistance = 12,
  ): { r: Reflection; q: Vec; coincident: Reflection[] } | undefined {
    const v = viewport(),
      rot = rotation(),
      plane = props.plane,
      inPlane = Boolean(props.inPlaneOptics);
    let best: { r: Reflection; q: Vec; px: number; py: number } | undefined,
      min = maxDistance,
      depth = Infinity;
    const tq = props.triangle.q;
    const candidates: { r: Reflection; px: number; py: number }[] = [];
    if (rot) {
      const checkZ = plane === "xy" || (plane === "radial" && inPlane);
      const checkX = plane === "yz";
      const m0 = rot[0],
        m1 = rot[1],
        m2 = rot[2];
      const m00 = m0[0],
        m01 = m0[1],
        m02 = m0[2],
        m10 = m1[0],
        m11 = m1[1],
        m12 = m1[2],
        m20 = m2[0],
        m21 = m2[1],
        m22 = m2[2];
      for (let i = 0; i < props.lattice.length; i++) {
        const r = props.lattice[i];
        const [rx, ry, rz] = r.q;
        const off = checkZ
          ? m02 * rx + m12 * ry + m22 * rz
          : checkX
            ? m00 * rx + m10 * ry + m20 * rz
            : m01 * rx + m11 * ry + m21 * rz;
        if (Math.abs(off) > LIVE_SLICE_TOLERANCE) continue;
        const lx = checkX ? off : m00 * rx + m10 * ry + m20 * rz;
        const ly = checkZ || checkX ? m01 * rx + m11 * ry + m21 * rz : off;
        const lz = checkZ ? off : m02 * rx + m12 * ry + m22 * rz;
        const px = plane === "radial" ? Math.hypot(lx, ly) : plane === "yz" ? ly : lx;
        const py = plane === "xy" ? ly : lz;
        if (px < v.xmin || px > v.xmax || py < v.ymin || py > v.ymax) continue;
        const distance = Math.hypot(v.X(px) - x, v.Y(py) - y);
        if (distance <= maxDistance + 1e-6) candidates.push({ r, px, py });
        if (distance > min + 1e-6) continue;
        const d = Math.hypot(lx - tq[0], ly - tq[1], lz - tq[2]);
        if (distance < min - 1e-6 || (Math.abs(distance - min) < 1e-6 && d < depth)) {
          best = { r, q: [lx, ly, lz], px, py };
          min = distance;
          depth = d;
        }
      }
    } else {
      for (const { r, xy } of projected()) {
        if (xy[0] < v.xmin || xy[0] > v.xmax || xy[1] < v.ymin || xy[1] > v.ymax) continue;
        const distance = Math.hypot(v.X(xy[0]) - x, v.Y(xy[1]) - y);
        if (distance <= maxDistance + 1e-6) candidates.push({ r, px: xy[0], py: xy[1] });
        if (distance > min + 1e-6) continue;
        const d = Math.hypot(r.q[0] - tq[0], r.q[1] - tq[1], r.q[2] - tq[2]);
        if (distance < min - 1e-6 || (Math.abs(distance - min) < 1e-6 && d < depth)) {
          best = { r, q: r.q, px: xy[0], py: xy[1] };
          min = distance;
          depth = d;
        }
      }
    }
    if (!best) return undefined;
    const coincident = candidates
      .filter((c) => c.r !== best!.r && Math.hypot(c.px - best!.px, c.py - best!.py) < 0.015)
      .map((c) => c.r);
    return { r: best.r, q: best.q, coincident };
  }
  function pick(point: Pixel) {
    const found = findReflection(point);
    if (found) props.onPick(found.r);
  }
  function updateHover(pos: Pixel) {
    const inside = clampPoint(pos);
    if (Math.hypot(inside[0] - pos[0], inside[1] - pos[1]) > 1) {
      setHover(undefined);
      return;
    }
    const found = findReflection(pos, 8);
    if (found) {
      setHover({
        kind: "reflection",
        px: pos[0],
        py: pos[1],
        r: found.r,
        q: found.q,
        coincident: found.coincident,
      });
      return;
    }
    const v = viewport();
    setHover({
      kind: "coord",
      px: pos[0],
      py: pos[1],
      x: (pos[0] - v.ox) / v.s,
      y: (v.oy - pos[1]) / v.s,
    });
  }
  function tipStyle(px: number, py: number) {
    const v = viewport();
    const flipX = px > v.w * 0.62,
      flipY = py >= 74;
    const tx = flipX ? px - 12 : px + 12,
      ty = flipY ? py - 12 : py + 12;
    return {
      transform: `translate3d(${tx}px, ${ty}px, 0) translate(${flipX ? "-100%" : "0"}, ${flipY ? "-100%" : "0"})`,
    };
  }
  function finish(e: PointerEvent) {
    const g = gesture();
    if (!g || g.id !== e.pointerId) return;
    const actual = pointerPosition(e),
      end = clampPoint(actual),
      v = viewport();
    setGesture(undefined);
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    if (Math.hypot(actual[0] - g.start[0], actual[1] - g.start[1]) <= 5) {
      pick(actual);
      return;
    }
    if (Math.abs(end[0] - g.start[0]) < 6 || Math.abs(end[1] - g.start[1]) < 6) return;
    const xmin = (Math.min(end[0], g.start[0]) - v.ox) / v.s,
      xmax = (Math.max(end[0], g.start[0]) - v.ox) / v.s;
    const ymin = (v.oy - Math.max(end[1], g.start[1])) / v.s,
      ymax = (v.oy - Math.min(end[1], g.start[1])) / v.s;
    if (Math.min(xmax - xmin, ymax - ymin) > 1e-7) props.onZoom({ xmin, xmax, ymin, ymax });
  }
  return (
    <>
      <canvas
        class="recip-projection"
        aria-label={
          props.frame === "lab"
            ? "実験室座標系の逆格子マップ（試料回転連動）。クリックで反射点を選択、ドラッグで範囲を拡大"
            : "試料座標系の逆格子マップ。クリックで反射点を選択、ドラッグで範囲を拡大"
        }
        data-frame={props.frame}
        data-view-xmin={viewport().xmin}
        data-view-xmax={viewport().xmax}
        data-view-ymin={viewport().ymin}
        data-view-ymax={viewport().ymax}
        ref={(e) => {
          canvas = e;
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0 || gesture()) return;
          const start = pointerPosition(e),
            inside = clampPoint(start);
          if (Math.hypot(inside[0] - start[0], inside[1] - start[1]) > 1) return;
          cancelAnimationFrame(hoverFrame);
          hoverFrame = 0;
          pendingHover = undefined;
          setHover(undefined);
          canvas.setPointerCapture(e.pointerId);
          setGesture({ id: e.pointerId, start, end: start });
        }}
        onPointerMove={(e) => {
          const pos = pointerPosition(e);
          const g = gesture();
          if (g?.id === e.pointerId) {
            setGesture({ ...g, end: clampPoint(pos) });
            return;
          }
          if (e.pointerType !== "touch") {
            pendingHover = pos;
            if (!hoverFrame) {
              hoverFrame = requestAnimationFrame(() => {
                hoverFrame = 0;
                if (pendingHover && !gesture()) updateHover(pendingHover);
              });
            }
          }
        }}
        onPointerUp={finish}
        onPointerLeave={() => {
          cancelAnimationFrame(hoverFrame);
          hoverFrame = 0;
          pendingHover = undefined;
          setHover(undefined);
        }}
        onPointerCancel={() => {
          cancelAnimationFrame(hoverFrame);
          hoverFrame = 0;
          pendingHover = undefined;
          setGesture(undefined);
          setHover(undefined);
        }}
        onLostPointerCapture={() => setGesture(undefined)}
      />
      {hasHoverTip() && (
        <div
          class="hover-tip"
          role="tooltip"
          style={(() => {
            const h = hover();
            return h ? tipStyle(h.px, h.py) : undefined;
          })()}
        >
          <div
            class="hover-tip-title"
            style={{ display: hover()?.kind === "reflection" ? "flex" : "none" }}
          >
            <i
              style={{
                background:
                  hover()?.kind === "reflection"
                    ? domainColor(
                        props.sample,
                        (hover() as Extract<MapHover, { kind: "reflection" }>).r.phase,
                        (hover() as Extract<MapHover, { kind: "reflection" }>).r.domain,
                      )
                    : "transparent",
              }}
            />
            <strong>
              {hover()?.kind === "reflection"
                ? reflectionName(props.sample, (hover() as Extract<MapHover, { kind: "reflection" }>).r)
                : ""}
            </strong>
          </div>
          <div>
            {(() => {
              const h = hover();
              if (!h) return "";
              if (h.kind === "reflection") {
                const qLen = Math.hypot(...h.r.q);
                const d = (2 * Math.PI) / qLen;
                const share =
                  h.r.domainFraction !== undefined
                    ? ` · 体積分率 ${(h.r.domainFraction * 100).toFixed(1)}%`
                    : "";
                return `|F(hkl)|² = ${formatStructureFactor(h.r.fSquared)} e² · d = ${d.toFixed(4)} Å${share}`;
              }
              return `${projectionAxes[props.plane][0]} = ${fmtQ(h.x)}, ${projectionAxes[props.plane][1]} = ${fmtQ(h.y)} Å⁻¹`;
            })()}
          </div>
          <div
            style={{
              display: (() => {
                const h = hover();
                if (!h) return "none";
                const qLen =
                  h.kind === "reflection" ? Math.hypot(...h.r.q) : Math.hypot(h.x, h.y);
                return qLen > 1e-4 && braggTwoTheta(qLen, props.wavelength) !== undefined
                  ? "block"
                  : "none";
              })(),
            }}
          >
            {(() => {
              const h = hover();
              if (!h) return "";
              const qLen =
                h.kind === "reflection" ? Math.hypot(...h.r.q) : Math.hypot(h.x, h.y);
              if (qLen <= 1e-4) return "";
              const twoThetaB = braggTwoTheta(qLen, props.wavelength);
              if (twoThetaB === undefined) return "";
              const label = props.braggLabel ?? "2θB";
              return `${label} = ${twoThetaB.toFixed(3)}°`;
            })()}
          </div>
          <div>
            {(() => {
              const h = hover();
              if (!h) return "";
              if (h.kind === "reflection") return `Q = (${h.q.map(fmtQ).join(", ")}) Å⁻¹`;
              const len = Math.hypot(h.x, h.y);
              if (len <= 1e-4) return "";
              return `|Q| = ${len.toFixed(3)} Å⁻¹ · d = ${((2 * Math.PI) / len).toFixed(4)} Å`;
            })()}
          </div>
          <div
            style={{
              display: (() => {
                const h = hover();
                return h?.kind === "reflection" && h.coincident.length > 0 ? "block" : "none";
              })(),
            }}
          >
            {(() => {
              const h = hover();
              if (h?.kind !== "reflection" || !h.coincident.length) return "";
              const shown = h.coincident
                .slice(0, 3)
                .map((c) => reflectionName(props.sample, c, true))
                .join(", ");
              const more = h.coincident.length > 3 ? ` ほか${h.coincident.length - 3}件` : "";
              return `重複: ${shown}${more}`;
            })()}
          </div>
        </div>
      )}
      {props.showTriangle && props.plane === "radial" && (
        <ScatteringPlane triangle={props.triangle} />
      )}
    </>
  );
}
