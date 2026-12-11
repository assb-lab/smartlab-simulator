import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";

/**
 * Verify multi-orientation domains inside one film layer in Chromium:
 * - Stack editor adds a 90° in-plane rotation domain, edits fractions, removes it again
 * - c/a domain preset creates c / a1 / a2 with normalized fractions and validation errors per domain
 * - Desktop (1280×720, 1366×768) and mobile (390×844) dialog layouts stay overflow-free
 * - Applied domains appear in the map legend and reflection list, and round-trip via session JSON
 */
export async function checkOrientationDomains(page) {
  await page.setViewportSize({ width: 1320, height: 960 });
  // Built-in PbTiO3 / SrTiO3 c/a polydomain preset shows distinct c / a1± / a2± toggles and Qx-Qz spots.
  await page.getByLabel("試料", { exact: true }).selectOption("ptoCa");
  await expect(page.locator(".recip-legend")).toContainText("PTO（5 ドメイン）");
  const phaseGroup = page.getByRole("group", { name: "逆格子の表示相" });
  const a1PlusToggle = phaseGroup.getByRole("button", { name: "PTO a1+ ドメイン" });
  await expect(a1PlusToggle).toHaveAttribute("aria-pressed", "true");
  const caOptions = page.getByLabel("逆格子の反射").locator("option");
  await expect(caOptions.filter({ hasText: "（a1+ ドメイン）" }).first()).toBeAttached();
  await expect(caOptions.filter({ hasText: "（a1- ドメイン）" }).first()).toBeAttached();
  await a1PlusToggle.click();
  await expect(a1PlusToggle).toHaveAttribute("aria-pressed", "false");
  await expect(caOptions.filter({ hasText: "（a1+ ドメイン）" })).toHaveCount(0);
  await phaseGroup.getByRole("button", { name: "全表示" }).click();
  await expect(a1PlusToggle).toHaveAttribute("aria-pressed", "true");
  await expect(caOptions.filter({ hasText: "（a1+ ドメイン）" }).first()).toBeAttached();

  await page.getByLabel("試料", { exact: true }).selectOption("pto");
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  const dialog = page.getByRole("dialog", { name: "薄膜スタック編集" });
  await expect(dialog).toBeVisible();
  const domains = dialog.locator(".stack-domains");
  const chips = domains.locator(".stack-domain-chip");
  const readout = domains.locator(".stack-domain-readout");
  await expect(chips).toHaveCount(0);
  await expect(readout).toContainText("単一配向");

  // 90° in-plane rotation of cubic (001)[100] → (001)[010], splitting the fraction 50 : 50.
  await domains.getByRole("button", { name: "＋ 90° 面内回転ドメイン" }).click();
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(chips.nth(1)).toContainText("(0 0 1)[0 1 0]");
  await expect(dialog.getByLabel("面内の入射方向 [uvw] v")).toHaveValue("1");
  await expect(readout).toContainText("D1 50.0% · D2 50.0%");
  await dialog.getByLabel("ドメインの体積分率 (%)").fill("25");
  await expect(readout).toContainText("D1 66.7% · D2 33.3%");
  await expect(readout).toContainText("入力合計 75.0%");
  await dialog.getByLabel("ドメインのラベル").fill("R90");
  await expect(chips.nth(1)).toContainText("R90");
  await domains.getByRole("button", { name: "ドメインを削除" }).click();
  await expect(chips).toHaveCount(0);
  await expect(readout).toContainText("単一配向");

  // c / a1± / a2± polydomain preset upgrades pseudocubic PTO to tetragonal P4mm with ±3.614° twin tilt.
  await domains.getByRole("button", { name: "c/a ドメイン (001)/(100)" }).click();
  await expect(chips).toHaveCount(5);
  await expect(readout).toContainText("c 60.0% · a1+ 10.0% · a1- 10.0% · a2+ 10.0% · a2- 10.0%");
  await chips.nth(3).click();
  await expect(dialog.getByLabel("面法線 (hkl) k")).toHaveValue("1");
  // An out-of-plane [uvw] in domain 4 is rejected with a domain-specific message.
  await dialog.getByLabel("面内の入射方向 [uvw] v").fill("1");
  const apply = dialog.getByRole("button", { name: "スタックを適用" });
  await apply.click();
  await expect(dialog.getByRole("alert")).toContainText("ドメイン 4");
  await dialog.getByLabel("面内の入射方向 [uvw] v").fill("0");
  await dialog.getByLabel("ドメインのあおり X (°)").fill("1.5");
  await expect(dialog.locator(".stack-layer").first()).toContainText("5 ドメイン");

  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 1366, height: 768 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(apply).toBeInViewport();
    assert.ok(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      `stack editor has no horizontal overflow at ${viewport.width}×${viewport.height}`,
    );
    assert.ok(
      await domains.evaluate((el) =>
        [...el.querySelectorAll("button, input")].every(
          (child) => child.getBoundingClientRect().right <= el.getBoundingClientRect().right + 1,
        ),
      ),
      `domain controls fit inside the fieldset at ${viewport.width}px`,
    );
  }
  await page.setViewportSize({ width: 1320, height: 960 });
  await apply.click();
  await expect(dialog).toHaveCount(0);

  // Domains reach the reciprocal-space legend and reflection list.
  await expect(page.locator(".recip-legend")).toContainText("PTO（5 ドメイン）");
  const options = page.getByLabel("逆格子の反射").locator("option");
  await expect(options.filter({ hasText: "（a1+ ドメイン）" }).first()).toBeAttached();
  await expect(options.filter({ hasText: "（a2+ ドメイン）" }).first()).toBeAttached();

  // Session JSON keeps every domain, including the tilt edited above.
  const save = page.waitForEvent("download");
  await page.getByRole("button", { name: "保存 ↓" }).click();
  const json = JSON.parse(await readFile(await (await save).path(), "utf8"));
  const layer = json.stacks[json.sample.stack].layers[0];
  assert.deepEqual(
    layer.domains.map((d) => [d.label, d.normal, d.incident, d.fraction]),
    [
      ["c", [0, 0, 1], [1, 0, 0], 0.6],
      ["a1+", [1, 0, 0], [0, 0, 1], 0.1],
      ["a1-", [1, 0, 0], [0, 0, 1], 0.1],
      ["a2+", [0, 1, 0], [1, 0, 0], 0.1],
      ["a2-", [0, 1, 0], [1, 0, 0], 0.1],
    ],
  );
  assert.equal(layer.source.builtin, "PTO_TET");
  assert.equal(layer.domains[3].tiltXDeg, 1.5);

  await page.getByLabel("試料", { exact: true }).selectOption("film");
  await page.locator(".session input[type=file]").setInputFiles({
    name: "domain-session.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(json)),
  });
  await expect(page.locator(".recip-legend")).toContainText("PTO（5 ドメイン）");
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  await expect(dialog.locator(".stack-domain-chip")).toHaveCount(5);
  await dialog.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Restore default sample so subsequent checks start cleanly.
  await page.getByLabel("試料", { exact: true }).selectOption("film");
}
