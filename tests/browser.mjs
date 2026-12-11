import { canvasFrame } from "./canvas-frame.mjs";
// Exercise the shipped HTML in Chromium, including local file access without a server.
import { checkMapInteractions } from "./map-interactions.mjs";
import { checkOrientationDomains } from "./domains-browser.mjs";
import { checkStackEditor } from "./stack-browser.mjs";
import { checkStrainRelaxation } from "./strain-browser.mjs";
import { checkWebMcp } from "./webmcp-browser.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

const url = process.env.SMARTLAB_TEST_URL || pathToFileURL(resolve("dist/index.html")).href;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE,
  args: [
    "--enable-unsafe-swiftshader",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--disable-accelerated-2d-canvas",
  ],
});
try {
  const page = await browser.newPage({
    viewport: { width: 1320, height: 960 },
    acceptDownloads: true,
  });
  const errors = [];
  page.on("pageerror", (error) => {
    console.error("Browser error", error.stack);
    errors.push(error.message);
  });
  page.on("crash", () => console.error("Chromium renderer crashed"));
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "測定ワークスペース" })).toBeVisible();
  await expect(page.locator(".webmcp-badge")).toHaveCount(0);
  await expect(page.locator(".stage canvas")).toBeVisible();
  await expect(page.locator(".stage-msg")).toHaveCount(0, { timeout: 35000 });
  const stage = page.locator(".stage canvas");
  for (const viewport of [
    { width: 1366, height: 768 },
    { width: 1280, height: 720 },
  ]) {
    await page.setViewportSize(viewport);
    for (const selector of [
      ".stage canvas",
      ".recip-projection",
      ".scan-actions",
      ".profile canvas",
      ".history",
    ]) {
      await expect(page.locator(selector)).toBeInViewport({ ratio: 0.99 });
    }
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollHeight <= innerHeight + 1 &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await page.setViewportSize({ width: 1320, height: 960 });
  const map = page.locator(".recip-map");
  await expect(map.getByRole("heading", { name: "逆格子マップ" })).toBeVisible();
  // Default source is Cu Kα₁ (monochromatic CBO parallel beam); switching to doublet enables Kα₂ view.
  await expect(page.getByLabel("線源", { exact: true })).toHaveValue("ka1");
  await page.getByLabel("線源", { exact: true }).selectOption("doublet");
  await page.getByLabel("逆格子の波長").selectOption("ka2");
  await expect(map).toContainText("8.013 Å");
  await page.getByLabel("逆格子の波長").selectOption("ka1");
  await expect(map).toContainText("8.033 Å");
  await page.getByLabel("線源", { exact: true }).selectOption("ka1");
  await page.getByLabel("逆格子の投影").selectOption("xy");
  const axisTrace = map.getByRole("checkbox", { name: /測定軸/ });
  await axisTrace.uncheck();
  await expect(axisTrace).not.toBeChecked();
  await axisTrace.check();
  await page.getByLabel("逆格子の投影").selectOption("radial");
  await page.getByLabel("アームの操作座標").selectOption("physical");
  const thetaD = await page.locator("#θd").inputValue();
  const initialThetaS = Number(await page.locator("#θs").inputValue());
  await page.evaluate(() => {
    const panel = document.querySelector(".readouts");
    window.travelReadings = [];
    window.travelObserver = new MutationObserver(() =>
      window.travelReadings.push(parseFloat(panel.querySelector("strong").textContent)),
    );
    window.travelObserver.observe(panel, { subtree: true, childList: true, characterData: true });
  });
  await page.locator("#θs").fill("15");
  await page.locator("#θs").press("Enter");
  await expect(page.locator("#θd")).toHaveValue(thetaD);
  await expect(page.locator(".readouts > div strong").first()).toHaveText("15.000°", {
    timeout: 20000,
  });
  const readings = await page.evaluate(() => {
    window.travelObserver.disconnect();
    return window.travelReadings;
  });
  assert.ok(
    readings.some((n) => n > 15 && n < initialThetaS),
    "the source arm crosses intermediate coordinates",
  );
  await page.getByLabel("アームの操作座標").selectOption("scan");
  await expect(page.locator("#axis-omega")).toHaveValue("15");
  const before = await canvasFrame(stage);
  await page.getByRole("button", { name: "装置全体", exact: true }).click();
  const after = await canvasFrame(stage);
  assert.notDeepEqual(before, after);
  await page.getByRole("button", { name: "試料台", exact: true }).click();
  const rxLabel = page.getByText("Rx モーター", { exact: true });
  const ryLabel = page.getByText("Ry モーター", { exact: true });
  await expect(rxLabel).toBeVisible();
  await expect(ryLabel).toBeVisible();
  const rxBox = await rxLabel.boundingBox(),
    ryBox = await ryLabel.boundingBox();
  assert.ok(
    rxBox.x + rxBox.width < ryBox.x ||
      ryBox.x + ryBox.width < rxBox.x ||
      rxBox.y + rxBox.height < ryBox.y ||
      ryBox.y + ryBox.height < rxBox.y,
  );
  await page.getByRole("button", { name: "軸名", exact: true }).click();
  await expect(rxLabel).toBeHidden();
  await expect(ryLabel).toBeHidden();
  await page.getByRole("button", { name: "軸名", exact: true }).click();
  await page.getByRole("button", { name: "Z 昇降部" }).click();
  await expect(page.getByText("Z モーター", { exact: true })).toBeVisible();
  await page.getByLabel("Z 試料高さ", { exact: true }).fill("1.5");
  await page.getByLabel("Z 試料高さ", { exact: true }).press("Enter");
  await expect(page.locator(".stage-foot")).toContainText("Z = 1.500 mm", { timeout: 20000 });
  await page.getByRole("button", { name: "RxRy ヘッド" }).click();
  await expect(rxLabel).toBeVisible();
  await page.getByRole("button", { name: "光学系", exact: true }).click();
  const incidentPreset = page.getByRole("button", { name: "入射光学系" });
  const receivingPreset = page.getByRole("button", { name: "受光光学系" });
  await expect(incidentPreset).toHaveAttribute("aria-pressed", "true");
  const incident = await canvasFrame(stage);
  await receivingPreset.click();
  await expect(receivingPreset).toHaveAttribute("aria-pressed", "true");
  assert.notDeepEqual(incident, await canvasFrame(stage));
  const engravings = page.getByRole("button", { name: "刻印を拡大" });
  await engravings.click();
  await expect(engravings).toHaveAttribute("aria-pressed", "true");
  await expect(stage).toHaveAccessibleName(/PSA open、Soller slit 2\.5 deg の順/);
  const cabling = page.getByRole("button", { name: "配線を拡大" });
  await cabling.click();
  await expect(cabling).toHaveAttribute("aria-pressed", "true");
  await expect(stage).toHaveAccessibleName(/⑦・⑧・⑨は接続、⑩は空き/);
  await page.locator("#axis-twoThetaChi").fill("32");
  await page.locator("#axis-twoThetaChi").press("Enter");
  await expect(receivingPreset).toHaveAttribute("aria-pressed", "true");
  await incidentPreset.click();
  await page.getByLabel("χ 試料傾斜", { exact: true }).fill("25");
  await page.getByLabel("χ 試料傾斜", { exact: true }).press("Enter");
  await expect(page.locator(".readouts > div").nth(2)).not.toContainText("23.236");
  await page.getByLabel("試料", { exact: true }).selectOption("silicon");
  const slot1 = page.getByLabel("受光ユニット1（試料側）", { exact: true });
  const slot2 = page.getByLabel("受光ユニット2（検出器側）", { exact: true });
  await receivingPreset.click();
  await expect(slot1).toHaveText("PSA open");
  await expect(slot2).toHaveText("Soller slit 2.5 deg");
  await expect(stage).toHaveAccessibleName(/PSA open、Soller slit 2\.5 deg の順/);
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("inplane");
  await expect(page.getByLabel("逆格子の投影")).toHaveValue("xy");
  await page.getByLabel("逆格子の投影").selectOption("radial");
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("detector");
  await expect(page.getByLabel("逆格子の投影")).toHaveValue("radial");
  await expect(page.locator(".settings")).toContainText("In-plane PSC 0.5deg (short)");
  await expect(slot1).toHaveText("PSA open");
  await expect(slot2).toHaveText("In-plane PSA 0.5deg");
  await expect(stage).toHaveAccessibleName(/PSA open、In-plane PSA 0\.5deg の順/);
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("symmetric");
  await expect(page.getByLabel("逆格子の投影")).toHaveValue("xz");
  await expect(stage).toHaveAccessibleName(/PSA open、Soller slit 2\.5 deg の順/);
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("inplane");
  await expect(page.locator("#axis-omega")).toHaveValue("0.3");
  await expect(page.locator("#axis-twoTheta")).toHaveValue("0.3");
  await expect(page.locator("#axis-chi")).toHaveValue("0");
  await page.getByLabel("線源", { exact: true }).selectOption("ka1");
  await expect(page.locator(".measurement-estimate")).toContainText("30 分");
  await expect(page.locator(".measurement-estimate")).toContainText("5,626 点");
  await page.getByLabel("範囲指定", { exact: true }).selectOption("relative");
  await expect(page.locator(".measurement-estimate")).toContainText("絶対位置 10 ～ 100");
  await page.getByLabel("範囲指定", { exact: true }).selectOption("absolute");
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("step");
  await expect(page.getByLabel("計数時間 (秒/点)")).toBeVisible();
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("continuous");
  async function setScanField(label, value) {
    const control = page.getByLabel(label, { exact: true });
    await control.fill(String(value));
    await control.press("Tab");
  }
  await setScanField("開始 (°)", 45.303);
  await setScanField("終了 (°)", 49.303);
  await setScanField("ステップ (°)", 0.1);
  await expect(page.locator(".measurement-estimate")).toContainText("41 点");
  await page.getByRole("button", { name: "スキャン実行" }).click();
  await expect(page.getByRole("button", { name: "スキャン実行" })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".plot-note")).toContainText("41 点");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "CSV 出力" }).click();
  const csv = await readFile(await (await downloaded).path(), "utf8");
  const [header, ...lines] = csv.trim().split("\n");
  assert.equal(lines.length, 41);
  const cols = header.split(",");
  let max = -Infinity,
    peak = 0;
  for (const line of lines) {
    const point = Object.fromEntries(line.split(",").map((v, i) => [cols[i], v]));
    assert.equal(point.sample, "silicon");
    assert.equal(point.spectrum, "ka1");
    assert.equal(point.incident_collimator, "In-plane PSC 0.5deg (short)");
    assert.equal(point.receiving_unit_1, "PSA open");
    assert.equal(point.receiving_unit_2, "In-plane PSA 0.5deg");
    assert.ok(Math.abs(+point.phi - Number(point.twoThetaChi) / 2) < 1e-7);
    assert.ok(Math.abs(+point.beta_deg) < 1e-9);
    if (+point.model_cps > max) {
      max = +point.model_cps;
      peak = +point.scan_coordinate;
    }
  }
  assert.ok(Math.abs(peak - 47.303) < 0.01 && max > 1000);
  await page.locator(".profile canvas").click({ position: { x: 110, y: 82 } });
  await expect(page.locator(".plot-note")).toContainText("選択点");
  await page.getByRole("button", { name: "逆格子", exact: true }).click();
  await expect(page.locator(".stage-head")).toContainText("試料座標系");
  await page
    .getByLabel("逆格子の反射")
    .selectOption({ label: "Si 4 0 0 · Q (0.00, 0.00, 4.63)" });
  await page.getByRole("button", { name: "反射位置へ移動" }).click();
  await expect(page.locator(".readouts")).toContainText("34.564", { timeout: 20000 });
  await page.getByRole("button", { name: "HKL", exact: true }).click();
  await page.getByLabel("h", { exact: true }).fill("4");
  await page.getByRole("button", { name: "等入出射角の反射位置へ" }).click();
  await expect(page.locator(".readouts")).toContainText("34.564", { timeout: 20000 });
  const save = page.waitForEvent("download");
  await page.getByRole("button", { name: "保存 ↓" }).click();
  const session = await readFile(await (await save).path(), "utf8");
  const saved = JSON.parse(session);
  assert.equal(saved.scans.at(-1).data.length, 41);
  assert.deepEqual(saved.plan.optics, { inPlane: true });
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("height");
  await page.locator("input[type=file]").setInputFiles({
    name: "session.json",
    mimeType: "application/json",
    buffer: Buffer.from(session),
  });
  await expect(page.locator(".readouts")).toContainText("34.564", { timeout: 20000 });
  await expect(slot1).toHaveText("PSA open");
  await expect(slot2).toHaveText("In-plane PSA 0.5deg");
  // Older out-of-plane plans could carry a manual PSA choice for the first slot.
  const oldOutOfPlane = structuredClone(saved);
  oldOutOfPlane.plan = {
    ...oldOutOfPlane.scans[0].plan,
    optics: { inPlane: false, standardPsa: "0.5deg" },
  };
  await page.locator("input[type=file]").setInputFiles({
    name: "older-psa-session.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(oldOutOfPlane)),
  });
  await expect(slot1).toHaveText("PSA open");
  await expect(slot2).toHaveText("Soller slit 2.5 deg");
  // A completed relative run can leave the next draft beyond an axis limit.
  const repeat = structuredClone(saved);
  repeat.pose = { ...repeat.plan.base, twoThetaChi: 100 };
  repeat.plan = {
    ...repeat.plan,
    base: repeat.pose,
    range: "relative",
    start: 0,
    end: 100,
    step: 2,
  };
  await page.locator("input[type=file]").setInputFiles({
    name: "relative-repeat.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(repeat)),
  });
  // Reading the file starts a coordinated restore. Wait for that restore to finish
  // before exercising the validation and the next import.
  await expect(page.getByLabel("範囲指定", { exact: true })).toHaveValue("relative", {
    timeout: 20000,
  });
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 30000 });
  await expect(page.locator(".measurement-error")).toContainText("2θχ", { timeout: 20000 });
  await expect(page.locator(".plot-note")).toContainText("41 点");
  // A version-1 file from before optical trains were saved must still replay in-plane.
  saved.version = 1;
  delete saved.stacks;
  delete saved.customSample;
  delete saved.plan.optics;
  for (const scan of saved.scans) delete scan.plan.optics;
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("symmetric");
  await page.locator("input[type=file]").setInputFiles({
    name: "older-session.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(saved)),
  });
  await expect(page.locator(".settings")).toContainText("In-plane PSC 0.5deg (short)");
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("rsm");
  const rsmStart = Number(await page.getByLabel("2θ 開始 (°)", { exact: true }).inputValue());
  const rsmEnd = Number(await page.getByLabel("2θ 終了 (°)", { exact: true }).inputValue());
  await setScanField("2θ ステップ (°)", (rsmEnd - rsmStart) / 12);
  await setScanField("ω 行数", 7);
  await expect(page.locator(".measurement-estimate")).toContainText("91 点");
  await page.getByRole("button", { name: "スキャン実行" }).click();
  await expect(page.locator(".profile h2")).toHaveText("逆格子マップ");
  await expect(page.getByRole("button", { name: "スキャン実行" })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".plot-note")).toContainText("91 点");
  const measuredMap = page.locator(".profile");
  const measuredCanvas = measuredMap.locator("canvas");
  const fullMeasured = await canvasFrame(measuredCanvas);
  const area = await measuredCanvas.boundingBox();
  await page.mouse.move(area.x + area.width * 0.32, area.y + area.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width * 0.71, area.y + area.height * 0.65, { steps: 4 });
  await page.mouse.up();
  await expect(measuredMap.getByRole("button", { name: "全範囲に戻す" })).toBeVisible();
  assert.notDeepEqual(await canvasFrame(measuredCanvas), fullMeasured);
  await measuredMap.getByRole("button", { name: "全範囲に戻す" }).click();
  await expect(measuredMap.getByRole("button", { name: "全範囲に戻す" })).toHaveCount(0);
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("inplane");
  await page.getByLabel("範囲指定", { exact: true }).selectOption("relative");
  await setScanField("Δ開始 (°)", 0);
  await setScanField("Δ終了 (°)", 0.2);
  await setScanField("ステップ (°)", 0.1);
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("step");
  await setScanField("計数時間 (秒/点)", 0.2);
  await page.getByLabel("再生速度").selectOption("1");
  await expect(page.locator(".measurement-estimate")).toContainText("0.6 秒");
  await page.getByRole("button", { name: "スキャン実行" }).click();
  await expect(page.locator(".plot-note")).toContainText("3 点", { timeout: 15000 });
  const recordedCount = await page.getByLabel("測定履歴").locator("option").count();
  await setScanField("計数時間 (秒/点)", 60);
  await page.getByRole("button", { name: "スキャン実行" }).click();
  await page.getByRole("button", { name: "停止" }).click();
  await expect(page.getByLabel("測定履歴").locator("option")).toHaveCount(recordedCount);
  await expect(page.locator(".plot-note")).toContainText("3 点");
  await page.getByRole("button", { name: "モデルと資料" }).click();
  await expect(page.getByRole("dialog")).toContainText("Parratt");
  await page.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "光学系", exact: true }).click();
  await receivingPreset.click();
  await expect(receivingPreset).toBeInViewport();
  await engravings.click();
  await expect(engravings).toBeInViewport();
  await cabling.click();
  await expect(cabling).toBeInViewport();
  await page.getByRole("button", { name: "試料台", exact: true }).click();
  await page.getByRole("button", { name: "Z 昇降部" }).click();
  await expect(page.getByText("Z モーター", { exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "ゴニオ", exact: true }).click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const mobileNav = page.getByRole("navigation", { name: "ワークスペース表示" });
  for (const [label, selector] of [
    ["Qマップ", ".recip-projection"],
    ["測定", ".scan-actions"],
    ["結果", ".profile canvas"],
    ["試料・軸", ".axes-card"],
  ]) {
    await mobileNav.getByRole("button", { name: label, exact: true }).click();
    await expect(page.locator(selector)).toBeInViewport();
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollHeight <= innerHeight + 1 &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  assert.deepEqual(errors, []);
  await checkStackEditor(page);
  await checkStrainRelaxation(page);
  await checkOrientationDomains(page);
  await checkMapInteractions(page);
  await checkWebMcp(browser, url);
  assert.deepEqual(errors, []);
  if (!process.env.SMARTLAB_TEST_URL) {
    const { createServer } = await import("vite");
    const dev = await createServer({ server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
    try {
      await dev.listen();
      const { port } = dev.httpServer.address();
      await page.goto("http://127.0.0.1:" + port);
      await expect(page.locator(".stage canvas")).toBeVisible();
      await expect(page.locator(".stage-msg")).toHaveCount(0, { timeout: 35000 });
      assert.deepEqual(errors, []);
    } finally {
      await dev.close();
    }
  }
  console.log(
    "Chromium verified 3D model, camera views, axes, Si scan, HKL, RSM, CSV, session and mobile layout.",
  );
} finally {
  await browser.close();
}
