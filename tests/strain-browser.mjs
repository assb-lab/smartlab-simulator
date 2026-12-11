import assert from "node:assert/strict";
import { expect } from "@playwright/test";

/**
 * Verify the PbTiO3 / SrTiO3 (001) lattice strain & relaxation workflow in Chromium:
 * - Preset selection shows live relaxation slider & a∥ / c⊥ metrics
 * - 0% -> 50% -> 100% updates strained lattice parameters and reciprocal-space map live
 * - RSM mode automatically targets the (103) asymmetric reflection
 * - Stack editor exposes per-layer strain / Poisson / mosaic settings cleanly
 */
export async function checkStrainRelaxation(page) {
  await page.setViewportSize({ width: 1320, height: 960 });
  await page.getByLabel("試料", { exact: true }).selectOption("pto");

  const slider = page.getByLabel("格子緩和率 R", { exact: true });
  await expect(slider).toBeVisible();
  await expect(slider).toHaveValue("0");
  const metrics = page.getByLabel("歪み格子定数", { exact: true });
  await expect(metrics).toContainText("a∥ 3.905 Å");
  await expect(metrics).toContainText("c⊥ 4.048 Å");

  // Desktop 1280x720 must remain horizontally overflow-free even with the strain control visible.
  await page.setViewportSize({ width: 1280, height: 720 });
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    "1280x720 has no horizontal overflow with strain control visible",
  );
  await page.setViewportSize({ width: 1320, height: 960 });

  // Switch relaxation to 50% and 100% via quick buttons and verify live metric updates.
  await page.locator(".strain-presets").getByRole("button", { name: "50%" }).click();
  await expect(slider).toHaveValue("50");
  await expect(metrics).toContainText("a∥ 3.944 Å");
  await expect(metrics).toContainText("c⊥ 4.015 Å");

  await page.locator(".strain-presets").getByRole("button", { name: "100%" }).click();
  await expect(slider).toHaveValue("100");
  await expect(metrics).toContainText("a∥ 3.982 Å");
  await expect(metrics).toContainText("c⊥ 3.982 Å");

  // Enable graded relaxation (gradient = 100%) and verify continuous interface -> surface readout.
  const gradSlider = page.getByLabel("緩和勾配", { exact: true });
  await gradSlider.fill("100");
  await expect(metrics).toContainText("界面 R=0%→表面 100%");
  await expect(metrics).toContainText("3.905–3.982 Å");
  await gradSlider.fill("0");

  // Run a short 2θ/ω scan with Poisson counting noise (enabled by default) and verify 1D profile overlay works!
  const noiseToggle = page.getByLabel("測定ノイズ（ポアソン統計）", { exact: true });
  await expect(noiseToggle).toBeChecked();
  await noiseToggle.uncheck();
  await expect(noiseToggle).not.toBeChecked();
  await noiseToggle.check();
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("symmetric");
  await page.getByLabel("開始 (°)", { exact: true }).fill("44");
  await page.getByLabel("終了 (°)", { exact: true }).fill("47");
  await page.getByLabel("ステップ (°)", { exact: true }).fill("0.1");
  await page.getByLabel("再生速度", { exact: true }).selectOption("600");
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });

  // Overlay checkbox is ON by default, showing up to 2 recent compatible scans in gray; chips toggle individual visibility.
  const overlayToggle = page.getByLabel("これまでのプロファイルを重ね書き", { exact: true });
  await expect(overlayToggle).toBeVisible();
  await expect(overlayToggle).toBeChecked();
  await expect(page.locator(".profile canvas")).toHaveAttribute("data-overlay-count", /[1-9]/);
  const firstChip = page.locator(".overlay-legend .overlay-chip").first();
  await expect(firstChip).toBeVisible();
  await expect(firstChip).toHaveAttribute("aria-pressed", "true");
  const countBefore = Number(await page.locator(".profile canvas").getAttribute("data-overlay-count"));
  await firstChip.click();
  await expect(firstChip).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".profile canvas")).toHaveAttribute(
    "data-overlay-count",
    String(countBefore - 1),
  );
  await firstChip.click();
  await expect(firstChip).toHaveAttribute("aria-pressed", "true");
  await overlayToggle.uncheck();
  await expect(page.locator(".profile canvas")).toHaveAttribute("data-overlay-count", "0");
  await overlayToggle.check();

  // Delete the scan just recorded via the history delete button and verify history shrinks by 1.
  const historySelect = page.locator(".history select");
  const historyBefore = await historySelect.locator("option").count();
  await page.getByRole("button", { name: "選択中の履歴を削除" }).click();
  await expect(historySelect.locator("option")).toHaveCount(historyBefore - 1);

  // Switch to RSM mode and verify it frames the (103) asymmetric reflection (~73–78°) and RSM smoothing works.
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("rsm");
  const startVal = Number(await page.getByLabel("2θ 開始 (°)", { exact: true }).inputValue());
  const endVal = Number(await page.getByLabel("2θ 終了 (°)", { exact: true }).inputValue());
  assert.ok(startVal < 74 && endVal > 77.5, `PTO RSM spans (103): ${startVal}..${endVal}`);
  await page.getByLabel("ω 行数", { exact: true }).fill("7");
  await page.getByLabel("2θ ステップ (°)", { exact: true }).fill("0.25");
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 25000 });
  const rsmSmooth = page.getByLabel("RSM 補間（スムージング）", { exact: true });
  await expect(rsmSmooth).toBeChecked();
  await expect(page.locator(".profile canvas")).toHaveAttribute("data-rsm-smooth", "1");
  await rsmSmooth.uncheck();
  await expect(page.locator(".profile canvas")).toHaveAttribute("data-rsm-smooth", "0");
  await rsmSmooth.check();

  // Open Stack Editor and verify per-layer strain controls & live readout.
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  const dialog = page.locator("dialog.stack-editor");
  await expect(dialog).toBeVisible();
  const poissonInput = dialog.getByLabel("ポアソン比 ν", { exact: true });
  await expect(poissonInput).toHaveValue("0.3");
  await dialog.getByLabel("緩和率 R (%)", { exact: true }).fill("0");
  await poissonInput.fill("0.4");
  await expect(dialog.locator(".stack-strain-readout")).toContainText("a∥ = 3.905 Å");
  await expect(dialog.locator(".stack-strain-readout")).toContainText("c⊥ = 4.085 Å");
  await dialog.getByRole("button", { name: "スタックを適用" }).click();
  await expect(dialog).toBeHidden();
  await expect(metrics).toContainText("c⊥ 4.085 Å");

  // Restore default sample so subsequent checks start cleanly.
  await page.getByLabel("試料", { exact: true }).selectOption("film");
  await expect(slider).toHaveCount(0);

  // Verify expanding each main grid panel (装置ビュー / 逆格子マップ / 回折プロファイル)
  // keeps 測定条件, ゴニオ制御, and スキャン設定 visible without horizontal overflow.
  for (const [key, openLabel, closeLabel, visibleSelector, hiddenSelector] of [
    ["instrument", "装置ビューを全体表示", "装置ビューの全体表示を戻す", ".instrument", ".recip-map"],
    ["map", "逆格子マップを全体表示", "逆格子マップの全体表示を戻す", ".recip-map", ".instrument"],
    ["profile", "回折プロファイルを全体表示", "回折プロファイルの全体表示を戻す", ".results-group", ".instrument"],
  ]) {
    await page.getByRole("button", { name: openLabel, exact: true }).click();
    await expect(page.locator(".main-col")).toHaveAttribute("data-expanded", key);
    await expect(page.locator(visibleSelector)).toBeVisible();
    await expect(page.locator(hiddenSelector)).toBeHidden();
    await expect(page.locator(".settings")).toBeVisible();
    await expect(page.locator(".axes-card")).toBeVisible();
    await expect(page.locator(".scan-panel")).toBeVisible();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `expanded ${key} has no horizontal overflow`,
    );
    await page.getByRole("button", { name: closeLabel, exact: true }).click();
    await expect(page.locator(".main-col")).toHaveAttribute("data-expanded", "");
    await expect(page.locator(hiddenSelector)).toBeVisible();
  }
}
