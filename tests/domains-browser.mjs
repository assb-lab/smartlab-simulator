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

  // c / a1 / a2 polydomain preset for perovskites.
  await domains.getByRole("button", { name: "c/a ドメイン (001)/(100)" }).click();
  await expect(chips).toHaveCount(3);
  await expect(readout).toContainText("c 60.0% · a1 20.0% · a2 20.0%");
  await chips.nth(2).click();
  await expect(dialog.getByLabel("面法線 (hkl) k")).toHaveValue("1");
  // An out-of-plane [uvw] in domain 3 is rejected with a domain-specific message.
  await dialog.getByLabel("面内の入射方向 [uvw] v").fill("1");
  const apply = dialog.getByRole("button", { name: "スタックを適用" });
  await apply.click();
  await expect(dialog.getByRole("alert")).toContainText("ドメイン 3");
  await dialog.getByLabel("面内の入射方向 [uvw] v").fill("0");
  await dialog.getByLabel("ドメインのあおり X (°)").fill("1.5");
  await expect(dialog.locator(".stack-layer").first()).toContainText("3 ドメイン");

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
  await expect(page.locator(".recip-legend")).toContainText("PTO（3 ドメイン）");
  const options = page.getByLabel("逆格子の反射").locator("option");
  await expect(options.filter({ hasText: "（a1 ドメイン）" }).first()).toBeAttached();
  await expect(options.filter({ hasText: "（a2 ドメイン）" }).first()).toBeAttached();

  // Session JSON keeps every domain, including the tilt edited above.
  const save = page.waitForEvent("download");
  await page.getByRole("button", { name: "保存 ↓" }).click();
  const json = JSON.parse(await readFile(await (await save).path(), "utf8"));
  const layer = json.stacks[json.sample.stack].layers[0];
  assert.deepEqual(
    layer.domains.map((d) => [d.label, d.normal, d.incident, d.fraction]),
    [
      ["c", [0, 0, 1], [1, 0, 0], 0.6],
      ["a1", [1, 0, 0], [0, 0, 1], 0.2],
      ["a2", [0, 1, 0], [1, 0, 0], 0.2],
    ],
  );
  assert.equal(layer.domains[2].tiltXDeg, 1.5);
  assert.ok(layer.strain, "strain settings coexist with domains");

  await page.getByLabel("試料", { exact: true }).selectOption("film");
  await page.locator(".session input[type=file]").setInputFiles({
    name: "domain-session.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(json)),
  });
  await expect(page.locator(".recip-legend")).toContainText("PTO（3 ドメイン）");
  await page.getByRole("button", { name: "薄膜スタックを編集" }).click();
  await expect(dialog.locator(".stack-domain-chip")).toHaveCount(3);
  await dialog.press("Escape");
  await expect(dialog).toHaveCount(0);

  // Restore default sample so subsequent checks start cleanly.
  await page.getByLabel("試料", { exact: true }).selectOption("film");
}
