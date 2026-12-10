import { phaseName, sampleName } from "./stack.ts";
import { createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { axes } from "./geometry.ts";
import {
  formatStructureFactor,
  identifyPeak,
  phaseColor,
  type IdentifiedPeak,
} from "./reciprocal.ts";
import { modes, peakWidth, planSummary, type Scan } from "./scans.ts";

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

function formatRate(rate: number) {
  if (!Number.isFinite(rate)) return "—";
  if (rate >= 1e4) return rate.toExponential(2);
  return rate >= 100 ? rate.toFixed(0) : rate.toFixed(1);
}

export function Profile(props: { scan: Scan; selected: number; choose: (i: number) => void }) {
  let canvas!: HTMLCanvasElement;
  let draw = () => {},
    pick = (x: number, y: number) => {
      void x;
      void y;
    },
    inspect = (x: number, y: number) => {
      void x;
      void y;
    };
  const [zoom, setZoom] = createSignal<{ plan: Scan["plan"]; bounds: ProfileBounds }>();
  const bounds = () => (zoom()?.plan === props.scan.plan ? zoom()?.bounds : undefined);
  type Pixel = { x: number; y: number };
  type Drag = { id: number; start: Pixel; end: Pixel };
  const [drag, setDrag] = createSignal<Drag>();
  const [hover, setHover] = createSignal<ProfileHover>();
  let plotX = (x: number) => x,
    plotY = (y: number) => y;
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
    const isRsm = props.scan.plan.mode === "rsm";
    if (dx < 6 || (isRsm && dy < 6)) return;
    const xmin = plotX(Math.min(d.start.x, end.x)),
      xmax = plotX(Math.max(d.start.x, end.x));
    if (isRsm) {
      const ymin = plotY(Math.max(d.start.y, end.y)),
        ymax = plotY(Math.min(d.start.y, end.y));
      if (xmax - xmin > 1e-9 && ymax - ymin > 1e-9)
        setZoom({ plan: props.scan.plan, bounds: { xmin, xmax, ymin, ymax } });
    } else if (xmax - xmin > 1e-9) {
      setZoom({ plan: props.scan.plan, bounds: { xmin, xmax } });
    }
  }
  const peak = createMemo(() => {
    if (props.scan.plan.mode === "rsm") return undefined;
    const window = bounds();
    const visible = window
      ? props.scan.data.filter((p) => p.x >= window.xmin && p.x <= window.xmax)
      : props.scan.data;
    return peakWidth(visible);
  });
  const [logScale, setLogScale] = createSignal(true);
  let observer: ResizeObserver;
  onCleanup(() => observer?.disconnect());
  onSettled(() => {
    const ctx = canvas.getContext("2d")!;
    draw = () => {
      const w = canvas.clientWidth,
        h = canvas.clientHeight;
      if (!w || !h) return;
      const d = Math.min(devicePixelRatio, 2),
        l = 51,
        r = w - 20,
        t = 18,
        b = h - 34;
      canvas.width = w * d;
      canvas.height = h * d;
      ctx.scale(d, d);
      ctx.font = "11px ui-monospace, monospace";
      ctx.lineWidth = 1;
      const sc = props.scan,
        data = sc.data;
      if (!data.length) return;
      const map = sc.plan.mode === "rsm";
      const transformed = (rate: number) => (logScale() ? Math.log10(Math.max(1, rate)) : rate);
      const xs = data.map((p) => (map ? p.q[0] : p.x));
      const ys = data.map((p) => (map ? p.q[2] : transformed(p.rate)));
      let xmin = Math.min(...xs),
        xmax = Math.max(...xs),
        ymin = map ? Math.min(...ys) : 0,
        ymax = Math.max(...ys);
      if (!map) {
        const { start, end } = planSummary(sc.plan);
        xmin = Math.min(start, end);
        xmax = Math.max(start, end);
      }
      const window = bounds();
      if (window) {
        xmin = window.xmin;
        xmax = window.xmax;
        if (map && window.ymin !== undefined && window.ymax !== undefined) {
          ymin = window.ymin;
          ymax = window.ymax;
        } else if (!map) {
          let localMax = -Infinity;
          for (let i = 0; i < data.length; i++)
            if (xs[i] >= xmin && xs[i] <= xmax && ys[i] > localMax) localMax = ys[i];
          if (Number.isFinite(localMax)) ymax = localMax;
        }
      }
      if (xmin === xmax) {
        xmin -= 0.01;
        xmax += 0.01;
      }
      if (ymin === ymax) ymax = ymin + 0.01;
      if (!map) ymax = logScale() ? Math.max(1, Math.ceil(ymax)) : ymax * 1.05;
      canvas.dataset.viewXmin = String(xmin);
      canvas.dataset.viewXmax = String(xmax);
      plotX = (x) => xmin + ((x - l) / (r - l)) * (xmax - xmin);
      plotY = (y) => ymin + ((b - y) / (b - t)) * (ymax - ymin);
      const X = (n: number) => l + ((r - l) * (n - xmin)) / (xmax - xmin);
      const Y = (n: number) => b - ((b - t) * (n - ymin)) / (ymax - ymin);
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
          : (logScale() ? 10 ** y : y).toLocaleString("en", {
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
      ctx.fillText(
        map ? "Qx  (Å⁻¹)" : axes[sc.plan.axis].symbol + "  (" + axes[sc.plan.axis].unit + ")",
        (l + r) / 2,
        h - 3,
      );
      ctx.textAlign = "left";
      ctx.fillText(map ? "Qz (Å⁻¹)" : "cps", 7, 12);
      if (map) {
        const max = Math.max(...data.map((p) => transformed(p.rate))),
          min = Math.min(...data.map((p) => transformed(p.rate)));
        const px = Math.max(3, (r - l) / sc.plan.rows),
          py = Math.max(3, (b - t) / planSummary(sc.plan).points);
        ctx.save();
        ctx.beginPath();
        ctx.rect(l, t, r - l, b - t);
        ctx.clip();
        data.forEach((p, i) => {
          const f = (transformed(p.rate) - min) / (max - min || 1);
          ctx.fillStyle = `hsl(226 57% ${94 - 65 * f}%)`;
          ctx.fillRect(X(xs[i]) - px / 2, Y(ys[i]) - py / 2, px, py);
        });
        ctx.restore();
      } else {
        ctx.save();
        ctx.beginPath();
        ctx.rect(l, t, r - l, b - t);
        ctx.clip();
        ctx.beginPath();
        data.forEach((_, i) => {
          if (i === 0) ctx.moveTo(X(xs[i]), Y(ys[i]));
          else ctx.lineTo(X(xs[i]), Y(ys[i]));
        });
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = "#435ea5";
        ctx.stroke();
        ctx.lineTo(X(xs.at(-1)!), b);
        ctx.lineTo(X(xs[0]), b);
        ctx.closePath();
        const gradient = ctx.createLinearGradient(0, t, 0, b);
        gradient.addColorStop(0, "#435ea535");
        gradient.addColorStop(1, "#435ea504");
        ctx.fillStyle = gradient;
        ctx.fill();
        ctx.restore();
      }
      const hovered = hover();
      if (hovered && !drag() && hovered.pointIndex >= 0 && hovered.pointIndex < data.length) {
        const hx = X(xs[hovered.pointIndex]),
          hy = Y(ys[hovered.pointIndex]);
        if (hx >= l && hx <= r && hy >= t && hy <= b) {
          ctx.save();
          if (!map) {
            ctx.strokeStyle = "#435ea566";
            ctx.lineWidth = 1;
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(hx, t);
            ctx.lineTo(hx, b);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.strokeStyle = hovered.peak
            ? phaseColor(sc.sample, hovered.peak.reflection.phase)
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
        const x = X(xs[j]),
          y = Y(ys[j]);
        ctx.fillStyle = "#b8480d";
        ctx.beginPath();
        if (x >= l && x <= r && y >= t && y <= b) ctx.arc(x, y, 4, 0, 2 * Math.PI);
        ctx.fill();
      }
      pick = (x, y) => {
        let best = 0,
          dist = Infinity;
        data.forEach((_, i) => {
          if (xs[i] < xmin || xs[i] > xmax) return;
          if (map && (ys[i] < ymin || ys[i] > ymax)) return;
          const v = (X(xs[i]) - x) ** 2 + (map ? (Y(ys[i]) - y) ** 2 : 0);
          if (v < dist) {
            dist = v;
            best = i;
          }
        });
        if (Number.isFinite(dist)) props.choose(best);
      };
      inspect = (px, py) => {
        if (px < l || px > r || py < t || py > b) {
          setHover(undefined);
          return;
        }
        let nearest = -1,
          nearestDist = Infinity,
          closeBest = -1,
          closeRate = -Infinity,
          strongest = -1,
          strongestRate = -Infinity;
        const radius = map ? 10 : 5;
        const closeRadius = map ? 4 : 2;
        for (let i = 0; i < data.length; i++) {
          if (xs[i] < xmin || xs[i] > xmax) continue;
          if (map && (ys[i] < ymin || ys[i] > ymax)) continue;
          const sx = X(xs[i]),
            sy = Y(ys[i]);
          const dist = map ? Math.hypot(sx - px, sy - py) : Math.abs(sx - px);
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
        const closePeak =
          closeBest >= 0 ? identifyPeak(data[closeBest], sc.sample, sc.spectrum) : undefined;
        const peakCandidate =
          closePeak ??
          (strongest >= 0 ? identifyPeak(data[strongest], sc.sample, sc.spectrum) : undefined);
        const activeIndex = closePeak ? closeBest : peakCandidate ? strongest : nearest;
        setHover({
          px,
          py,
          w,
          h,
          x: plotX(px),
          y: plotY(py),
          pointIndex: activeIndex,
          peak: peakCandidate,
        });
      };
    };
    observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
  });
  createEffect(
    () => [props.scan],
    () => setHover(undefined),
  );
  createEffect(
    () => [props.scan, props.selected, logScale(), bounds(), hover()],
    () => draw(),
  );
  return (
    <section class="card profile">
      <div class="panel-title flex items-center justify-between gap-2">
        <h2>{props.scan.plan.mode === "rsm" ? "逆格子マップ" : "回折プロファイル"}</h2>
        {bounds() && <button onClick={() => setZoom(undefined)}>全範囲に戻す</button>}
        <div class="segmented">
          <button class={!logScale() ? "active" : ""} onClick={() => setLogScale(false)}>
            線形
          </button>
          <button class={logScale() ? "active" : ""} onClick={() => setLogScale(true)}>
            対数
          </button>
        </div>
      </div>
      <div class="plot-sub">
        <i class="swatch" style={{ background: "#435ea5" }} />
        {modes[props.scan.plan.mode].label}{" "}
        <span>
          ／ {sampleName(props.scan.sample)} ·{" "}
          {props.scan.spectrum === "ka1" ? "Cu Kα₁" : "Cu Kα₁ + Kα₂"}
        </span>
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
            const rect = canvas.getBoundingClientRect();
            inspect(event.clientX - rect.left, event.clientY - rect.top);
          }}
          onPointerUp={endDrag}
          onPointerLeave={() => setHover(undefined)}
          onLostPointerCapture={() => setDrag(undefined)}
          onPointerCancel={() => {
            setDrag(undefined);
            setHover(undefined);
          }}
        />
        {hover() && !drag() && (
          <div
            class="hover-tip"
            role="tooltip"
            style={{
              ...(hover()!.px > hover()!.w * 0.58
                ? { right: hover()!.w - hover()!.px + 12 + "px" }
                : { left: hover()!.px + 12 + "px" }),
              ...(hover()!.py < 68
                ? { top: hover()!.py + 12 + "px" }
                : { bottom: hover()!.h - hover()!.py + 12 + "px" }),
            }}
          >
            {(() => {
              const h = hover()!;
              const sc = props.scan;
              const isRsm = sc.plan.mode === "rsm";
              const pt = h.pointIndex >= 0 ? sc.data[h.pointIndex] : undefined;
              const axisInfo = axes[sc.plan.axis];
              return (
                <>
                  {h.peak && (
                    <>
                      <div class="hover-tip-title">
                        <i style={{ background: phaseColor(sc.sample, h.peak.reflection.phase) }} />
                        <strong>
                          {phaseName(sc.sample, h.peak.reflection.phase)} (
                          {h.peak.reflection.hkl.join(" ")})
                          {sc.spectrum === "doublet"
                            ? h.peak.line === "ka1"
                              ? " · Kα₁"
                              : " · Kα₂"
                            : ""}
                        </strong>
                      </div>
                      <div>
                        |F(hkl)|² = {formatStructureFactor(h.peak.reflection.fSquared)} e² · d ={" "}
                        {h.peak.d.toFixed(4)} Å
                      </div>
                    </>
                  )}
                  <div>
                    {isRsm
                      ? `Qx = ${(pt ? pt.q[0] : h.x).toFixed(3)}, Qz = ${(pt ? pt.q[2] : h.y).toFixed(3)} Å⁻¹` +
                        (pt ? ` · ${formatRate(pt.rate)} cps` : "")
                      : `${axisInfo.symbol} = ${(pt ? pt.x : h.x).toFixed(3)} ${axisInfo.unit}` +
                        (pt ? ` · ${formatRate(pt.rate)} cps` : "")}
                  </div>
                </>
              );
            })()}
          </div>
        )}
        {drag() && (
          <div
            aria-hidden="true"
            class="rsm-rectangle"
            style={
              props.scan.plan.mode === "rsm"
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
