import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";

// Primitive cell with a body-centred two-atom motif: F(100)=0 and d(200)=2 Å.
const cif = `data_Fe_test
_cell_length_a 4
_cell_length_b 4
_cell_length_c 4
_cell_angle_alpha 90
_cell_angle_beta 90
_cell_angle_gamma 90
_space_group_IT_number 1
loop_
_atom_site_label
_atom_site_type_symbol
_atom_site_fract_x
_atom_site_fract_y
_atom_site_fract_z
_atom_site_occupancy
Fe1 Fe 0 0 0 1
Fe2 Fe .5 .5 .5 1
`;

export async function checkStackEditor(page) {
  await page.setViewportSize({ width: 1320, height: 960 });
  await page.getByLabel("試料", { exact: true }).selectOption("film");
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  const dialog = page.getByRole("dialog", { name: "薄膜スタック編集" });
  await expect(dialog).toBeVisible();
  const layers = dialog.locator(".stack-layer");
  await expect(layers).toHaveCount(3);
  await dialog.getByRole("button", { name: /層を追加/ }).click();
  await expect(layers).toHaveCount(4);
  await dialog.getByRole("button", { name: "層を削除" }).click();
  await expect(layers).toHaveCount(3);
  await layers.first().click();
  const file = dialog.getByLabel("CIFファイル");
  await file.setInputFiles({
    name: "invalid.cif",
    mimeType: "text/plain",
    buffer: Buffer.from("data_bad"),
  });
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByLabel("層の名前")).toHaveValue("LCO");
  await file.setInputFiles({ name: "film.cif", mimeType: "text/plain", buffer: Buffer.from(cif) });
  await expect(dialog.getByLabel("結晶構造")).toHaveValue("cif");
  await dialog.getByLabel("層の名前").fill("Fe film");
  await dialog.getByLabel("試料名", { exact: true }).fill("Fe / SRO / STO");
  await dialog.getByLabel("膜厚 (nm)").fill("12.5");
  await dialog.getByLabel("面法線 (hkl) h").fill("1");
  await dialog.getByLabel("面法線 (hkl) l").fill("0");
  const apply = dialog.getByRole("button", { name: "スタックを適用" });
  await apply.click(); // [100] is parallel to the new normal.
  await expect(dialog.getByRole("alert")).toBeVisible();
  await dialog.getByLabel("面内の入射方向 [uvw] u").fill("0");
  await dialog.getByLabel("面内の入射方向 [uvw] v").fill("1");
  await dialog.getByRole("button", { name: "基板側へ移動" }).click();
  await expect(layers.nth(1)).toContainText("Fe film");
  await apply.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel("試料", { exact: true })).toHaveValue("custom");
  await page.getByRole("button", { name: "HKL", exact: true }).click();
  await page.getByLabel("結晶相").selectOption({ label: "Fe film" });
  const hkl = page.locator(".axes-card");
  for (const [name, value] of [
    ["h", "2"],
    ["k", "0"],
    ["l", "0"],
  ]) {
    const input = hkl.getByLabel(name, { exact: true });
    await input.fill(value);
    await input.press("Tab");
  }
  const factor = page.getByLabel("指定反射の面間隔と構造因子");
  await expect(factor).toContainText("d = 2.0000 Å");
  assert.ok(Number((await factor.textContent()).match(/² = ([\d.eE+-]+)/)[1]) > 100);
  await hkl.getByLabel("h", { exact: true }).fill("1");
  await hkl.getByLabel("h", { exact: true }).press("Tab");
  await expect(factor).toContainText("d = 4.0000 Å");
  assert.ok(Number((await factor.textContent()).match(/² = ([\d.eE+-]+)/)[1]) < 1e-12);
  const phaseGroup = page.getByRole("group", { name: "逆格子の表示相" });
  for (const label of ["SRO", "STO"]) {
    await phaseGroup.getByRole("button", { name: label, exact: true }).click();
  }
  await expect(page.getByLabel("逆格子の反射").locator("option").first()).toContainText("Fe film");
  // Temporarily disable and re-enable the Fe film layer from the main settings panel.
  const layerGroup = page.getByRole("group", { name: "薄膜層の有効切替" });
  const feToggle = layerGroup.getByRole("button", { name: "Fe film", exact: true });
  await expect(feToggle).toHaveAttribute("aria-pressed", "true");
  await feToggle.click();
  await expect(feToggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".recip-legend")).not.toContainText("Fe film");
  await feToggle.click();
  await expect(feToggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".recip-legend")).toContainText("Fe film");
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("xrr");
  for (const [name, value] of [
    ["開始 (°)", "0.2"],
    ["終了 (°)", "0.4"],
    ["ステップ (°)", "0.1"],
  ]) {
    const field = page.getByLabel(name, { exact: true });
    await field.fill(value);
    await field.press("Tab");
  }
  await page.getByLabel("再生速度").selectOption("120");
  await page.getByRole("button", { name: "スキャン実行" }).click();
  await expect(page.getByRole("button", { name: "スキャン実行" })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".plot-note")).toContainText("3 点");
  await expect(page.locator(".plot-sub")).toContainText("Fe / SRO / STO");
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  await dialog.getByLabel("試料名", { exact: true }).fill("second revision");
  await apply.click();
  const save = page.waitForEvent("download");
  await page.getByRole("button", { name: "保存 ↓" }).click();
  const json = JSON.parse(await readFile(await (await save).path(), "utf8"));
  const recorded = json.stacks[json.scans.at(-1).sample.stack];
  assert.equal(recorded.name, "Fe / SRO / STO");
  assert.equal(recorded.layers[1].thicknessNm, 12.5);
  assert.deepEqual(recorded.layers[1].normal, [1, 0, 0]);
  assert.deepEqual(recorded.layers[1].incident, [0, 1, 0]);
  assert.equal(recorded.layers[1].source.cif, cif);
  assert.equal(json.stacks[json.sample.stack].name, "second revision");
  await page.getByLabel("試料", { exact: true }).selectOption("film");
  await page.locator(".session input[type=file]").setInputFiles({
    name: "stack-session.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(json)),
  });
  await expect(page.getByLabel("試料", { exact: true }).locator("option:checked")).toHaveText(
    "second revision",
  );
  await page.getByLabel("測定履歴").selectOption("0");
  await page.getByLabel("測定履歴").selectOption(String(json.scans.length - 1));
  await expect(page.getByLabel("試料", { exact: true }).locator("option:checked")).toContainText(
    recorded.name,
  );
  await page.getByLabel("試料", { exact: true }).selectOption("custom");
  await expect(page.getByLabel("試料", { exact: true }).locator("option:checked")).toHaveText(
    "second revision",
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("navigation", { name: "ワークスペース表示" })
    .getByRole("button", { name: "試料・軸" })
    .click();
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  await expect(dialog.getByRole("button", { name: "スタックを適用" })).toBeInViewport();
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await dialog.press("Escape");
  await expect(dialog).toHaveCount(0);
}
