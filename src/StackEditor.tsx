import { createSignal, For, onCleanup, onSettled } from "solid-js";
import { parseCrystalCif } from "./cif.ts";
import type { Vec } from "./geometry.ts";
import {
  builtinOrientation,
  DEFAULT_MOSAIC_MAX_DEG,
  DEFAULT_POISSON,
  layerStrainMetrics,
  MAX_STACK_LAYERS,
  validateStack,
  type BuiltinPhase,
  type FilmLayer,
  type FilmStack,
  type LayerStrain,
} from "./stack.ts";
import "./stack-editor.css";

const materials: BuiltinPhase[] = ["LCO", "SRO", "PTO", "STO", "Si"];

export function StackEditor(props: {
  initial: FilmStack;
  onApply: (stack: FilmStack) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = createSignal<FilmStack>(structuredClone(props.initial));
  const [selected, setSelected] = createSignal(props.initial.layers[0].id);
  const [error, setError] = createSignal("");
  const [reading, setReading] = createSignal(false);
  const index = () => draft().layers.findIndex((entry) => entry.id === selected());
  const layer = () => draft().layers[index()];
  const substrate = () => layer().thicknessNm === null;
  const strainPreview = () => {
    if (substrate() || !layer().strain) return undefined;
    try {
      return layerStrainMetrics(validateStack(draft()), selected());
    } catch {
      return undefined;
    }
  };
  function editStrain(patch: Partial<LayerStrain>) {
    const cur = layer().strain ?? {
      relaxation: 0,
      poisson: DEFAULT_POISSON,
      mosaicMaxDeg: DEFAULT_MOSAIC_MAX_DEG,
    };
    edit(selected(), { strain: { ...cur, ...patch } });
  }
  let dialog!: HTMLDialogElement;

  let opener: HTMLElement | null = null;
  onSettled(() => {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.showModal();
  });
  onCleanup(() => {
    dialog?.close();
    queueMicrotask(() => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    });
  });

  function edit(id: string, patch: Partial<FilmLayer>) {
    setDraft((stack) => ({
      ...stack,
      layers: stack.layers.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
    }));
    setError("");
  }

  function useMaterial(material: BuiltinPhase) {
    edit(selected(), {
      source: { builtin: material },
      name: material,
      ...builtinOrientation(material),
    });
  }

  async function readCif(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const id = selected();
    setReading(true);
    setError("");
    try {
      if (file.size > 8 * 1024 * 1024)
        throw Error(
          "CIFファイルのサイズが大きすぎます。1構造につき2 Mi文字以内で指定してください。",
        );
      const cif = await file.text();
      if (cif.length > 2 * 1024 * 1024)
        throw Error("CIFは1構造につき2 Mi文字以内で指定してください。");
      const { name } = parseCrystalCif(cif);
      edit(id, {
        name: name || file.name,
        source: { cif },
        normal: [0, 0, 1],
        incident: [1, 0, 0],
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setReading(false);
    }
  }

  function addLayer() {
    const stack = draft();
    if (stack.layers.length >= MAX_STACK_LAYERS) return;
    const entry: FilmLayer = {
      id: crypto.randomUUID(),
      name: "STO",
      source: { builtin: "STO" },
      ...builtinOrientation("STO"),
      thicknessNm: 10,
    };
    const layers = [...stack.layers];
    layers.splice(index(), 0, entry);
    setDraft({ ...stack, layers });
    setSelected(entry.id);
    setError("");
  }

  function removeLayer() {
    if (substrate()) return;
    const stack = draft(),
      at = index();
    const layers = stack.layers.filter((entry) => entry.id !== selected());
    setSelected(layers[Math.min(at, layers.length - 1)].id);
    setDraft({ ...stack, layers });
    setError("");
  }

  function reorder(offset: number) {
    const stack = draft(),
      at = index(),
      to = at + offset;
    if (substrate() || to < 0 || to >= stack.layers.length - 1) return;
    const layers = [...stack.layers];
    [layers[at], layers[to]] = [layers[to], layers[at]];
    setDraft({ ...stack, layers });
    setError("");
  }

  function apply() {
    try {
      props.onApply(validateStack(draft()));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function vectorFields(key: "normal" | "incident", title: string, symbols: string[]) {
    return (
      <fieldset class="stack-vector">
        <legend>{title}</legend>
        <div>
          {symbols.map((symbol, component) => (
            <label>
              {symbol}
              <input
                aria-label={title + " " + symbol}
                type="number"
                step="1"
                value={Number.isFinite(layer()[key][component]) ? layer()[key][component] : ""}
                onInput={(event) => {
                  const next: Vec = [...layer()[key]];
                  next[component] = event.currentTarget.valueAsNumber;
                  edit(selected(), { [key]: next });
                }}
              />
            </label>
          ))}
        </div>
      </fieldset>
    );
  }

  return (
    <dialog
      class="stack-editor"
      ref={(element) => {
        dialog = element;
      }}
      aria-labelledby="stack-title"
      onCancel={(event) => {
        event.preventDefault();
        props.onCancel();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          apply();
        }}
      >
        <header class="stack-heading">
          <h2 id="stack-title">薄膜スタック編集</h2>
          <button type="button" aria-label="編集を閉じる" onClick={props.onCancel}>
            ×
          </button>
        </header>
        <div class="stack-body">
          <label class="stack-name">
            試料名
            <input
              type="text"
              value={draft().name}
              onInput={(event) => {
                const name = event.currentTarget.value;
                setDraft((stack) => ({ ...stack, name }));
                setError("");
              }}
            />
          </label>
          <div class="stack-columns">
            <section class="stack-sequence" aria-label="積層順">
              <h3>
                積層順 <small>表面から基板へ ↓</small>
              </h3>
              <ol>
                <For each={draft().layers} keyed={(entry) => entry.id}>
                  {(entry, position) => (
                    <li>
                      <button
                        type="button"
                        class="stack-layer"
                        aria-pressed={entry().id === selected() ? "true" : "false"}
                        onClick={() => {
                          setSelected(entry().id);
                          setError("");
                        }}
                      >
                        <span>
                          {entry().thicknessNm === null ? "基板" : "層 " + (position() + 1)}
                        </span>
                        <strong>{entry().name || "名称未入力"}</strong>
                        <small>
                          {entry().thicknessNm === null
                            ? "半無限"
                            : Number.isFinite(entry().thicknessNm)
                              ? entry().thicknessNm + " nm"
                              : "膜厚未入力"}
                        </small>
                      </button>
                    </li>
                  )}
                </For>
              </ol>
              <button
                type="button"
                class="add-layer"
                disabled={draft().layers.length >= MAX_STACK_LAYERS}
                onClick={addLayer}
              >
                ＋ 層を追加
              </button>
            </section>
            <section class="stack-properties" aria-label="選択した層の条件">
              <header>
                <h3>{substrate() ? "基板の条件" : "層 " + (index() + 1) + " の条件"}</h3>
                {!substrate() && (
                  <div class="stack-order">
                    <button
                      type="button"
                      disabled={index() === 0}
                      aria-label="表面側へ移動"
                      onClick={() => reorder(-1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={index() >= draft().layers.length - 2}
                      aria-label="基板側へ移動"
                      onClick={() => reorder(1)}
                    >
                      ↓
                    </button>
                    <button type="button" onClick={removeLayer}>
                      層を削除
                    </button>
                  </div>
                )}
              </header>
              <div class="stack-source">
                <label>
                  結晶構造
                  <select
                    value={
                      "builtin" in layer().source
                        ? (layer().source as { builtin: BuiltinPhase }).builtin
                        : "cif"
                    }
                    disabled={reading()}
                    onChange={(event) => useMaterial(event.currentTarget.value as BuiltinPhase)}
                  >
                    {materials.map((material) => (
                      <option value={material}>{material}</option>
                    ))}
                    {"cif" in layer().source && <option value="cif">読込済み CIF</option>}
                  </select>
                </label>
                <label class="stack-file">
                  CIFファイル
                  <span class="stack-file-action">{reading() ? "読み込み中…" : "CIFを選択…"}</span>
                  <input
                    aria-label="CIFファイル"
                    type="file"
                    accept=".cif,.CIF"
                    disabled={reading()}
                    onChange={(event) => void readCif(event.currentTarget)}
                  />
                </label>
              </div>
              <div class="stack-source">
                <label>
                  層の名前
                  <input
                    type="text"
                    value={layer().name}
                    onInput={(event) => edit(selected(), { name: event.currentTarget.value })}
                  />
                </label>
                {substrate() ? (
                  <div class="stack-fixed">
                    <span>基板の厚さ</span>
                    <output>半無限</output>
                  </div>
                ) : (
                  <label>
                    膜厚 (nm)
                    <input
                      type="number"
                      step="any"
                      value={layer().thicknessNm ?? ""}
                      onInput={(event) =>
                        edit(selected(), { thicknessNm: event.currentTarget.valueAsNumber })
                      }
                    />
                  </label>
                )}
              </div>
              {vectorFields("normal", "面法線 (hkl)", ["h", "k", "l"])}
              {vectorFields("incident", "面内の入射方向 [uvw]", ["u", "v", "w"])}
              <p class="stack-note">
                入射方向は直接格子の指数で指定します。面内方向の条件は hu + kv + lw = 0 です。
              </p>
              {!substrate() && (
                <fieldset class="stack-strain">
                  <legend>格子歪み・緩和（二軸歪み＋ポアソン弾性）</legend>
                  <label class="stack-strain-toggle">
                    <input
                      type="checkbox"
                      checked={Boolean(layer().strain)}
                      onChange={(event) => {
                        if (event.currentTarget.checked) {
                          edit(selected(), {
                            strain: {
                              relaxation: 0,
                              poisson: DEFAULT_POISSON,
                              mosaicMaxDeg: DEFAULT_MOSAIC_MAX_DEG,
                            },
                          });
                        } else {
                          edit(selected(), { strain: undefined });
                        }
                      }}
                    />
                    基板に対する格子歪み・緩和を有効にする
                  </label>
                  {layer().strain && (
                    <>
                      <div class="stack-strain-grid">
                        <label>
                          緩和率 R (%)
                          <input
                            aria-label="緩和率 R (%)"
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            value={Number((layer().strain!.relaxation * 100).toFixed(1))}
                            onInput={(event) => {
                              const pct = event.currentTarget.valueAsNumber;
                              if (Number.isFinite(pct)) {
                                editStrain({ relaxation: Math.max(0, Math.min(1, pct / 100)) });
                              }
                            }}
                          />
                        </label>
                        <label>
                          緩和勾配 (%)
                          <input
                            aria-label="緩和勾配 (%)"
                            type="number"
                            min="0"
                            max="100"
                            step="5"
                            value={Number(((layer().strain!.gradient ?? 0) * 100).toFixed(1))}
                            onInput={(event) => {
                              const pct = event.currentTarget.valueAsNumber;
                              if (Number.isFinite(pct)) {
                                editStrain({ gradient: Math.max(0, Math.min(1, pct / 100)) });
                              }
                            }}
                          />
                        </label>
                        <label>
                          ポアソン比 ν
                          <input
                            aria-label="ポアソン比 ν"
                            type="number"
                            min="0"
                            max="0.49"
                            step="0.01"
                            value={layer().strain!.poisson}
                            onInput={(event) => {
                              const v = event.currentTarget.valueAsNumber;
                              if (Number.isFinite(v)) editStrain({ poisson: v });
                            }}
                          />
                        </label>
                        <label>
                          緩和モザイク最大幅 (°)
                          <input
                            aria-label="緩和モザイク最大幅"
                            type="number"
                            min="0"
                            max="5"
                            step="0.05"
                            value={layer().strain!.mosaicMaxDeg ?? DEFAULT_MOSAIC_MAX_DEG}
                            onInput={(event) => {
                              const v = event.currentTarget.valueAsNumber;
                              if (Number.isFinite(v)) editStrain({ mosaicMaxDeg: v });
                            }}
                          />
                        </label>
                      </div>
                      <input
                        class="stack-strain-slider"
                        aria-label="緩和率スライダー"
                        type="range"
                        min="0"
                        max="100"
                        step="1"
                        value={Math.round(layer().strain!.relaxation * 100)}
                        onInput={(event) =>
                          editStrain({ relaxation: event.currentTarget.valueAsNumber / 100 })
                        }
                      />
                      {strainPreview() && (
                        <p class="stack-strain-readout">
                          {strainPreview()!.gradient > 0 && strainPreview()!.relaxation > 0 ? (
                            <>
                              界面 R={Math.round(strainPreview()!.relaxationBottom * 100)}% → 表面 R=
                              {Math.round(strainPreview()!.relaxationTop * 100)}% · a∥ ={" "}
                              {strainPreview()!.inPlaneABottom.toFixed(3)}–
                              {strainPreview()!.inPlaneATop.toFixed(3)} Å · c⊥ ={" "}
                              {strainPreview()!.outOfPlaneABottom.toFixed(3)}–
                              {strainPreview()!.outOfPlaneATop.toFixed(3)} Å · Δω ≤{" "}
                              {strainPreview()!.mosaicFwhmDeg.toFixed(2)}°
                            </>
                          ) : (
                            <>
                              a∥ = {strainPreview()!.inPlaneA.toFixed(3)} Å（ε∥{" "}
                              {(strainPreview()!.inPlaneStrain * 100).toFixed(2)}%）· c⊥ ={" "}
                              {strainPreview()!.outOfPlaneA.toFixed(3)} Å（ε⊥{" "}
                              {(strainPreview()!.outOfPlaneStrain * 100 >= 0 ? "+" : "") +
                                (strainPreview()!.outOfPlaneStrain * 100).toFixed(2)}
                              %）· Δω = {strainPreview()!.mosaicFwhmDeg.toFixed(2)}°
                            </>
                          )}
                        </p>
                      )}
                    </>
                  )}
                </fieldset>
              )}
            </section>
          </div>
          {error() && (
            <p class="stack-error" role="alert">
              {error()}
            </p>
          )}
        </div>
        <footer>
          <button type="button" onClick={props.onCancel}>
            キャンセル
          </button>
          <button type="submit" class="primary" disabled={reading()}>
            スタックを適用
          </button>
        </footer>
      </form>
    </dialog>
  );
}
