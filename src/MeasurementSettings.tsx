import { createMemo } from "solid-js";
import { axes, type Axis, type Pose } from "./geometry.ts";
import {
  detectorWindowDeg,
  HYPIX_1D_DEFAULT_WINDOW,
  HYPIX_1D_MAX_WINDOW,
  HYPIX_1D_MIN_WINDOW,
  is1DAcquisition,
  is1DOmegaRsm,
  is1DTwoThetaRsm,
  modes,
  planSummary,
  rsmScanKind,
  rsmStepBounds,
  scanPoseAt,
  supports1D,
  supports1DSingle,
  switchAcquisition,
  switchRsmScan,
  type Mode,
  type Plan,
  type RsmScan,
} from "./scans.ts";
import "./measurement.css";

interface Props {
  plan: Plan;
  pose: Pose;
  busy: boolean;
  onMode: (mode: Mode) => void;
  onChange: (plan: Plan) => void;
}

function shown(value: number) {
  return Number.isFinite(value) ? Number(value.toPrecision(13)) : "";
}

function duration(seconds: number) {
  if (seconds < 60) return Number(seconds.toFixed(3)) + " 秒";
  return Number((seconds / 60).toFixed(2)) + " 分";
}

export function MeasurementSettings(props: Props) {
  const unit = () => axes[props.plan.axis].unit;
  const step = () =>
    props.plan.step ?? Math.abs(props.plan.end - props.plan.start) / (props.plan.points - 1);
  const summary = createMemo(() => {
    // The relative offset and linked-axis offsets are anchored on the launch pose.
    const p = props.busy ? props.plan : { ...props.plan, base: props.pose };
    try {
      const s = planSummary(p);
      // Axis limits are linear in scan coordinate and RSM row. Check the corners
      // without allocating one pose per point just to update the form.
      if (is1DOmegaRsm(p)) {
        const half = s.bandSpan / 2;
        for (const band of [0, s.bands - 1])
          for (const x of [s.start, s.end]) {
            scanPoseAt(p, x, band, -half);
            scanPoseAt(p, x, band, half);
          }
      } else {
        for (const row of [0, s.rows - 1]) {
          scanPoseAt(p, s.start, row);
          scanPoseAt(p, s.end, row);
        }
      }
      return { settings: s, error: "" };
    } catch (err) {
      return { settings: undefined, error: err instanceof Error ? err.message : String(err) };
    }
  });
  function change(update: Partial<Plan>) {
    const next = { ...props.plan, step: step(), ...update };
    try {
      next.points = planSummary(next).points;
    } catch {
      // Keep an incomplete form editable. The launch path validates it again.
    }
    props.onChange(next);
  }
  function changeRange(range: Plan["range"]) {
    if (range === props.plan.range) return;
    const offset = props.pose[props.plan.axis] * (range === "relative" ? -1 : 1);
    change({
      range,
      start: Number((props.plan.start + offset).toFixed(4)),
      end: Number((props.plan.end + offset).toFixed(4)),
    });
  }
  const stepBounds = () => rsmStepBounds({ ...props.plan, base: props.pose });
  const stepAxisSymbol = () => {
    const kind = rsmScanKind(props.plan);
    if (kind === "twoThetaOmegaStepOmega") return "2θ/ω";
    return stepBounds().axis === "twoTheta" ? "2θ" : "ω";
  };
  function changeStepRange(stepRange: "absolute" | "relative") {
    const b = stepBounds();
    if (stepRange === b.mode) return;
    const offset = props.pose[b.axis] * (stepRange === "relative" ? -1 : 1);
    change({
      stepRange,
      stepStart: Number((b.rawStart + offset).toFixed(4)),
      stepEnd: Number((b.rawEnd + offset).toFixed(4)),
    });
  }
  function changeStepBound(key: "stepStart" | "stepEnd", value: number) {
    const b = stepBounds();
    const nextStart = key === "stepStart" ? value : b.rawStart;
    const nextEnd = key === "stepEnd" ? value : b.rawEnd;
    const halfSpan = Math.abs(nextEnd - nextStart) / 2;
    change({
      stepRange: b.mode,
      stepStart: nextStart,
      stepEnd: nextEnd,
      ...(b.axis === "twoTheta" ? { twoThetaSpan: halfSpan } : { omegaSpan: halfSpan }),
    });
  }
  function changeAxis(axis: Axis) {
    const center = props.pose[axis];
    const offset = props.plan.range === "relative" ? center : 0;
    const start = Math.max(axes[axis].min, center - 0.2) - offset;
    const end = Math.min(axes[axis].max, center + 0.2) - offset;
    change({ axis, start, end, step: (end - start) / 40, speed: axis === "z" ? 0.1 : 3 });
  }
  const field = (
    key: "start" | "end" | "step" | "speed" | "slit" | "dwell" | "rows",
    title: string,
    value: number,
  ) => (
    <label>
      {title}
      <input
        aria-label={title}
        type="number"
        step={key === "rows" ? "1" : "any"}
        value={shown(value)}
        onChange={(event) => change({ [key]: event.currentTarget.valueAsNumber })}
      />
    </label>
  );
  return (
    <>
      <fieldset disabled={props.busy} class="scan-inputs measurement-grid">
        <label class="mode-field">
          スキャン軸
          <select
            aria-label="スキャン軸"
            value={props.plan.mode}
            onChange={(e) => props.onMode(e.currentTarget.value as Mode)}
          >
            {(Object.keys(modes) as Mode[]).map((key) => (
              <option value={key}>
                {modes[key].label}　{modes[key].name}
              </option>
            ))}
          </select>
        </label>
        {props.plan.mode === "single" && (
          <label>
            任意軸
            <select
              aria-label="任意軸"
              value={props.plan.axis}
              onChange={(e) => changeAxis(e.currentTarget.value as Axis)}
            >
              {(Object.keys(axes) as Axis[]).map((key) => (
                <option value={key}>{axes[key].symbol}</option>
              ))}
            </select>
          </label>
        )}
        {props.plan.mode === "rsm" && (
          <label>
            RSM 方式
            <select
              aria-label="RSM 方式"
              value={rsmScanKind(props.plan)}
              onChange={(e) =>
                props.onChange(
                  switchRsmScan(
                    { ...props.plan, step: step() },
                    e.currentTarget.value as RsmScan,
                    props.pose,
                  ),
                )
              }
            >
              <option value="omegaStepTwoTheta">
                {is1DAcquisition(props.plan.acquisition)
                  ? "ωステップ, 2θスキャン（1D-TDI）"
                  : "ωステップ, 2θスキャン"}
              </option>
              {!is1DAcquisition(props.plan.acquisition) && (
                <option value="omegaStepTwoThetaOmega">ωステップ, 2θ/ωスキャン</option>
              )}
              <option value="twoThetaStepOmega">
                {props.plan.acquisition === "1d-single"
                  ? "2θステップ, 1Dシングル露光"
                  : props.plan.acquisition === "1d"
                    ? "2θステップ, 高速ωスキャン（1Dシングル露光）"
                    : "2θステップ, ωスキャン"}
              </option>
              {!is1DAcquisition(props.plan.acquisition) && (
                <option value="twoThetaOmegaStepOmega">2θ/ωステップ, ωスキャン</option>
              )}
            </select>
          </label>
        )}
        <label>
          スキャンモード
          <select
            aria-label="スキャンモード"
            value={props.plan.acquisition}
            onChange={(e) =>
              props.onChange(
                switchAcquisition(
                  { ...props.plan, step: step() },
                  e.currentTarget.value as Plan["acquisition"],
                  props.pose,
                ),
              )
            }
          >
            <option value="continuous">0D（連続）</option>
            <option value="step">0D（ステップ）</option>
            {supports1D(props.plan.mode) && <option value="1d">1D（連続）</option>}
            {supports1DSingle(props.plan.mode) && (
              <option value="1d-single">1D（シングル露光）</option>
            )}
          </select>
        </label>
        <label>
          {props.plan.mode === "rsm" ? axes[props.plan.axis].symbol + " 範囲指定" : "範囲指定"}
          <select
            aria-label={
              props.plan.mode === "rsm" ? axes[props.plan.axis].symbol + " 範囲指定" : "範囲指定"
            }
            value={props.plan.range}
            onChange={(e) => changeRange(e.currentTarget.value as Plan["range"])}
          >
            <option value="absolute">絶対</option>
            <option value="relative">相対</option>
          </select>
        </label>
        {field(
          "start",
          (props.plan.mode === "rsm" ? axes[props.plan.axis].symbol + " " : "") +
            (props.plan.range === "relative" ? "Δ開始" : "開始") +
            " (" +
            unit() +
            ")",
          props.plan.start,
        )}
        {field(
          "end",
          (props.plan.mode === "rsm" ? axes[props.plan.axis].symbol + " " : "") +
            (props.plan.range === "relative" ? "Δ終了" : "終了") +
            " (" +
            unit() +
            ")",
          props.plan.end,
        )}
        {field(
          "step",
          (props.plan.mode === "rsm" ? axes[props.plan.axis].symbol + " " : "") +
            "ステップ (" +
            unit() +
            ")",
          step(),
        )}
        {props.plan.acquisition === "step"
          ? field("dwell", "計数時間 (秒/点)", props.plan.dwell)
          : props.plan.acquisition === "1d-single"
            ? field("dwell", "露光時間 (秒/ステップ)", props.plan.dwell)
            : field("speed", "スピード (" + unit() + "/min)", props.plan.speed)}
        {field("slit", "入射スリット (mm)", props.plan.slit)}
        <div class="fixed-parameter">
          <span>アッテネーター</span>
          <output aria-label="アッテネーター">未装着（HyPix）</output>
        </div>
        {is1DAcquisition(props.plan.acquisition) && (
          <div class="window-field">
            <label>
              1D 開口幅 (2θ°)
              <input
                aria-label="1D 開口幅 (2θ°)"
                type="number"
                min={HYPIX_1D_MIN_WINDOW}
                max={HYPIX_1D_MAX_WINDOW}
                step="any"
                value={shown(detectorWindowDeg(props.plan))}
                onChange={(event) => change({ detectorWindow: event.currentTarget.valueAsNumber })}
              />
            </label>
            <div class="window-presets" role="group" aria-label="1D 開口幅プリセット">
              <button
                type="button"
                class={
                  Math.abs(detectorWindowDeg(props.plan) - HYPIX_1D_DEFAULT_WINDOW) < 1e-6
                    ? "active"
                    : ""
                }
                aria-pressed={
                  Math.abs(detectorWindowDeg(props.plan) - HYPIX_1D_DEFAULT_WINDOW) < 1e-6
                    ? "true"
                    : "false"
                }
                onClick={() => change({ detectorWindow: HYPIX_1D_DEFAULT_WINDOW })}
              >
                標準 {HYPIX_1D_DEFAULT_WINDOW}°
              </button>
              <button
                type="button"
                class={
                  Math.abs(detectorWindowDeg(props.plan) - HYPIX_1D_MAX_WINDOW) < 1e-6
                    ? "active"
                    : ""
                }
                aria-pressed={
                  Math.abs(detectorWindowDeg(props.plan) - HYPIX_1D_MAX_WINDOW) < 1e-6
                    ? "true"
                    : "false"
                }
                onClick={() => change({ detectorWindow: HYPIX_1D_MAX_WINDOW })}
              >
                最大 {HYPIX_1D_MAX_WINDOW}°
              </button>
            </div>
          </div>
        )}
        {props.plan.mode === "rsm" && (
          <>
            <label>
              {stepAxisSymbol()} 範囲指定
              <select
                aria-label={stepAxisSymbol() + " 範囲指定"}
                value={stepBounds().mode}
                onChange={(e) => changeStepRange(e.currentTarget.value as "absolute" | "relative")}
              >
                <option value="absolute">絶対</option>
                <option value="relative">相対</option>
              </select>
            </label>
            <label>
              {stepAxisSymbol() +
                " " +
                (stepBounds().mode === "relative" ? "Δ開始" : "開始") +
                " (°)"}
              <input
                aria-label={
                  stepAxisSymbol() +
                  " " +
                  (stepBounds().mode === "relative" ? "Δ開始" : "開始") +
                  " (°)"
                }
                type="number"
                step="any"
                value={shown(stepBounds().rawStart)}
                onChange={(e) => changeStepBound("stepStart", e.currentTarget.valueAsNumber)}
              />
            </label>
            <label>
              {stepAxisSymbol() +
                " " +
                (stepBounds().mode === "relative" ? "Δ終了" : "終了") +
                " (°)"}
              <input
                aria-label={
                  stepAxisSymbol() +
                  " " +
                  (stepBounds().mode === "relative" ? "Δ終了" : "終了") +
                  " (°)"
                }
                type="number"
                step="any"
                value={shown(stepBounds().rawEnd)}
                onChange={(e) => changeStepBound("stepEnd", e.currentTarget.valueAsNumber)}
              />
            </label>
            {!is1DOmegaRsm(props.plan) &&
              field("rows", stepAxisSymbol() + " 行数", props.plan.rows)}
          </>
        )}
      </fieldset>
      <div class="measurement-estimate" aria-live="polite">
        {summary().settings ? (
          <>
            <span>
              測定所要時間 <strong>{duration(summary().settings!.seconds)}</strong>
            </span>
            <span>
              {summary().settings!.totalPoints.toLocaleString("ja-JP")} 点
              {is1DOmegaRsm(props.plan)
                ? `（スキャン数 ${summary().settings!.bands} × ω ${summary().settings!.points} × ${summary().settings!.channels} ch · Δ2θ ${(
                    summary().settings!.bandSpan /
                    (summary().settings!.channels - 1)
                  ).toFixed(3)}°）`
                : is1DTwoThetaRsm(props.plan)
                  ? `（ω ${summary().settings!.rows} 行 × 2θ ${summary().settings!.points} 点）`
                  : ""}
            </span>
            {is1DOmegaRsm(props.plan) && (
              <span>
                2θ 絶対範囲 {shown(Number(summary().settings!.stepStart!.toFixed(3)))} ～{" "}
                {shown(Number(summary().settings!.stepEnd!.toFixed(3)))}°
              </span>
            )}
            {props.plan.acquisition === "1d" && !is1DOmegaRsm(props.plan) && (
              <span>
                {is1DTwoThetaRsm(props.plan) || props.plan.mode === "grazing"
                  ? `実効露光 ${duration(summary().settings!.effectiveExposureSeconds)}/点 · 1D-TDI 開口 ${shown(summary().settings!.detectorWindow)}°`
                  : `1D-TDI 開口 ${shown(summary().settings!.detectorWindow)}°（粉末向け・単結晶は ω 連動幅に制限）`}
              </span>
            )}
            {props.plan.range === "relative" && (
              <span>
                {props.plan.mode === "rsm" ? axes[props.plan.axis].symbol + " " : ""}絶対位置{" "}
                {shown(Number(summary().settings!.start.toFixed(4)))} ～{" "}
                {shown(Number(summary().settings!.end.toFixed(4)))} {unit()}
              </span>
            )}
            {props.plan.mode === "rsm" && !is1DOmegaRsm(props.plan) && stepBounds().mode === "relative" && (
              <span>
                {stepAxisSymbol()} 絶対位置{" "}
                {shown(Number(summary().settings!.stepStart!.toFixed(4)))} ～{" "}
                {shown(Number(summary().settings!.stepEnd!.toFixed(4)))} °
              </span>
            )}
            <small>軸移動・整定時間を除く</small>
          </>
        ) : (
          <span class="measurement-error">{summary().error}</span>
        )}
      </div>
    </>
  );
}
