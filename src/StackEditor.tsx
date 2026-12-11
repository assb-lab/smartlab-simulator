import { createSignal, For, onCleanup, onSettled } from "solid-js";
import { parseCrystalCif } from "./cif.ts";
import type { Vec } from "./geometry.ts";
import {
  builtinOrientation,
  caDomainSet,
  caTwinTiltDeg,
  DEFAULT_MOSAIC_MAX_DEG,
  DEFAULT_POISSON,
  domainLabel,
  layerDomains,
  layerStrainMetrics,
  MAX_DOMAIN_LABEL_LENGTH,
  MAX_DOMAIN_TILT_DEG,
  MAX_LAYER_DOMAINS,
  MAX_STACK_LAYERS,
  quarterTurnDomain,
  validateStack,
  type BuiltinPhase,
  type FilmLayer,
  type FilmStack,
  type LayerStrain,
  type OrientationDomain,
} from "./stack.ts";
import "./stack-editor.css";

const materials: BuiltinPhase[] = ["LCO", "SRO", "PTO", "PTO_TET", "STO", "Si"];
const materialLabel = (m: BuiltinPhase) =>
  m === "PTO" ? "PTO（擬立方晶）" : m === "PTO_TET" ? "PTO（正方晶 P4mm）" : m;

export function StackEditor(props: {
  initial: FilmStack;
  onApply: (stack: FilmStack) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = createSignal<FilmStack>(structuredClone(props.initial));
  const [selected, setSelected] = createSignal(props.initial.layers[0].id);
  const [error, setError] = createSignal("");
  const [domainNote, setDomainNote] = createSignal("");
  const [reading, setReading] = createSignal(false);
  const [domainIndex, setDomainIndex] = createSignal(0);
  const index = () => draft().layers.findIndex((entry) => entry.id === selected());
  const layer = () => draft().layers[index()];
  const substrate = () => layer().thicknessNm === null;
  const domainList = () => layerDomains(layer());
  const multiDomain = () => Boolean(layer().domains?.length);
  const activeDomain = () => Math.max(0, Math.min(domainIndex(), domainList().length - 1));
  const orientation = () => domainList()[activeDomain()];
  const fractionTotal = () => domainList().reduce((sum, d) => sum + d.fraction, 0);
  const sharePct = (d: OrientationDomain) =>
    multiDomain() ? (d.fraction / fractionTotal()) * 100 : 100;
  const formatPct = (value: number) => (Number.isFinite(value) ? value.toFixed(1) : "—");
  function selectLayer(id: string) {
    setSelected(id);
    setDomainIndex(0);
    setError("");
    setDomainNote("");
  }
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
      name: material === "PTO_TET" ? "PTO" : material,
      ...builtinOrientation(material),
      domains: undefined,
    });
    setDomainIndex(0);
    setDomainNote("");
  }

  /** Edit orientation domain `i`; a plain layer edits its own normal/incident. */
  function editDomain(i: number, patch: Partial<OrientationDomain>) {
    const current = layer();
    if (!current.domains?.length) {
      edit(selected(), {
        ...(patch.normal ? { normal: patch.normal } : {}),
        ...(patch.incident ? { incident: patch.incident } : {}),
      });
      return;
    }
    const domains = current.domains.map((d, j) => (j === i ? { ...d, ...patch } : d));
    edit(selected(), {
      domains,
      ...(i === 0 ? { normal: domains[0].normal, incident: domains[0].incident } : {}),
    });
  }
  function currentDomains(): OrientationDomain[] {
    return domainList().map((d) => ({ ...d, normal: [...d.normal], incident: [...d.incident] }));
  }
  function setDomains(domains: OrientationDomain[], active: number) {
    edit(selected(), { domains, normal: domains[0].normal, incident: domains[0].incident });
    setDomainIndex(active);
  }
  /** Append a domain that shares (splits) the volume fraction of the active one. */
  function addDomain(kind: "copy" | "quarter") {
    try {
      const domains = currentDomains();
      if (domains.length >= MAX_LAYER_DOMAINS) return;
      const at = activeDomain();
      const source = domains[at];
      const base =
        kind === "quarter"
          ? quarterTurnDomain(layer().source, source)
          : {
              normal: [...source.normal] as Vec,
              incident: [...source.incident] as Vec,
              ...(source.azimuthDeg ? { azimuthDeg: source.azimuthDeg } : {}),
              ...(source.tiltXDeg ? { tiltXDeg: source.tiltXDeg } : {}),
              ...(source.tiltYDeg ? { tiltYDeg: source.tiltYDeg } : {}),
            };
      const half = source.fraction / 2;
      domains[at] = { ...source, fraction: half };
      domains.push({ ...base, fraction: half });
      setDomains(domains, domains.length - 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  function useCaDomains() {
    try {
      const cur = layer();
      const upgradePto = "builtin" in cur.source && cur.source.builtin === "PTO";
      const targetSource: FilmLayer["source"] = upgradePto ? { builtin: "PTO_TET" } : cur.source;
      const domains = caDomainSet(targetSource);
      const tilt = caTwinTiltDeg(targetSource);
      if (upgradePto) {
        edit(selected(), {
          source: targetSource,
          strain: undefined,
          domains,
          normal: domains[0].normal,
          incident: domains[0].incident,
        });
        setDomainIndex(0);
        setDomainNote(
          `擬立方晶 PTO を正方晶 PbTiO₃（P4mm: a = 3.899 Å, c = 4.153 Å）へ切替え、c / a1± / a2±（双晶傾角 ±${tilt}°）を設定しました。`,
        );
      } else {
        setDomains(domains, 0);
        setDomainNote(
          tilt
            ? `双晶傾角 ±${tilt}° で c / a1± / a2± ドメインを設定しました。`
            : "立方晶（c = a）のため c/a 分離・双晶傾角は 0° です。c/a 分離を再現するには正方晶 CIF または PTO（正方晶 P4mm）を選んでください。",
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  function removeDomain() {
    const current = layer();
    if (!current.domains?.length || current.domains.length < 2) return;
    const at = activeDomain();
    const domains = current.domains.filter((_, j) => j !== at);
    const [only] = domains;
    if (
      domains.length === 1 &&
      !only.label?.trim() &&
      !only.azimuthDeg &&
      !only.tiltXDeg &&
      !only.tiltYDeg
    ) {
      // Back to an ordinary single-orientation layer.
      edit(selected(), { domains: undefined, normal: only.normal, incident: only.incident });
      setDomainIndex(0);
      return;
    }
    setDomains(domains, Math.min(at, domains.length - 1));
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
        domains: undefined,
      });
      setDomainIndex(0);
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
    selectLayer(entry.id);
  }

  function removeLayer() {
    if (substrate()) return;
    const stack = draft(),
      at = index();
    const layers = stack.layers.filter((entry) => entry.id !== selected());
    selectLayer(layers[Math.min(at, layers.length - 1)].id);
    setDraft({ ...stack, layers });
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
        <legend>
          {title}
          {multiDomain() && (
            <small class="stack-vector-domain">
              {domainLabel(orientation(), activeDomain())}
            </small>
          )}
        </legend>
        <div>
          {symbols.map((symbol, component) => (
            <label>
              {symbol}
              <input
                aria-label={title + " " + symbol}
                type="number"
                step="1"
                value={
                  Number.isFinite(orientation()[key][component]) ? orientation()[key][component] : ""
                }
                onInput={(event) => {
                  const next: Vec = [...orientation()[key]];
                  next[component] = event.currentTarget.valueAsNumber;
                  editDomain(activeDomain(), { [key]: next });
                }}
              />
            </label>
          ))}
        </div>
      </fieldset>
    );
  }
  function angleField(
    key: "azimuthDeg" | "tiltXDeg" | "tiltYDeg",
    title: string,
    limit: number,
    step: string,
  ) {
    return (
      <label>
        {title}
        <input
          aria-label={"ドメインの" + title}
          type="number"
          min={-limit}
          max={limit}
          step={step}
          value={orientation()[key] ?? 0}
          onInput={(event) => {
            const v = event.currentTarget.valueAsNumber;
            if (Number.isFinite(v)) editDomain(activeDomain(), { [key]: v === 0 ? undefined : v });
          }}
        />
      </label>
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
        novalidate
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
                        data-disabled={entry().enabled === false ? "true" : undefined}
                        aria-pressed={entry().id === selected() ? "true" : "false"}
                        onClick={() => selectLayer(entry().id)}
                      >
                        <span>
                          {entry().thicknessNm === null
                            ? "基板"
                            : "層 " + (position() + 1) + (entry().enabled === false ? " (OFF)" : "")}
                        </span>
                        <strong>{entry().name || "名称未入力"}</strong>
                        <small>
                          {entry().thicknessNm === null
                            ? "半無限"
                            : Number.isFinite(entry().thicknessNm)
                              ? entry().thicknessNm + " nm"
                              : "膜厚未入力"}
                        </small>
                        {(entry().domains?.length ?? 0) > 1 && (
                          <em class="stack-layer-domains">{entry().domains!.length} ドメイン</em>
                        )}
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
                    <label class="stack-layer-enable" title="オフにすると設定を保持したまま回折・反射から一時的に除外します">
                      <input
                        type="checkbox"
                        aria-label="この層を有効にする"
                        checked={layer().enabled !== false}
                        onChange={(event) =>
                          edit(selected(), {
                            enabled: event.currentTarget.checked ? undefined : false,
                          })
                        }
                      />
                      有効
                    </label>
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
                      <option value={material}>{materialLabel(material)}</option>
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
              <fieldset class="stack-domains">
                <legend>結晶方位・配向ドメイン</legend>
                {multiDomain() && (
                  <div class="stack-domain-list" role="group" aria-label="配向ドメイン一覧">
                    {domainList().map((d, i) => (
                      <button
                        type="button"
                        class="stack-domain-chip"
                        aria-pressed={i === activeDomain() ? "true" : "false"}
                        onClick={() => {
                          setDomainIndex(i);
                          setError("");
                        }}
                      >
                        <strong>{domainLabel(d, i)}</strong>
                        <span>
                          ({d.normal.join(" ")})[{d.incident.join(" ")}]
                        </span>
                        <small>{formatPct(sharePct(d))}%</small>
                      </button>
                    ))}
                  </div>
                )}
                {vectorFields("normal", "面法線 (hkl)", ["h", "k", "l"])}
                {vectorFields("incident", "面内の入射方向 [uvw]", ["u", "v", "w"])}
                <p class="stack-note">
                  入射方向は直接格子の指数で指定します。面内方向の条件は hu + kv + lw = 0 です。
                </p>
                {multiDomain() && (
                  <>
                    <div class="stack-domain-grid">
                      <label>
                        ドメインのラベル
                        <input
                          aria-label="ドメインのラベル"
                          type="text"
                          maxlength={MAX_DOMAIN_LABEL_LENGTH}
                          placeholder={"D" + (activeDomain() + 1)}
                          value={orientation().label ?? ""}
                          onInput={(event) =>
                            editDomain(activeDomain(), {
                              label: event.currentTarget.value || undefined,
                            })
                          }
                        />
                      </label>
                      <label>
                        体積分率 (%)
                        <input
                          aria-label="ドメインの体積分率 (%)"
                          type="number"
                          min="0"
                          max="100"
                          step="any"
                          value={Number((orientation().fraction * 100).toFixed(3))}
                          onInput={(event) => {
                            const pct = event.currentTarget.valueAsNumber;
                            if (Number.isFinite(pct))
                              editDomain(activeDomain(), { fraction: pct / 100 });
                          }}
                        />
                      </label>
                    </div>
                    <div class="stack-domain-grid stack-domain-angles">
                      {angleField("azimuthDeg", "面内回転 (°)", 360, "any")}
                      {angleField("tiltXDeg", "あおり X (°)", MAX_DOMAIN_TILT_DEG, "any")}
                      {angleField("tiltYDeg", "あおり Y (°)", MAX_DOMAIN_TILT_DEG, "any")}
                    </div>
                  </>
                )}
                <div class="stack-domain-actions">
                  <button
                    type="button"
                    disabled={domainList().length >= MAX_LAYER_DOMAINS}
                    onClick={() => addDomain("copy")}
                  >
                    ＋ ドメインを追加
                  </button>
                  <button
                    type="button"
                    disabled={domainList().length >= MAX_LAYER_DOMAINS}
                    title="選択中のドメインを試料法線まわりに 90° 回転させた配向ドメインを追加し、体積分率を二等分します。"
                    onClick={() => addDomain("quarter")}
                  >
                    ＋ 90° 面内回転ドメイン
                  </button>
                  <button
                    type="button"
                    title="c (001)[100]・a1± (100)[001]・a2± (010)[100] を設定します。正方晶では双晶傾角 ±(2·arctan(c/a) − 90°) のあおりを与え、擬立方晶 PTO は正方晶 P4mm へ自動切替します。"
                    onClick={useCaDomains}
                  >
                    c/a ドメイン (001)/(100)
                  </button>
                  {multiDomain() && (
                    <button
                      type="button"
                      disabled={domainList().length < 2}
                      onClick={removeDomain}
                    >
                      ドメインを削除
                    </button>
                  )}
                </div>
                <p class="stack-domain-readout" aria-live="polite">
                  {multiDomain() ? (
                    <>
                      体積分率（正規化後）:{" "}
                      {domainList()
                        .map((d, i) => `${domainLabel(d, i)} ${formatPct(sharePct(d))}%`)
                        .join(" · ")}
                      {Math.abs(fractionTotal() - 1) > 1e-9 &&
                        `（入力合計 ${formatPct(fractionTotal() * 100)}% → 適用時に 100% へ正規化）`}
                    </>
                  ) : (
                    "単一配向（体積分率 100%）。ドメインを追加すると、同じ層内の複数配向を体積分率に比例して非干渉に重ね合わせます。"
                  )}
                </p>
                {domainNote() && (
                  <p class="stack-note" role="status">
                    {domainNote()}
                  </p>
                )}
              </fieldset>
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
