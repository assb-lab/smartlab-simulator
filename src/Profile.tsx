import { createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { axes } from "./geometry.ts";
import { modes, peakWidth, planSummary, type Scan } from "./scans.ts";

export function Profile(props: { scan: Scan; selected: number; choose: (i: number) => void }) {
  let canvas!: HTMLCanvasElement;
  let draw = () => {},
    pick = (x: number, y: number) => {
      void x;
      void y;
    };
  const peak = createMemo(() =>
    props.scan.plan.mode === "rsm" ? undefined : peakWidth(props.scan.data),
  );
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
      if (xmin === xmax) {
        xmin -= 0.01;
        xmax += 0.01;
      }
      if (ymin === ymax) ymax = ymin + 0.01;
      if (!map) ymax = logScale() ? Math.max(1, Math.ceil(ymax)) : ymax * 1.05;
      const X = (n: number) => l + ((r - l) * (n - xmin)) / (xmax - xmin);
      const Y = (n: number) => b - ((b - t) * (n - ymin)) / (ymax - ymin);
      ctx.strokeStyle = "#dce4e0";
      ctx.fillStyle = "#5d6f70";
      ctx.textAlign = "right";
      for (let i = 0; i <= 4; i++) {
        const y = ymin + ((ymax - ymin) * i) / 4;
        ctx.beginPath();
        ctx.moveTo(l, Y(y));
        ctx.lineTo(r, Y(y));
        ctx.stroke();
        const label = map
          ? y.toFixed(3)
          : (logScale() ? 10 ** y : y).toLocaleString("en", {
              notation: "compact",
              maximumFractionDigits: 1,
            });
        ctx.fillText(label, l - 7, Y(y) + 3);
      }
      ctx.textAlign = "center";
      for (let i = 0; i <= 4; i++) {
        const x = xmin + ((xmax - xmin) * i) / 4;
        ctx.fillText(x.toFixed(map ? 3 : 2), X(x), b + 15);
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
          ctx.fillStyle = `hsl(${184 - 148 * f} 62% ${86 - 45 * f}%)`;
          ctx.fillRect(X(xs[i]) - px / 2, Y(ys[i]) - py / 2, px, py);
        });
        ctx.restore();
      } else {
        ctx.beginPath();
        data.forEach((_, i) => {
          if (i === 0) ctx.moveTo(X(xs[i]), Y(ys[i]));
          else ctx.lineTo(X(xs[i]), Y(ys[i]));
        });
        ctx.lineWidth = 1.8;
        ctx.strokeStyle = "#117770";
        ctx.stroke();
        ctx.lineTo(X(xs.at(-1)!), b);
        ctx.lineTo(X(xs[0]), b);
        ctx.closePath();
        const gradient = ctx.createLinearGradient(0, t, 0, b);
        gradient.addColorStop(0, "#12877735");
        gradient.addColorStop(1, "#12877704");
        ctx.fillStyle = gradient;
        ctx.fill();
      }
      const j = props.selected;
      if (j >= 0 && j < data.length) {
        const x = X(xs[j]),
          y = Y(ys[j]);
        ctx.fillStyle = "#bb6327";
        ctx.beginPath();
        ctx.arc(x, y, 4, 0, 2 * Math.PI);
        ctx.fill();
      }
      pick = (x, y) => {
        let best = 0,
          dist = Infinity;
        data.forEach((_, i) => {
          const v = (X(xs[i]) - x) ** 2 + (map ? (Y(ys[i]) - y) ** 2 : 0);
          if (v < dist) {
            dist = v;
            best = i;
          }
        });
        props.choose(best);
      };
    };
    observer = new ResizeObserver(draw);
    observer.observe(canvas);
    draw();
  });
  createEffect(
    () => [props.scan, props.selected, logScale()],
    () => draw(),
  );
  return (
    <section class="card profile">
      <div class="panel-title flex items-center justify-between gap-2">
        <h2>{props.scan.plan.mode === "rsm" ? "逆格子マップ" : "回折プロファイル"}</h2>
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
        <i class="swatch outgoing" />
        {modes[props.scan.plan.mode].label}{" "}
        <span>
          ／ {props.scan.sample === "film" ? "LCO / SRO / STO" : "Si (100)"} ·{" "}
          {props.scan.spectrum === "ka1" ? "Cu Kα₁" : "Cu Kα₁ + Kα₂"}
        </span>
      </div>
      <canvas
        ref={(el) => {
          canvas = el;
        }}
        aria-label="模擬強度プロット。点を選ぶと装置ビューに再現します"
        onClick={(e) => {
          const b = canvas.getBoundingClientRect();
          pick(e.clientX - b.left, e.clientY - b.top);
        }}
      />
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
          : "点をクリックして測定姿勢を再現"}
        <span>{props.scan.data.length} 点</span>
      </div>
    </section>
  );
}
