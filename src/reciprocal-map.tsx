import { createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { type Reflection } from "./crystal.ts";
import { type Vec } from "./geometry.ts";
import {
  phaseColors,
  projectQ,
  projectionAxes,
  type Projection,
  type QRows,
} from "./reciprocal.ts";

export function ReciprocalProjection(props: {
  plane: Projection;
  zoomPlan: boolean;
  limit: number;
  lattice: Reflection[];
  selected?: Reflection;
  axis: QRows;
  planned: QRows;
  acquired: QRows;
  current: Vec;
  onPick: (r: Reflection) => void;
}) {
  let canvas!: HTMLCanvasElement;
  const [size, setSize] = createSignal([640, 330]);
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
    if (props.zoomPlan && props.planned.length) {
      let left = Infinity,
        right = -Infinity,
        lower = Infinity,
        upper = -Infinity;
      for (const row of props.planned)
        for (const q of row) {
          const [x, y] = projectQ(q, props.plane);
          left = Math.min(left, x);
          right = Math.max(right, x);
          lower = Math.min(lower, y);
          upper = Math.max(upper, y);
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
  const projected = createMemo(() =>
    props.lattice.map((r) => ({ r, xy: projectQ(r.q, props.plane) })),
  );
  let observer: ResizeObserver | undefined;
  // Cache the stationary lattice, grid and axes so motor animation only redraws
  // the live paths and marker. An offscreen HTML canvas works without WebGL.
  const background = createMemo(() => {
    const v = viewport(),
      plane = props.plane,
      d = Math.min(devicePixelRatio, 2);
    const base = document.createElement("canvas");
    base.width = Math.round(v.w * d);
    base.height = Math.round(v.h * d);
    const ctx = base.getContext("2d")!;
    ctx.scale(d, d);
    ctx.fillStyle = "#f8fbfa";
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
    ctx.fillStyle = "#e6f0eb";
    ctx.fill();
    ctx.strokeStyle = "#a1bab0";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
    ctx.font = "11px ui-monospace, monospace";
    ctx.fillStyle = "#4b625e";
    ctx.lineWidth = 0.7;
    const ideal = 52 / v.s,
      decade = 10 ** Math.floor(Math.log10(ideal));
    const step = ([1, 2, 5, 10].find((n) => n * decade >= ideal) ?? 10) * decade;
    for (
      let j = Math.ceil(Math.min(v.xmin, v.ymin) / step);
      j <= Math.floor(Math.max(v.xmax, v.ymax) / step);
      j++
    ) {
      const i = Number((j * step).toPrecision(8));
      if (i >= v.xmin && i <= v.xmax) {
        ctx.strokeStyle = i === 0 ? "#78928b" : "#cbdcd4";
        ctx.beginPath();
        ctx.moveTo(v.X(i), v.Y(v.ymin));
        ctx.lineTo(v.X(i), v.Y(v.ymax));
        ctx.stroke();
        ctx.textAlign = "center";
        ctx.fillText(String(i), v.X(i), v.Y(v.ymin) + 15);
      }
      if (i >= v.ymin && i <= v.ymax) {
        ctx.strokeStyle = i === 0 ? "#78928b" : "#cbdcd4";
        ctx.beginPath();
        ctx.moveTo(v.X(v.xmin), v.Y(i));
        ctx.lineTo(v.X(v.xmax), v.Y(i));
        ctx.stroke();
        ctx.textAlign = "right";
        ctx.fillText(String(i), v.X(v.xmin) - 7, v.Y(i) + 4);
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
    ctx.save();
    ctx.beginPath();
    ctx.rect(v.X(v.xmin), v.Y(v.ymax), (v.xmax - v.xmin) * v.s, (v.ymax - v.ymin) * v.s);
    ctx.clip();
    for (const { r, xy } of projected()) {
      ctx.fillStyle = phaseColors[r.phase];
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.arc(
        v.X(xy[0]),
        v.Y(xy[1]),
        Math.min(3.7, Math.max(1.5, 1.25 + 0.42 * Math.log10(1 + r.amplitude))),
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }
    ctx.restore();
    return base;
  });
  function draw() {
    if (!canvas) return;
    const v = viewport(),
      base = background();
    if (canvas.width !== base.width) canvas.width = base.width;
    if (canvas.height !== base.height) canvas.height = base.height;
    const ctx = canvas.getContext("2d")!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(base, 0, 0);
    ctx.scale(canvas.width / v.w, canvas.height / v.h);
    const pixel = (q: Vec) => {
      const [x, y] = projectQ(q, props.plane);
      return [v.X(x), v.Y(y)] as const;
    };
    ctx.save();
    ctx.beginPath();
    ctx.rect(v.X(v.xmin), v.Y(v.ymax), v.s * (v.xmax - v.xmin), v.s * (v.ymax - v.ymin));
    ctx.clip();
    for (const [rows, color, width, dash] of [
      [props.axis, "#73848a", 1.6, [4, 3]],
      [props.acquired, "#b54d33", 2.6, []],
      [props.planned, "#124e96", 3.2, [7, 3]],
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
          ctx.strokeStyle = "#124e96";
          ctx.fillStyle = "#fff";
          ctx.lineWidth = 1.8;
          ctx.beginPath();
          ctx.arc(x, y, 3.5, 0, 2 * Math.PI);
          ctx.fill();
          ctx.stroke();
          const tx = x + 32 > v.X(v.xmax) ? x - 30 : x + 7;
          ctx.fillStyle = "#fffffff0";
          ctx.fillRect(tx - 1, y - 8, 24, 14);
          ctx.fillStyle = "#124e96";
          ctx.font = "600 10px system-ui,sans-serif";
          ctx.fillText(label, tx, y + 3);
        }
      }
    }
    if (props.selected) {
      const p = pixel(props.selected.q);
      ctx.strokeStyle = "#173c56";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(...p, 7, 0, 2 * Math.PI);
      ctx.stroke();
      const label = props.selected.phase + " (" + props.selected.hkl.join(" ") + ")";
      ctx.font = "600 11px system-ui, sans-serif";
      const width = ctx.measureText(label).width;
      const tx = p[0] + width + 13 > v.X(v.xmax) ? p[0] - width - 10 : p[0] + 10;
      const ty = p[1] < v.Y(v.ymax) + 15 ? p[1] + 16 : p[1] - 8;
      ctx.fillStyle = "#fffffff0";
      ctx.fillRect(tx - 3, ty - 11, width + 6, 15);
      ctx.fillStyle = "#263d46";
      ctx.fillText(label, tx, ty);
    }
    const [x, y] = pixel(props.current);
    ctx.strokeStyle = "#202e30";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x - 7, y);
    ctx.lineTo(x + 7, y);
    ctx.moveTo(x, y - 7);
    ctx.lineTo(x, y + 7);
    ctx.stroke();
    ctx.restore();
  }
  onSettled(() => {
    observer = new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) setSize([rect.width, rect.height]);
    });
    observer.observe(canvas);
    draw();
  });
  onCleanup(() => observer?.disconnect());
  createEffect(
    () => [background(), props.axis, props.planned, props.acquired, props.current, props.selected],
    () => draw(),
  );
  return (
    <canvas
      class="recip-projection"
      aria-label="試料座標系の逆格子マップ。反射点を選択"
      ref={(e) => {
        canvas = e;
      }}
      onClick={(e) => {
        const v = viewport(),
          rect = canvas.getBoundingClientRect();
        const clickX = e.clientX - rect.left,
          clickY = e.clientY - rect.top;
        let best: Reflection | undefined,
          min = 12,
          depth = Infinity;
        for (const { r, xy } of projected()) {
          const distance = Math.hypot(v.X(xy[0]) - clickX, v.Y(xy[1]) - clickY);
          const d = Math.hypot(...r.q.map((x, i) => x - props.current[i]));
          if (distance < min - 1e-6 || (Math.abs(distance - min) < 1e-6 && d < depth)) {
            best = r;
            min = distance;
            depth = d;
          }
        }
        if (best) props.onPick(best);
      }}
    />
  );
}
