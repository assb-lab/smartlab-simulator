import { sampleName, strainLabel } from "./stack.ts";
import { createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { axes, rad } from "./geometry.ts";
import {
  domainColor,
  formatStructureFactor,
  identifyPeak,
  reflectionName,
  type IdentifiedPeak,
} from "./reciprocal.ts";
import {
  compatibleOverlayScans,
  is1DOmegaRsm,
  is2DRsm,
  isInPlaneRsm,
  isRsmMode,
  modes,
  peakWidth,
  planSummary,
  rsm2DBroadening,
  rsmScanKind,
  type Scan,
} from "./scans.ts";

interface ProfileBounds {
  xmin: number;
  xmax: number;
  ymin?: number;
  ymax?: number;
}

interface ProfileHover {
  px: number;
  py: number;
  w: number;
  h: number;
  x: number;
  y: number;
  pointIndex: number;
  peak?: IdentifiedPeak;
}

interface RenderedBase {
  canvas: HTMLCanvasElement;
  w: number;
  h: number;
  l: number;
  r: number;
  t: number;
  b: number;
  xmin: number;
  xmax: number;
  ymin: number;
  ymax: number;
  map: boolean;
  xs: Float64Array;
  ys: Float64Array;
  monotonic: 1 | -1 | 0;
  X: (n: number) => number;
  Y: (n: number) => number;
  plotX: (x: number) => number;
  plotY: (y: number) => number;
}

function formatRate(rate: number) {
  if (!Number.isFinite(rate)) return "—";
  if (rate >= 1e4) return rate.toExponential(2);
  return rate >= 100 ? rate.toFixed(0) : rate.toFixed(1);
}

/** Shorten long overlay labels by eliding the middle while keeping both start and end recognizable. */
function ellipsizeMiddle(text: string, maxLen = 16): string {
  const chars = Array.from(text);
  if (chars.length <= maxLen) return text;
  const keep = maxLen - 1;
  const head = Math.ceil(keep * 0.55);
  const tail = keep - head;
  return chars.slice(0, head).join("") + "…" + chars.slice(chars.length - tail).join("");
}

/** Return [start, end) indices covering [lo, hi] in a monotonic array. */
function monotonicSlice(xs: Float64Array, dir: 1 | -1, lo: number, hi: number): [number, number] {
  const n = xs.length;
  if (dir === 1) {
    let a = 0,
      b = n;
    while (a < b) {
      const m = (a + b) >> 1;
      if (xs[m] < lo) a = m + 1;
      else b = m;
    }
    const start = Math.max(0, a - 1);
    a = start;
    b = n;
    while (a < b) {
      const m = (a + b) >> 1;
      if (xs[m] <= hi) a = m + 1;
      else b = m;
    }
    return [start, Math.min(n, a + 1)];
  }
  // Descending array: values >= hi come first, values >= lo end the range.
  let a = 0,
    b = n;
  while (a < b) {
    const m = (a + b) >> 1;
    if (xs[m] > hi) a = m + 1;
    else b = m;
  }
  const start = Math.max(0, a - 1);
  a = start;
  b = n;
  while (a < b) {
    const m = (a + b) >> 1;
    if (xs[m] >= lo) a = m + 1;
    else b = m;
  }
  return [start, Math.min(n, a + 1)];
}

function trace1DCurve(
  ctx: CanvasRenderingContext2D,
  xs: Float64Array,
  ys: Float64Array,
  monotonic: 1 | -1 | 0,
  xmin: number,
  xmax: number,
  plotWidth: number,
  X: (v: number) => number,
  Y: (v: number) => number,
) {
  const n = xs.length;
  if (!n) return undefined;
  const [start, end] = monotonic ? monotonicSlice(xs, monotonic, xmin, xmax) : [0, n];
  const count = end - start;
  if (count <= 0) return undefined;
  ctx.beginPath();
  let firstX = X(xs[start]),
    lastX = firstX;
  if (monotonic && count > plotWidth * 2) {
    // Draw per-pixel min/max envelopes for dense 1D scans without dropping sharp peaks.
    let started = false;
    let col = -1,
      colFirstY = 0,
      colMinY = 0,
      colMaxY = 0,
      colLastY = 0,
      colX = 0;
    const flush = () => {
      if (!started) {
        ctx.moveTo(colX, colFirstY);
        firstX = colX;
        started = true;
      } else {
        ctx.lineTo(colX, colFirstY);
      }
      if (colMinY !== colFirstY) ctx.lineTo(colX, colMinY);
      if (colMaxY !== colMinY) ctx.lineTo(colX, colMaxY);
      if (colLastY !== colMaxY) ctx.lineTo(colX, colLastY);
      lastX = colX;
    };
    for (let i = start; i < end; i++) {
      const sx = X(xs[i]),
        sy = Y(ys[i]);
      const pxCol = Math.round(sx);
      if (pxCol !== col) {
        if (col !== -1) flush();
        col = pxCol;
        colX = sx;
        colFirstY = colMinY = colMaxY = colLastY = sy;
      } else {
        if (sy < colMinY) colMinY = sy;
        if (sy > colMaxY) colMaxY = sy;
        colLastY = sy;
      }
    }
    if (col !== -1) flush();
  } else {
    for (let i = start; i < end; i++) {
      const sx = X(xs[i]),
        sy = Y(ys[i]);
      if (i === start) {
        ctx.moveTo(sx, sy);
        firstX = sx;
      } else ctx.lineTo(sx, sy);
      lastX = sx;
    }
  }
  return { firstX, lastX };
}

function rsmColorRgb(f: number): [number, number, number] {
  // Exact RGB equivalent of hsl(226deg, 57%, (94 - 65 * f)%).
  const l = Math.max(0.2, Math.min(0.96, 0.94 - 0.65 * Math.max(0, Math.min(1, f))));
  const s = 0.57;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const h = 226 / 60; // 3.7667 -> sector 3 (blue-indigo)
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = l - c / 2;
  return [Math.round(m * 255), Math.round((x + m) * 255), Math.round((c + m) * 255)];
}

export function Profile(props: {
  scan: Scan;
  scans?: Scan[];
  scanIndex?: number;
  selected: number;
  choose: (i: number) => void;
  selectScan?: (i: number) => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
}) {
  let canvas!: HTMLCanvasElement;
  const [size, setSize] = createSignal<[number, number]>([0, 0]);
  const [overlay, setOverlay] = createSignal(true);
  const [overlayOverrides, setOverlayOverrides] = createSignal<ReadonlyMap<Scan, boolean>>(
    new Map(),
  );
  createEffect(
    () => props.scanIndex,
    () => {
      setOverlayOverrides(new Map<Scan, boolean>());
    },
  );
  const availableOverlays = createMemo(() =>
    props.scans && props.scanIndex !== undefined
      ? compatibleOverlayScans(props.scans, props.scanIndex)
      : [],
  );
  const isOverlayEnabled = (entry: ReturnType<typeof compatibleOverlayScans>[number]) =>
    overlayOverrides().get(entry.scan) ?? entry.defaultVisible;
  const toggleOverlayEntry = (entry: ReturnType<typeof compatibleOverlayScans>[number]) => {
    const currentlyOn = isOverlayEnabled(entry);
    setOverlayOverrides((prev) => {
      const next = new Map(prev);
      next.set(entry.scan, !currentlyOn);
      return next;
    });
  };
  const activeOverlays = createMemo(() =>
    overlay() ? availableOverlays().filter((entry) => isOverlayEnabled(entry)) : [],
  );
  const [zoom, setZoom] = createSignal<{ key: string; bounds: ProfileBounds }>();
  const zoomKey = () => {
    const p = props.scan.plan;
    return `${p.mode}:${p.axis}:${p.range}:${p.start}:${p.end}:${p.stepStart ?? ""}:${p.stepEnd ?? ""}`;
  };
  const bounds = () => (zoom()?.key === zoomKey() ? zoom()?.bounds : undefined);
  type Pixel = { x: number; y: number };
  type Drag = { id: number; start: Pixel; end: Pixel };
  const [drag, setDrag] = createSignal<Drag>();
  const [hover, setHover] = createSignal<ProfileHover>();
  const hasHoverTip = createMemo(() => Boolean(hover() && !drag()));
  const hoverMarkKey = createMemo(() => {
    const h = hover();
    return h ? `${h.pointIndex}:${h.peak?.reflection.phase ?? ""}` : "";
  });
  const [logScale, setLogScale] = createSignal(true);
  const [smoothRsm, setSmoothRsm] = createSignal(true);
  let hoverFrame = 0,
    pendingHover: Pixel | undefined;
  let observer: ResizeObserver | undefined;
  let cachedBaseCanvas: HTMLCanvasElement | undefined;
  let cachedRsmScratch: HTMLCanvasElement | undefined;

  // Cache the static axes and plot curve/heatmap on an offscreen canvas so pointer hover
  // and point selection only blit the cached bitmap and draw lightweight overlays.
  const basePlot = createMemo<RenderedBase | undefined>(() => {
    const [w, h] = size();
    const sc = props.scan,
      data = sc.data;
    if (!w || !h || !data.length) return undefined;
    const d = Math.min(devicePixelRatio, 2),
      l = 51,
      r = w - 20,
      t = 18,
      b = h - 34;
    const pw = Math.round(w * d),
      ph = Math.round(h * d);
    if (!cachedBaseCanvas) cachedBaseCanvas = document.createElement("canvas");
    if (cachedBaseCanvas.width !== pw) cachedBaseCanvas.width = pw;
    if (cachedBaseCanvas.height !== ph) cachedBaseCanvas.height = ph;
    const ctx = cachedBaseCanvas.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, pw, ph);
    ctx.scale(d, d);
    ctx.font = "11px ui-monospace, monospace";
    ctx.lineWidth = 1;

    const map = isRsmMode(sc.plan.mode);
    const inPlaneMap = isInPlaneRsm(sc.plan);
    const twoDimMap = is2DRsm(sc.plan);
    const phiRad = sc.plan.base.phi * rad;
    const sinPhi = Math.sin(phiRad),
      cosPhi = Math.cos(phiRad);
    const isLog = logScale();
    const n = data.length;
    const xs = new Float64Array(n);
    const ys = new Float64Array(n);
    let xmin = Infinity,
      xmax = -Infinity,
      ymin = map ? Infinity : 0,
      ymax = -Infinity;
    let inc = true,
      dec = true;
    for (let i = 0; i < n; i++) {
      const p = data[i];
      const x = !map
        ? p.x
        : twoDimMap
          ? -p.q[0] * sinPhi + p.q[1] * cosPhi
          : p.q[0];
      const y = !map
        ? isLog
          ? Math.log10(Math.max(1, p.rate))
          : p.rate
        : inPlaneMap
          ? p.q[1]
          : p.q[2];
      xs[i] = x;
      ys[i] = y;
      if (x < xmin) xmin = x;
      if (x > xmax) xmax = x;
      if (map && y < ymin) ymin = y;
      if (y > ymax) ymax = y;
      if (i > 0) {
        if (x < xs[i - 1]) inc = false;
        if (x > xs[i - 1]) dec = false;
      }
    }
    const monotonic: 1 | -1 | 0 = !map && n > 1 ? (inc ? 1 : dec ? -1 : 0) : 0;
    const dataXSpan = Math.max(1e-6, xmax - xmin);
    const dataYSpan = Math.max(1e-6, ymax - ymin);
    const overlaySeries = !map
      ? activeOverlays().map((entry) => {
          const pts = entry.scan.data;
          const m = pts.length;
          const oxs = new Float64Array(m);
          const oys = new Float64Array(m);
          let oInc = true,
            oDec = true;
          for (let i = 0; i < m; i++) {
            const ox = pts[i].x;
            const oy = isLog ? Math.log10(Math.max(1, pts[i].rate)) : pts[i].rate;
            oxs[i] = ox;
            oys[i] = oy;
            if (oy > ymax) ymax = oy;
            if (i > 0) {
              if (ox < oxs[i - 1]) oInc = false;
              if (ox > oxs[i - 1]) oDec = false;
            }
          }
          const oMono: 1 | -1 | 0 = m > 1 ? (oInc ? 1 : oDec ? -1 : 0) : 0;
          return { entry, xs: oxs, ys: oys, monotonic: oMono };
        })
      : [];
    if (!map) {
      const { start, end } = planSummary(sc.plan);
      xmin = Math.min(start, end);
      xmax = Math.max(start, end);
      for (const { entry } of overlaySeries) {
        const s = planSummary(entry.scan.plan);
        xmin = Math.min(xmin, s.start, s.end);
        xmax = Math.max(xmax, s.start, s.end);
      }
    }
    const window = bounds();
    if (window) {
      xmin = window.xmin;
      xmax = window.xmax;
      if (map && window.ymin !== undefined && window.ymax !== undefined) {
        ymin = window.ymin;
        ymax = window.ymax;
      } else if (!map) {
        const [start, end] = monotonic ? monotonicSlice(xs, monotonic, xmin, xmax) : [0, n];
        let localMax = -Infinity;
        for (let i = start; i < end; i++)
          if (xs[i] >= xmin && xs[i] <= xmax && ys[i] > localMax) localMax = ys[i];
        for (const os of overlaySeries) {
          const [osStart, osEnd] = os.monotonic
            ? monotonicSlice(os.xs, os.monotonic, xmin, xmax)
            : [0, os.xs.length];
          for (let i = osStart; i < osEnd; i++)
            if (os.xs[i] >= xmin && os.xs[i] <= xmax && os.ys[i] > localMax) localMax = os.ys[i];
        }
        if (Number.isFinite(localMax)) ymax = localMax;
      }
    }
    if (xmin === xmax) {
      xmin -= 0.01;
      xmax += 0.01;
    }
    if (ymin === ymax) ymax = ymin + 0.01;
    if (!map) ymax = isLog ? Math.max(1, Math.ceil(ymax)) : ymax * 1.05;

    const plotWidth = r - l,
      plotHeight = b - t;
    const invX = plotWidth / (xmax - xmin),
      invY = plotHeight / (ymax - ymin);
    const X = (v: number) => l + (v - xmin) * invX;
    const Y = (v: number) => b - (v - ymin) * invY;
    const plotX = (px: number) => xmin + ((px - l) / plotWidth) * (xmax - xmin);
    const plotY = (py: number) => ymin + ((b - py) / plotHeight) * (ymax - ymin);

    const tickDigits = (span: number) =>
      Math.max(map ? 3 : 2, Math.min(12, Math.ceil(-Math.log10(span / 4))));
    const xDigits = tickDigits(xmax - xmin);
    const yDigits = map ? tickDigits(ymax - ymin) : 0;
    ctx.strokeStyle = "#e8eaf1";
    ctx.fillStyle = "#595959";
    ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const y = ymin + ((ymax - ymin) * i) / 4;
      ctx.beginPath();
      ctx.moveTo(l, Y(y));
      ctx.lineTo(r, Y(y));
      ctx.stroke();
      const label = map
        ? y.toFixed(yDigits)
        : (isLog ? 10 ** y : y).toLocaleString("en", {
            notation: "compact",
            maximumFractionDigits: 1,
          });
      ctx.fillText(label, l - 7, Y(y) + 3);
    }
    ctx.textAlign = "center";
    for (let i = 0; i <= 4; i++) {
      const x = xmin + ((xmax - xmin) * i) / 4;
      ctx.fillText(x.toFixed(xDigits), X(x), b + 15);
    }
    const mapXLabel = twoDimMap
      ? Math.abs(sc.plan.base.phi) < 1
        ? "Qy"
        : "Qχ"
      : "Qx";
    const mapYLabel = inPlaneMap ? "Qy" : "Qz";
    ctx.fillText(
      map
        ? `${mapXLabel}  (Å⁻¹)`
        : axes[sc.plan.axis].symbol + "  (" + axes[sc.plan.axis].unit + ")",
      (l + r) / 2,
      h - 3,
    );
    ctx.textAlign = "left";
    ctx.fillText(map ? `${mapYLabel} (Å⁻¹)` : "cps", 7, 12);

    if (map) {
      let rateMin = Infinity,
        rateMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const v = isLog ? Math.log10(Math.max(1, data[i].rate)) : data[i].rate;
        if (v < rateMin) rateMin = v;
        if (v > rateMax) rateMax = v;
      }
      const denom = rateMax - rateMin || 1;
      const summary = planSummary(sc.plan);
      const colCount = twoDimMap
        ? summary.bands * summary.channels * 0.8
        : is1DOmegaRsm(sc.plan)
          ? summary.points
          : summary.rows;
      const rowPoints = twoDimMap
        ? summary.points
        : is1DOmegaRsm(sc.plan)
          ? summary.bands * summary.channels
          : summary.points;
      const zoomX = Math.max(1, dataXSpan / Math.max(1e-6, xmax - xmin));
      const zoomY = Math.max(1, dataYSpan / Math.max(1e-6, ymax - ymin));
      const px = Math.max(3, (plotWidth / Math.max(1, colCount)) * 1.2 * zoomX),
        py = Math.max(3, (plotHeight / Math.max(1, rowPoints)) * 1.2 * zoomY);
      ctx.save();
      ctx.beginPath();
      ctx.rect(l, t, plotWidth, plotHeight);
      ctx.clip();
      if (smoothRsm() && plotWidth > 8 && plotHeight > 8) {
        // Normalized Gaussian kernel interpolation (Nadaraya-Watson splatting) on an offscreen grid.
        // Smooths skewed/curved RSM grids while preserving crisp boundaries outside measured Q space.
        const gw = Math.max(48, Math.min(240, Math.round(plotWidth * 0.7)));
        const gh = Math.max(40, Math.min(180, Math.round(plotHeight * 0.7)));
        const sx = Math.max(1.25, Math.min(12, ((px * gw) / plotWidth) * 0.72));
        const sy = Math.max(1.25, Math.min(12, ((py * gh) / plotHeight) * 0.72));
        const invSx2 = 1 / (sx * sx),
          invSy2 = 1 / (sy * sy);
        const radX = Math.ceil(sx * 2.4),
          radY = Math.ceil(sy * 2.4);
        const valSum = new Float32Array(gw * gh);
        const wSum = new Float32Array(gw * gh);
        const spanX = xmax - xmin,
          spanY = ymax - ymin;
        const scaleX = (gw - 1) / spanX,
          scaleY = (gh - 1) / spanY;
        for (let i = 0; i < n; i++) {
          const gx = (xs[i] - xmin) * scaleX;
          const gy = (ymax - ys[i]) * scaleY;
          if (gx < -radX || gx > gw - 1 + radX || gy < -radY || gy > gh - 1 + radY) continue;
          const v = isLog ? Math.log10(Math.max(1, data[i].rate)) : data[i].rate;
          const f = (v - rateMin) / denom;
          const x0 = Math.max(0, Math.floor(gx - radX));
          const x1 = Math.min(gw - 1, Math.ceil(gx + radX));
          const y0 = Math.max(0, Math.floor(gy - radY));
          const y1 = Math.min(gh - 1, Math.ceil(gy + radY));
          for (let y = y0; y <= y1; y++) {
            const dy = y - gy;
            const dy2 = dy * dy * invSy2;
            const rowOff = y * gw;
            for (let x = x0; x <= x1; x++) {
              const dx = x - gx;
              const d2 = dx * dx * invSx2 + dy2;
              if (d2 > 5.76) continue;
              const w = Math.exp(-0.5 * d2);
              const idx = rowOff + x;
              valSum[idx] += w * f;
              wSum[idx] += w;
            }
          }
        }
        if (!cachedRsmScratch) cachedRsmScratch = document.createElement("canvas");
        if (cachedRsmScratch.width !== gw) cachedRsmScratch.width = gw;
        if (cachedRsmScratch.height !== gh) cachedRsmScratch.height = gh;
        const sctx = cachedRsmScratch.getContext("2d")!;
        const img = sctx.createImageData(gw, gh);
        const pixels = img.data;
        for (let idx = 0; idx < gw * gh; idx++) {
          const w = wSum[idx];
          if (w < 0.08) continue;
          const [cr, cg, cb] = rsmColorRgb(valSum[idx] / w);
          const p = idx * 4;
          pixels[p] = cr;
          pixels[p + 1] = cg;
          pixels[p + 2] = cb;
          pixels[p + 3] = Math.min(255, Math.round(Math.min(1, (w - 0.08) / 0.16) * 255));
        }
        sctx.putImageData(img, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(cachedRsmScratch, l, t, plotWidth, plotHeight);
      } else {
        // Paint low-intensity cells first and peaks second so overlapping bands/sectors never obscure Bragg spots.
        for (let pass = 0; pass < 2; pass++) {
          for (let i = 0; i < n; i++) {
            const v = isLog ? Math.log10(Math.max(1, data[i].rate)) : data[i].rate;
            const f = (v - rateMin) / denom;
            if (pass === 0 ? f > 0.12 : f <= 0.12) continue;
            ctx.fillStyle = `hsl(226 57% ${94 - 65 * f}%)`;
            ctx.fillRect(X(xs[i]) - px / 2, Y(ys[i]) - py / 2, px, py);
          }
        }
      }
      ctx.restore();
    } else {
      ctx.save();
      ctx.beginPath();
      ctx.rect(l, t, plotWidth, plotHeight);
      ctx.clip();
      // Draw historical overlay traces underneath the active curve in oldest-to-newest order.
      for (let idx = overlaySeries.length - 1; idx >= 0; idx--) {
        const os = overlaySeries[idx];
        const traced = trace1DCurve(ctx, os.xs, os.ys, os.monotonic, xmin, xmax, plotWidth, X, Y);
        if (!traced) continue;
        ctx.save();
        ctx.lineWidth = 1.45;
        ctx.globalAlpha = 0.82;
        ctx.strokeStyle = os.entry.color;
        ctx.stroke();
        ctx.restore();
      }
      const activeTraced = trace1DCurve(ctx, xs, ys, monotonic, xmin, xmax, plotWidth, X, Y);
      if (activeTraced) {
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = "#435ea5";
        ctx.stroke();
        ctx.lineTo(activeTraced.lastX, b);
        ctx.lineTo(activeTraced.firstX, b);
        ctx.closePath();
        const gradient = ctx.createLinearGradient(0, t, 0, b);
        gradient.addColorStop(0, "#435ea535");
        gradient.addColorStop(1, "#435ea504");
        ctx.fillStyle = gradient;
        ctx.fill();
      }
      ctx.restore();
    }

    return {
      canvas: cachedBaseCanvas,
      w,
      h,
      l,
      r,
      t,
      b,
      xmin,
      xmax,
      ymin,
      ymax,
      map,
      xs,
      ys,
      monotonic,
      X,
      Y,
      plotX,
      plotY,
    };
  });

  function draw() {
    if (!canvas) return;
    const base = basePlot();
    if (!base) {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      canvas.dataset.overlayCount = "0";
      return;
    }
    canvas.dataset.viewXmin = String(base.xmin);
    canvas.dataset.viewXmax = String(base.xmax);
    canvas.dataset.overlayCount = String(base.map ? 0 : activeOverlays().length);
    canvas.dataset.rsmSmooth = base.map && smoothRsm() ? "1" : "0";
    if (canvas.width !== base.canvas.width) canvas.width = base.canvas.width;
    if (canvas.height !== base.canvas.height) canvas.height = base.canvas.height;
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(base.canvas, 0, 0);
    ctx.scale(canvas.width / base.w, canvas.height / base.h);

    const sc = props.scan,
      data = sc.data;
    const hovered = hover();
    if (hovered && !drag() && hovered.pointIndex >= 0 && hovered.pointIndex < data.length) {
      const hx = base.X(base.xs[hovered.pointIndex]),
        hy = base.Y(base.ys[hovered.pointIndex]);
      if (hx >= base.l && hx <= base.r && hy >= base.t && hy <= base.b) {
        ctx.save();
        if (!base.map) {
          ctx.strokeStyle = "#435ea566";
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(hx, base.t);
          ctx.lineTo(hx, base.b);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        ctx.strokeStyle = hovered.peak
          ? domainColor(sc.sample, hovered.peak.reflection.phase, hovered.peak.reflection.domain)
          : "#1c3177";
        ctx.fillStyle = "#fff";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(hx, hy, hovered.peak ? 4.5 : 3.2, 0, 2 * Math.PI);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }
    const j = props.selected;
    if (j >= 0 && j < data.length) {
      const x = base.X(base.xs[j]),
        y = base.Y(base.ys[j]);
      if (x >= base.l && x <= base.r && y >= base.t && y <= base.b) {
        ctx.fillStyle = "#b8480d";
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  }

  function pick(x: number, y: number) {
    const base = basePlot();
    if (!base) return;
    const data = props.scan.data;
    const [start, end] = base.monotonic
      ? monotonicSlice(base.xs, base.monotonic, base.plotX(x - 16), base.plotX(x + 16))
      : [0, data.length];
    let best = -1,
      dist = Infinity;
    for (let i = start; i < end; i++) {
      const xi = base.xs[i],
        yi = base.ys[i];
      if (xi < base.xmin || xi > base.xmax) continue;
      if (base.map && (yi < base.ymin || yi > base.ymax)) continue;
      const v = (base.X(xi) - x) ** 2 + (base.map ? (base.Y(yi) - y) ** 2 : 0);
      if (v < dist) {
        dist = v;
        best = i;
      }
    }
    if (best < 0 && data.length) {
      for (let i = 0; i < data.length; i++) {
        const xi = base.xs[i],
          yi = base.ys[i];
        if (xi < base.xmin || xi > base.xmax) continue;
        if (base.map && (yi < base.ymin || yi > base.ymax)) continue;
        const v = (base.X(xi) - x) ** 2 + (base.map ? (base.Y(yi) - y) ** 2 : 0);
        if (v < dist) {
          dist = v;
          best = i;
        }
      }
    }
    if (best >= 0) props.choose(best);
  }

  function inspect(px: number, py: number) {
    const base = basePlot();
    if (!base || px < base.l || px > base.r || py < base.t || py > base.b) {
      setHover(undefined);
      return;
    }
    const sc = props.scan,
      data = sc.data;
    const radius = base.map ? 10 : 5;
    const closeRadius = base.map ? 4 : 2;
    const [start, end] = base.monotonic
      ? monotonicSlice(
          base.xs,
          base.monotonic,
          base.plotX(px - radius - 2),
          base.plotX(px + radius + 2),
        )
      : [0, data.length];
    let nearest = -1,
      nearestDist = Infinity,
      closeBest = -1,
      closeRate = -Infinity,
      strongest = -1,
      strongestRate = -Infinity;
    for (let i = start; i < end; i++) {
      const xi = base.xs[i],
        yi = base.ys[i];
      if (xi < base.xmin || xi > base.xmax) continue;
      if (base.map && (yi < base.ymin || yi > base.ymax)) continue;
      const sx = base.X(xi),
        sy = base.Y(yi);
      const dist = base.map ? Math.hypot(sx - px, sy - py) : Math.abs(sx - px);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = i;
      }
      if (dist <= closeRadius && data[i].rate > closeRate) {
        closeRate = data[i].rate;
        closeBest = i;
      }
      if (dist <= radius && data[i].rate > strongestRate) {
        strongestRate = data[i].rate;
        strongest = i;
      }
    }
    const broadening = rsm2DBroadening(sc.plan);
    const closePeak =
      closeBest >= 0 ? identifyPeak(data[closeBest], sc.sample, sc.spectrum, broadening) : undefined;
    const peakCandidate =
      closePeak ??
      (strongest >= 0
        ? identifyPeak(data[strongest], sc.sample, sc.spectrum, broadening)
        : undefined);
    const activeIndex = closePeak ? closeBest : peakCandidate ? strongest : nearest;
    setHover({
      px,
      py,
      w: base.w,
      h: base.h,
      x: base.plotX(px),
      y: base.plotY(py),
      pointIndex: activeIndex,
      peak: peakCandidate,
    });
  }

  function position(event: PointerEvent): Pixel {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(51, Math.min(rect.width - 20, event.clientX - rect.left)),
      y: Math.max(18, Math.min(rect.height - 34, event.clientY - rect.top)),
    };
  }
  function startDrag(event: PointerEvent) {
    if (!event.isPrimary || event.button !== 0) return;
    const point = position(event);
    if (Math.abs(point.x - event.offsetX) > 1 || Math.abs(point.y - event.offsetY) > 1) return;
    cancelAnimationFrame(hoverFrame);
    hoverFrame = 0;
    pendingHover = undefined;
    setHover(undefined);
    canvas.setPointerCapture(event.pointerId);
    setDrag({ id: event.pointerId, start: point, end: point });
  }
  function endDrag(event: PointerEvent) {
    const d = drag();
    if (!d || d.id !== event.pointerId) return;
    const end = position(event);
    setDrag(undefined);
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    const dx = Math.abs(end.x - d.start.x),
      dy = Math.abs(end.y - d.start.y);
    if (dx < 5 && dy < 5) {
      pick(end.x, end.y);
      return;
    }
    const base = basePlot();
    if (!base) return;
    const isRsm = isRsmMode(props.scan.plan.mode);
    if (dx < 6 || (isRsm && dy < 6)) return;
    const xmin = base.plotX(Math.min(d.start.x, end.x)),
      xmax = base.plotX(Math.max(d.start.x, end.x));
    if (isRsm) {
      const ymin = base.plotY(Math.max(d.start.y, end.y)),
        ymax = base.plotY(Math.min(d.start.y, end.y));
      if (xmax - xmin > 1e-9 && ymax - ymin > 1e-9)
        setZoom({ key: zoomKey(), bounds: { xmin, xmax, ymin, ymax } });
    } else if (xmax - xmin > 1e-9) {
      setZoom({ key: zoomKey(), bounds: { xmin, xmax } });
    }
  }
  const peak = createMemo(() => {
    if (isRsmMode(props.scan.plan.mode)) return undefined;
    const window = bounds();
    const visible = window
      ? props.scan.data.filter((p) => p.x >= window.xmin && p.x <= window.xmax)
      : props.scan.data;
    return peakWidth(visible);
  });

  onSettled(() => {
    const updateSize = () => {
      const w = canvas.clientWidth,
        h = canvas.clientHeight;
      if (w > 0 && h > 0) setSize((prev) => (prev[0] === w && prev[1] === h ? prev : [w, h]));
    };
    observer = new ResizeObserver(updateSize);
    observer.observe(canvas);
    updateSize();
    untrack(draw);
  });
  onCleanup(() => {
    observer?.disconnect();
    cancelAnimationFrame(hoverFrame);
  });
  createEffect(
    () => [props.scan],
    () => setHover(undefined),
  );
  createEffect(
    () => [basePlot(), props.selected, hoverMarkKey(), Boolean(drag())],
    () => untrack(draw),
  );
  return (
    <section class="card profile">
      <div class="panel-title flex items-center justify-between gap-2">
        <h2>
          {isInPlaneRsm(props.scan.plan)
            ? "面内逆格子マップ"
            : props.scan.plan.mode === "rsm"
              ? "逆格子マップ"
              : "回折プロファイル"}
        </h2>
        <div class="profile-head-actions">
          {isRsmMode(props.scan.plan.mode) && (
            <label class="overlay-toggle" title="2D RSM ヒートマップをガウス補間で滑らかに表示します">
              <input
                type="checkbox"
                aria-label="RSM 補間（スムージング）"
                checked={smoothRsm()}
                onChange={(e) => setSmoothRsm(e.currentTarget.checked)}
              />
              補間
            </label>
          )}
          {!isRsmMode(props.scan.plan.mode) && availableOverlays().length > 0 && (
            <label
              class="overlay-toggle"
              title="同じ測定軸の履歴プロファイルを重ね書き表示します（既定で直前2件をグレー表示）"
            >
              <input
                type="checkbox"
                aria-label="これまでのプロファイルを重ね書き"
                checked={overlay()}
                onChange={(e) => setOverlay(e.currentTarget.checked)}
              />
              重ね書き ({overlay() ? `${activeOverlays().length}/${availableOverlays().length}` : availableOverlays().length})
            </label>
          )}
          {bounds() && <button onClick={() => setZoom(undefined)}>全範囲に戻す</button>}
          <div class="segmented">
            <button class={!logScale() ? "active" : ""} onClick={() => setLogScale(false)}>
              線形
            </button>
            <button class={logScale() ? "active" : ""} onClick={() => setLogScale(true)}>
              対数
            </button>
          </div>
          {props.onToggleExpand && (
            <button
              type="button"
              class={"panel-expand" + (props.expanded ? " active" : "")}
              aria-pressed={props.expanded ? "true" : "false"}
              aria-label={
                props.expanded
                  ? "回折プロファイルの全体表示を戻す"
                  : "回折プロファイルを全体表示"
              }
              title={
                props.expanded ? "元のレイアウトに戻す" : "回折プロファイルを全体表示"
              }
              onClick={() => props.onToggleExpand?.()}
            >
              {props.expanded ? "戻す" : "全体表示"}
            </button>
          )}
        </div>
      </div>
      <div class="plot-sub">
        <span class="plot-primary">
          <i class="swatch" style={{ background: "#435ea5" }} />
          {modes[props.scan.plan.mode].label}
          {props.scan.plan.mode === "inplaneRsm"
            ? (() => {
                const kind = rsmScanKind(props.scan.plan);
                if (kind === "phiStepTwoThetaChi") return " (φステップ 2θχ)";
                if (kind === "twoThetaChiStepPhi") return " (2θχステップ φ)";
                if (kind === "twoThetaChiPhiStepPhi") return " (2θχ/φステップ φ)";
                return " (φステップ 2θχ/φ)";
              })()
            : props.scan.plan.mode === "rsm"
              ? is2DRsm(props.scan.plan)
                ? " (2D · χステップ 2θ/ω)"
                : props.scan.plan.acquisition === "1d-single"
                  ? " (1Dシングル露光)"
                  : (() => {
                      const kind = rsmScanKind(props.scan.plan);
                      if (kind === "twoThetaStepOmega")
                        return props.scan.plan.acquisition === "1d"
                          ? " (高速ωスキャン · 1D)"
                          : " (2θステップ ω)";
                      if (kind === "omegaStepTwoThetaOmega") return " (ωステップ 2θ/ω)";
                      if (kind === "twoThetaOmegaStepOmega") return " (2θ/ωステップ ω)";
                      return (
                        " (ωステップ 2θ" + (props.scan.plan.acquisition === "1d" ? " · 1D)" : ")")
                      );
                    })()
              : props.scan.plan.acquisition === "1d"
                ? " (1D)"
                : ""}{" "}
          <span class="plot-meta">
            ／ {sampleName(props.scan.sample)}
            {strainLabel(props.scan.sample) ? ` (${strainLabel(props.scan.sample)})` : ""} ·{" "}
            {props.scan.spectrum === "ka1" ? "Cu Kα₁" : "Cu Kα₁ + Kα₂"}
          </span>
        </span>
        {!isRsmMode(props.scan.plan.mode) && overlay() && availableOverlays().length > 0 && (
          <span class="overlay-legend" role="group" aria-label="重ね書き履歴の表示切替">
            {availableOverlays().map((entry) => {
              const fullName = sampleName(entry.scan.sample);
              const strain = strainLabel(entry.scan.sample);
              const rawTag = strain ? `${fullName} ${strain}` : fullName;
              const shortTag = ellipsizeMiddle(rawTag, 16);
              const enabled = () => isOverlayEnabled(entry);
              return (
                <button
                  type="button"
                  class="overlay-chip"
                  aria-pressed={enabled() ? "true" : "false"}
                  title={`履歴 #${entry.index + 1}（${fullName}${strain ? " · " + strain : ""}）の表示/非表示を切替`}
                  onClick={() => toggleOverlayEntry(entry)}
                >
                  <i class="swatch" style={{ background: entry.color }} />#{entry.index + 1}{" "}
                  {shortTag}
                </button>
              );
            })}
          </span>
        )}
      </div>
      <div class="profile-plot">
        <canvas
          ref={(el) => {
            canvas = el;
          }}
          aria-label="模擬強度プロット。ドラッグで拡大、点を選ぶと装置ビューに再現します"
          style={{ "touch-action": "none" }}
          onPointerDown={startDrag}
          onPointerMove={(event) => {
            const active = drag();
            if (active?.id === event.pointerId) {
              setDrag({ ...active, end: position(event) });
              return;
            }
            if (event.pointerType === "touch") return;
            if (event.target === canvas) {
              pendingHover = { x: event.offsetX, y: event.offsetY };
            } else {
              const rect = canvas.getBoundingClientRect();
              pendingHover = { x: event.clientX - rect.left, y: event.clientY - rect.top };
            }
            if (!hoverFrame) {
              hoverFrame = requestAnimationFrame(() => {
                hoverFrame = 0;
                if (pendingHover && !drag()) inspect(pendingHover.x, pendingHover.y);
              });
            }
          }}
          onPointerUp={endDrag}
          onPointerLeave={() => {
            cancelAnimationFrame(hoverFrame);
            hoverFrame = 0;
            pendingHover = undefined;
            setHover(undefined);
          }}
          onLostPointerCapture={() => setDrag(undefined)}
          onPointerCancel={() => {
            cancelAnimationFrame(hoverFrame);
            hoverFrame = 0;
            pendingHover = undefined;
            setDrag(undefined);
            setHover(undefined);
          }}
        />
        {hasHoverTip() && (
          <div
            class="hover-tip"
            role="tooltip"
            style={(() => {
              const h = hover();
              if (!h) return undefined;
              const flipX = h.px > h.w * 0.58,
                flipY = h.py >= 68;
              const tx = flipX ? h.px - 12 : h.px + 12,
                ty = flipY ? h.py - 12 : h.py + 12;
              return {
                transform: `translate3d(${tx}px, ${ty}px, 0) translate(${flipX ? "-100%" : "0"}, ${flipY ? "-100%" : "0"})`,
              };
            })()}
          >
            <div
              class="hover-tip-title"
              style={{ display: hover()?.peak ? "flex" : "none" }}
            >
              <i
                style={{
                  background: (() => {
                    const p = hover()?.peak;
                    return p
                      ? domainColor(props.scan.sample, p.reflection.phase, p.reflection.domain)
                      : "transparent";
                  })(),
                }}
              />
              <strong>
                {(() => {
                  const p = hover()?.peak;
                  if (!p) return "";
                  const sc = props.scan;
                  const suffix =
                    sc.spectrum === "doublet" ? (p.line === "ka1" ? " · Kα₁" : " · Kα₂") : "";
                  return `${reflectionName(sc.sample, p.reflection)}${suffix}`;
                })()}
              </strong>
            </div>
            <div style={{ display: hover()?.peak ? "block" : "none" }}>
              {(() => {
                const p = hover()?.peak;
                return p
                  ? `|F(hkl)|² = ${formatStructureFactor(p.reflection.fSquared)} e² · d = ${p.d.toFixed(4)} Å`
                  : "";
              })()}
            </div>
            <div
              style={{
                display: hover()?.peak?.twoThetaB !== undefined ? "block" : "none",
              }}
            >
              {(() => {
                const twoThetaB = hover()?.peak?.twoThetaB;
                return twoThetaB !== undefined ? `2θB = ${twoThetaB.toFixed(3)}°` : "";
              })()}
            </div>
            <div>
              {(() => {
                const h = hover();
                if (!h) return "";
                const sc = props.scan;
                const isRsm = isRsmMode(sc.plan.mode);
                const inPlaneMap = isInPlaneRsm(sc.plan);
                const twoDimMap = is2DRsm(sc.plan);
                const pt = h.pointIndex >= 0 ? sc.data[h.pointIndex] : undefined;
                const axisInfo = axes[sc.plan.axis];
                if (isRsm) {
                  const xLabel = twoDimMap
                    ? Math.abs(sc.plan.base.phi) < 1
                      ? "Qy"
                      : "Qχ"
                    : "Qx";
                  const yLabel = inPlaneMap ? "Qy" : "Qz";
                  const phiRad = sc.plan.base.phi * rad;
                  const qx = pt
                    ? twoDimMap
                      ? -pt.q[0] * Math.sin(phiRad) + pt.q[1] * Math.cos(phiRad)
                      : pt.q[0]
                    : h.x;
                  const qy = pt ? (inPlaneMap ? pt.q[1] : pt.q[2]) : h.y;
                  return (
                    `${xLabel} = ${qx.toFixed(3)}, ${yLabel} = ${qy.toFixed(3)} Å⁻¹` +
                    (pt ? ` · ${formatRate(pt.rate)} cps` : "")
                  );
                }
                return (
                  `${axisInfo.symbol} = ${(pt ? pt.x : h.x).toFixed(3)} ${axisInfo.unit}` +
                  (pt ? ` · ${formatRate(pt.rate)} cps` : "")
                );
              })()}
            </div>
          </div>
        )}
        {drag() && (
          <div
            aria-hidden="true"
            class="rsm-rectangle"
            style={
              isRsmMode(props.scan.plan.mode)
                ? {
                    left: Math.min(drag()!.start.x, drag()!.end.x) + "px",
                    top: Math.min(drag()!.start.y, drag()!.end.y) + "px",
                    width: Math.abs(drag()!.start.x - drag()!.end.x) + "px",
                    height: Math.abs(drag()!.start.y - drag()!.end.y) + "px",
                  }
                : {
                    left: Math.min(drag()!.start.x, drag()!.end.x) + "px",
                    top: "18px",
                    width: Math.abs(drag()!.start.x - drag()!.end.x) + "px",
                    bottom: "34px",
                  }
            }
          />
        )}
      </div>
      <div class="peak-readout">
        {peak() && (
          <span>
            最大ピーク　{peak()!.x.toFixed(4)} {axes[props.scan.plan.axis].unit}　 ·　 FWHM　
            {peak()!.width?.toFixed(4) ?? "—"} {axes[props.scan.plan.axis].unit}
          </span>
        )}
      </div>
      <div class="plot-note">
        {props.selected >= 0
          ? "選択点 " +
            (props.selected + 1) +
            "　" +
            (props.scan.data[props.selected]?.rate.toFixed(2) ?? "—") +
            " cps"
          : "ドラッグで範囲拡大 · 点をクリックして測定姿勢を再現"}
        <span>{props.scan.data.length} 点</span>
      </div>
    </section>
  );
}
