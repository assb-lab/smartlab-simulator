import { canvasFrame } from "./canvas-frame.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";

async function coordinates(canvas, x, y) {
  return canvas.evaluate(
    (el, point) => {
      const box = el.getBoundingClientRect();
      const { viewXmin, viewXmax, viewYmin, viewYmax } = el.dataset;
      const dx = +viewXmax - +viewXmin,
        dy = +viewYmax - +viewYmin;
      const scale = Math.min((box.width - 62) / dx, (box.height - 55) / dy);
      const px = 45 + (box.width - 62 - dx * scale) / 2 + (point.x - +viewXmin) * scale;
      const py = 17 + (box.height - 55 - dy * scale) / 2 + (+viewYmax - point.y) * scale;
      // Read the prevailing fill in a small neighbourhood; grid lines, points
      // and antialiasing can legitimately cover its centre on different GPUs.
      const pixels = el
        .getContext("2d")
        .getImageData(
          Math.round((px * el.width) / box.width) - 4,
          Math.round((py * el.height) / box.height) - 4,
          9,
          9,
        ).data;
      const counts = new Map();
      for (let i = 0; i < pixels.length; i += 4) {
        const rgb = (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];
        counts.set(rgb, (counts.get(rgb) ?? 0) + 1);
      }
      const [color] = [...counts].sort((a, b) => b[1] - a[1])[0];
      return {
        x: box.left + px,
        y: box.top + py,
        color: [color >> 16, (color >> 8) & 255, color & 255],
      };
    },
    { x, y },
  );
}

async function dragQ(page, canvas, from, to) {
  const start = await coordinates(canvas, ...from),
    end = await coordinates(canvas, ...to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
}

const viewWidth = (canvas) => canvas.evaluate((el) => +el.dataset.viewXmax - +el.dataset.viewXmin);

export async function checkMapInteractions(page) {
  await page.setViewportSize({ width: 1320, height: 960 });
  await page.reload();
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator(".stage-msg")).toHaveCount(0, { timeout: 35000 });
  await expect(page.getByLabel("線源", { exact: true })).toHaveValue("ka1");
  await page.getByLabel("線源", { exact: true }).selectOption("doublet");
  await page.getByLabel("試料", { exact: true }).selectOption("silicon");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 30000 });
  const map = page.locator(".recip-map"),
    canvas = map.locator("canvas"),
    legend = map.getByText("面外共面のブラインド領域");
  const projection = page.getByLabel("逆格子の投影"),
    wavelength = page.getByLabel("逆格子の波長");
  const triangle = map.getByRole("checkbox", { name: "入射・出射・Q" });
  const select = page.getByLabel("逆格子の反射");
  await expect(legend).toBeVisible();
  await expect(projection).toHaveValue("xz");
  await expect(triangle).toBeChecked();
  const blind = [201, 205, 213];
  const inside = [242, 244, 249];
  const outside = [248, 249, 252];
  for (const line of ["ka2", "ka1"]) {
    await wavelength.selectOption(line);
    for (const x of [-3.31, 3.31])
      assert.deepEqual(
        (await coordinates(canvas, x, 1.15)).color,
        blind,
        line + " blind region at Qx=" + x,
      );
    assert.deepEqual((await coordinates(canvas, -0.39, 4.73)).color, inside);
    assert.deepEqual((await coordinates(canvas, 6.75, 7.75)).color, outside);
  }
  const selectedBefore = await select.inputValue(),
    full = await viewWidth(canvas);
  await dragQ(page, canvas, [3.6, 4.15], [-4.2, 0.65]);
  await expect.poll(() => viewWidth(canvas)).toBeLessThan(full * 0.6);
  const intermediate = await viewWidth(canvas);
  assert.deepEqual((await coordinates(canvas, -3.31, 1.15)).color, blind);
  await dragQ(page, canvas, [-1.5, 1.4], [1.3, 3]);
  await expect.poll(() => viewWidth(canvas)).toBeLessThan(intermediate * 0.6);
  await expect(select).toHaveValue(selectedBefore);
  const magnified = await viewWidth(canvas);
  await page.getByLabel("再生速度").selectOption("1");
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.getByRole("button", { name: /停止/ })).toBeVisible();
  assert.equal(await viewWidth(canvas), magnified);
  await page.getByRole("button", { name: /停止/ }).click();
  await map.getByRole("button", { name: "全範囲に戻す" }).click();
  await expect.poll(() => viewWidth(canvas)).toBe(full);
  // Click an in-plane Qx-Qz reflection far from the default projection (|Qy| <= 0.06).
  // Off-plane reflections (|Qy| > 0.06) must NOT appear on the sample-frame Qx-Qz section.
  const xzSampleCount = Number(await canvas.getAttribute("data-visible-count"));
  const { onPlane: reflection, offPlane } = await select.evaluate((el) => {
    const parse = (choice) =>
      choice.textContent
        .match(/· Q \(([^)]+)\)/)[1]
        .split(", ")
        .map(Number);
    const initial = parse(el.selectedOptions[0]);
    const list = Array.from(el.options, parse);
    const onPlane = list.find(
      ([x, y, z]) => Math.abs(y) <= 0.06 && Math.abs(x - initial[0]) > 2 && z > 1 && z < 5,
    );
    const offPlane = list.find(
      ([x, y, z]) =>
        Math.abs(y) > 1 &&
        z > 1 &&
        z < 5 &&
        !list.some(
          ([ox, oy, oz]) => Math.abs(oy) <= 0.06 && Math.hypot(ox - x, oz - z) < 0.5,
        ),
    );
    return { onPlane, offPlane };
  });
  assert.ok(reflection);
  assert.ok(offPlane);
  const point = await coordinates(canvas, reflection[0], reflection[2]);
  // Hovering a lattice point shows phase, reflection indices without parentheses, and |F(hkl)|^2;
  // hovering an off-plane Q position or empty space shows coordinates only.
  await page.mouse.move(point.x, point.y);
  const mapTip = map.locator(".hover-tip");
  await expect(mapTip).toBeVisible();
  await expect(mapTip).toContainText(/Si -?\d+ -?\d+ -?\d+/);
  await expect(mapTip).not.toContainText("Si (");
  await expect(mapTip).toContainText("|F(hkl)|²");
  await expect(mapTip).toContainText(/2θB\(Kα₁\) = \d+\.\d{3}°/);
  const offPlaneSpot = await coordinates(canvas, offPlane[0], offPlane[2]);
  await page.mouse.move(offPlaneSpot.x, offPlaneSpot.y);
  await expect(mapTip).toBeVisible();
  await expect(mapTip).toContainText("Qx =");
  await expect(mapTip).toContainText(/2θB\(Kα₁\) = \d+\.\d{3}°/);
  await expect(mapTip).not.toContainText("|F(hkl)|²");
  const emptySpot = await coordinates(canvas, -5.5, 5.5);
  await page.mouse.move(emptySpot.x, emptySpot.y);
  await expect(mapTip).toBeVisible();
  await expect(mapTip).toContainText("Qx =");
  await expect(mapTip).not.toContainText("|F(hkl)|²");
  await page.mouse.click(point.x, point.y);
  await expect.poll(() => select.inputValue()).not.toBe(selectedBefore);
  // Out-of-plane reflection move mode: coplanar (ω & 2θ) vs equal-angle bisect (2θχ & φ).
  const moveModeSelect = page.getByLabel("反射位置への移動方式");
  await expect(moveModeSelect).toBeVisible();
  await expect(moveModeSelect).toHaveValue("coplanar");
  const nonBlindAsymIndex = await select.evaluate((el) => {
    const k = (2 * Math.PI) / 1.540593;
    return Array.from(el.options).findIndex((opt) => {
      const m = opt.textContent.match(/· Q \(([^)]+)\)/);
      if (!m) return false;
      const [qx, qy, qz] = m[1].split(", ").map(Number);
      return (
        Math.abs(qy) <= 0.06 &&
        Math.abs(qx) > 1 &&
        qz > 1 &&
        qx * qx + qz * qz >= 2 * k * Math.abs(qx)
      );
    });
  });
  assert.ok(nonBlindAsymIndex >= 0, "silicon has a non-blind Qx-Qz asymmetric reflection");
  // Verify coplanar move preserves aligned Z/Rx/Ry and shows clear fallback notes for blind/limit cases.
  await page.locator("#axis-z").fill("1.15");
  await page.locator("#axis-z").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await select.selectOption(String(nonBlindAsymIndex));
  await expect(map.locator(".recip-move-note")).toHaveCount(0);
  await map.getByRole("button", { name: "反射位置へ移動" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const coplanarTwoThetaChi = Number(await page.locator("#axis-twoThetaChi").inputValue());
  const coplanarChi = Number(await page.locator("#axis-chi").inputValue());
  const coplanarOmega = Number(await page.locator("#axis-omega").inputValue());
  const coplanarTwoTheta = Number(await page.locator("#axis-twoTheta").inputValue());
  const coplanarZ = Number(await page.locator("#axis-z").inputValue());
  assert.ok(Math.abs(coplanarTwoThetaChi) < 1e-4, "coplanar move keeps 2θχ = 0");
  assert.ok(Math.abs(coplanarChi) < 1e-4, "coplanar move keeps χ = 0");
  assert.ok(Math.abs(coplanarZ - 1.15) < 1e-4, "coplanar move preserves Z alignment");
  assert.ok(Math.abs(coplanarOmega - coplanarTwoTheta / 2) > 5, "asymmetric reflection moves ω away from θ");
  await moveModeSelect.selectOption("bisect");
  await map.getByRole("button", { name: "反射位置へ移動" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const bisectTwoThetaChi = Number(await page.locator("#axis-twoThetaChi").inputValue());
  const bisectChi = Number(await page.locator("#axis-chi").inputValue());
  assert.ok(
    Math.abs(bisectTwoThetaChi) > 1 || Math.abs(bisectChi) > 1,
    "bisect mode moves 2θχ or χ for the same asymmetric reflection",
  );
  await moveModeSelect.selectOption("coplanar");
  // Selecting an off-plane blind reflection (Si 0 2 2) in Qx-Qz projection still surfaces the blind fallback note.
  const blindInPlaneIndex = await select.evaluate((el) =>
    Array.from(el.options).findIndex((opt) => opt.textContent.startsWith("Si 0 2 2 ·")),
  );
  assert.ok(blindInPlaneIndex >= 0);
  await select.selectOption(String(blindInPlaneIndex));
  await expect(map.locator(".recip-move-note")).toContainText("ブラインド領域内のため");
  // Selecting a non-blind reflection beyond ω/θd limits (Si 3 -5 3) surfaces the limits fallback note.
  const limitFallbackIndex = await select.evaluate((el) =>
    Array.from(el.options).findIndex((opt) => opt.textContent.startsWith("Si 3 -5 3 ·")),
  );
  assert.ok(limitFallbackIndex >= 0);
  await select.selectOption(String(limitFallbackIndex));
  await expect(map.locator(".recip-move-note")).toContainText("ω・2θ の可動範囲外のため");
  await page.locator("#axis-z").fill("1");
  await page.locator("#axis-z").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const toggled = await canvasFrame(canvas);
  await triangle.uncheck();
  assert.notDeepEqual(toggled, await canvasFrame(canvas));
  await triangle.check();
  await projection.selectOption("radial");
  const inset = map.locator(".scattering-inset");
  const vectors = () =>
    inset
      .locator("line")
      .evaluateAll((lines) =>
        lines.map((line) =>
          ["x1", "y1", "x2", "y2"].map((attr) => Number(line.getAttribute(attr))),
        ),
      );
  await expect(inset.locator("line")).toHaveCount(3);
  const [ki, kf, q] = await vectors();
  assert.deepEqual(ki.slice(2), kf.slice(0, 2));
  assert.deepEqual(q.slice(0, 2), kf.slice(0, 2));
  for (const axis of [0, 1]) {
    const delta = (v) => v[2 + axis] - v[axis];
    assert.ok(Math.abs(delta(q) - (delta(kf) - delta(ki))) < 1e-8);
  }
  await wavelength.selectOption("ka2");
  await expect.poll(async () => (await vectors())[1][2]).toBeLessThan(kf[2]);
  await triangle.uncheck();
  await expect(inset).toBeHidden();
  await triangle.check();
  await expect(inset).toBeVisible();
  await expect(legend).toBeVisible();
  await projection.selectOption("xy");
  await expect(legend).toBeHidden();
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("inplane");
  await expect(moveModeSelect).toHaveCount(0);
  await projection.selectOption("xz");
  await expect(legend).toBeHidden();

  await page.getByRole("button", { name: "逆格子", exact: true }).click();
  const stage = page.locator(".stage canvas");
  await expect(page.getByText(/ホイール／ピンチで拡大/)).toBeVisible();
  const overview = await canvasFrame(stage);
  await page.getByRole("button", { name: "逆格子3Dを拡大" }).click();
  assert.notDeepEqual(overview, await canvasFrame(stage));
  await page.getByRole("button", { name: "逆格子3Dを縮小" }).click();
  await page.getByRole("button", { name: "逆格子3Dを拡大" }).click();

  // Verify Live mode (lab-frame 3D rotation & optical-plane slicing) in both 2D and 3D views.
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("symmetric");
  await projection.selectOption("radial");
  const allCount = Number(await canvas.getAttribute("data-visible-count"));
  assert.ok(xzSampleCount > 0 && xzSampleCount < allCount, "sample-frame xz shows only Qy=0 peaks");
  await projection.selectOption("xy");
  const xySampleCount = Number(await canvas.getAttribute("data-visible-count"));
  assert.ok(xySampleCount > 0 && xySampleCount < allCount, "sample-frame xy shows only Qz=0 peaks");
  await map.getByRole("button", { name: "Live", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-frame", "lab");
  await expect(page.locator(".stage-head")).toContainText("実験室座標系（Live）");
  const liveXyCount = Number(await canvas.getAttribute("data-visible-count"));
  assert.ok(liveXyCount > 0 && liveXyCount < allCount, "Live xy shows only in-plane peaks");
  const live2dBefore = await canvasFrame(canvas);
  const live3dBefore = await canvasFrame(stage);
  await page.getByLabel("φ 試料面内回転", { exact: true }).fill("35");
  await page.getByLabel("φ 試料面内回転", { exact: true }).press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  assert.notDeepEqual(live2dBefore, await canvasFrame(canvas));
  assert.notDeepEqual(live3dBefore, await canvasFrame(stage));
  await projection.selectOption("xz");
  await expect(legend).toBeVisible();
  await expect(map).toContainText("光学面上（|Qy|");
  // At phi=35°, most off-axis peaks are off the Qy=0 optical plane; rotating to phi=45° brings {220}/{111} onto it.
  const liveXzPhi35 = Number(await canvas.getAttribute("data-visible-count"));
  await page.getByLabel("φ 試料面内回転", { exact: true }).fill("45");
  await page.getByLabel("φ 試料面内回転", { exact: true }).press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const liveXzPhi45 = Number(await canvas.getAttribute("data-visible-count"));
  assert.ok(liveXzPhi45 > liveXzPhi35 && liveXzPhi45 < allCount, "phi=45 brings peaks onto Qy=0");
  await page.getByLabel("χ 試料傾斜", { exact: true }).fill("20");
  await page.getByLabel("χ 試料傾斜", { exact: true }).press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(legend).toBeHidden();
  await map.getByRole("button", { name: "試料基準", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-frame", "sample");
  await page.getByLabel("χ 試料傾斜", { exact: true }).fill("0");
  await page.getByLabel("χ 試料傾斜", { exact: true }).press("Enter");
  await page.getByLabel("φ 試料面内回転", { exact: true }).fill("0");
  await page.getByLabel("φ 試料面内回転", { exact: true }).press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });

  // Verify 1D diffraction profile drag-to-zoom on default 10–100° 2θ/ω profile.
  await page.getByLabel("試料", { exact: true }).selectOption("film");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const profile = page.locator(".profile"),
    profileCanvas = profile.locator("canvas");
  await expect(page.getByLabel("開始 (°)", { exact: true })).toHaveValue("10");
  await expect(page.getByLabel("終了 (°)", { exact: true })).toHaveValue("100");
  await expect(page.getByLabel("ステップ (°)", { exact: true })).toHaveValue("0.02");
  await expect(page.getByLabel("スピード (°/min)", { exact: true })).toHaveValue("3");
  const full1dSpan = await profileCanvas.evaluate(
    (el) => Number(el.dataset.viewXmax) - Number(el.dataset.viewXmin),
  );
  const pBox = await profileCanvas.boundingBox();
  const profileClean = await canvasFrame(profileCanvas);
  // Hovering the STO (200) peak (~46.47° in 10..100°) shows material, HKL and |F(hkl)|^2;
  // hovering background (~35°) shows angle and intensity only, with no stale trail left behind.
  const plotLeft = pBox.x + 51,
    plotWidth = pBox.width - 71;
  await page.mouse.move(plotLeft + ((46.47 - 10) / 90) * plotWidth, pBox.y + pBox.height * 0.45);
  const profileTip = profile.locator(".hover-tip");
  await expect(profileTip).toBeVisible();
  await expect(profileTip).toContainText("STO 2 0 0");
  await expect(profileTip).not.toContainText("STO (2 0 0)");
  await expect(profileTip).toContainText("|F(hkl)|²");
  await expect(profileTip).toContainText("2θB = 46.472°");
  await page.mouse.move(plotLeft + ((35 - 10) / 90) * plotWidth, pBox.y + pBox.height * 0.55);
  await expect(profileTip).toBeVisible();
  await expect(profileTip).toContainText("2θ =");
  await expect(profileTip).toContainText("cps");
  await expect(profileTip).not.toContainText("|F(hkl)|²");
  await page.mouse.move(pBox.x - 10, pBox.y - 10);
  await expect(profileTip).toHaveCount(0);
  assert.deepEqual(
    await canvasFrame(profileCanvas),
    profileClean,
    "hovering the XRD profile must not leave residual vertical lines or markers",
  );
  await page.mouse.move(pBox.x + pBox.width * 0.35, pBox.y + pBox.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(pBox.x + pBox.width * 0.55, pBox.y + pBox.height * 0.5, { steps: 5 });
  await page.mouse.up();
  await expect(profile.getByRole("button", { name: "全範囲に戻す" })).toBeVisible();
  const zoomed1dSpan = await profileCanvas.evaluate(
    (el) => Number(el.dataset.viewXmax) - Number(el.dataset.viewXmin),
  );
  assert.ok(zoomed1dSpan < full1dSpan * 0.5);
  await profile.getByRole("button", { name: "全範囲に戻す" }).click();
  await expect(profile.getByRole("button", { name: "全範囲に戻す" })).toHaveCount(0);

  // Verify RSM measurement region overlay (0D & 1D), all 4 0D RSM schemes, multi-2θ 1D snapshot tiling,
  // and variable-window 1D detector mode.
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("rsm");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const rsmModeSelect = page.getByLabel("RSM 方式", { exact: true });
  await expect(rsmModeSelect).toHaveValue("omegaStepTwoTheta");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await expect(canvas).toHaveAttribute("data-has-detector-arc", "0");
  await expect(map.locator(".recip-legend")).toContainText("RSM 測定領域");
  // Verify 0D independent absolute/relative and asymmetric ω step bounds + coupled RSM modes.
  await page.getByLabel("ω Δ開始 (°)", { exact: true }).fill("-0.5");
  await page.getByLabel("ω Δ終了 (°)", { exact: true }).fill("1.2");
  await page.getByLabel("ω Δ終了 (°)", { exact: true }).press("Enter");
  await page.getByLabel("ω 範囲指定", { exact: true }).selectOption("absolute");
  await expect(page.getByLabel("ω 開始 (°)", { exact: true })).toBeVisible();
  await page.getByLabel("ω 範囲指定", { exact: true }).selectOption("relative");
  await page.getByLabel("ω Δ開始 (°)", { exact: true }).fill("-0.3");
  await page.getByLabel("ω Δ終了 (°)", { exact: true }).fill("0.3");
  await page.getByLabel("ω Δ終了 (°)", { exact: true }).press("Enter");
  await rsmModeSelect.selectOption("omegaStepTwoThetaOmega");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await rsmModeSelect.selectOption("twoThetaOmegaStepOmega");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await rsmModeSelect.selectOption("omegaStepTwoTheta");
  // Default 1D RSM stays ω-step 2θ-scan (1D-TDI) with real-time 1D detector arc and effective exposure info.
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("1d");
  await expect(rsmModeSelect).toHaveValue("omegaStepTwoTheta");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await expect(canvas).toHaveAttribute("data-has-detector-arc", "1");
  await expect(map.locator(".recip-legend")).toContainText("1D 検出器開口");
  await expect(page.locator(".measurement-estimate")).toContainText("実効露光");
  // Switch to high-speed ω-scan (2θ-step, 1D single exposure) and verify asymmetric multi-2θ tiling + presets.
  await rsmModeSelect.selectOption("twoThetaStepOmega");
  await expect(page.getByLabel("スピード (°/min)", { exact: true })).toHaveValue("10");
  const windowInput = page.getByLabel("1D 開口幅 (2θ°)", { exact: true });
  await expect(windowInput).toHaveValue("3.8");
  await expect(page.locator(".measurement-estimate")).toContainText("スキャン数 1");
  await page.getByLabel("2θ 範囲指定", { exact: true }).selectOption("relative");
  await page.getByLabel("2θ Δ開始 (°)", { exact: true }).fill("-5");
  await page.getByLabel("2θ Δ終了 (°)", { exact: true }).fill("2");
  await page.getByLabel("2θ Δ終了 (°)", { exact: true }).press("Enter");
  await expect(page.locator(".measurement-estimate")).toContainText("スキャン数 2");
  const rsm1dDefaultFrame = await canvasFrame(canvas);
  await page.getByRole("button", { name: "最大 7.35°" }).click();
  await expect(windowInput).toHaveValue("7.35");
  await expect(page.locator(".measurement-estimate")).toContainText("スキャン数 1");
  assert.notDeepEqual(rsm1dDefaultFrame, await canvasFrame(canvas));
  await page.getByRole("button", { name: "標準 3.8°" }).click();
  await expect(windowInput).toHaveValue("3.8");
  await page.getByLabel("2θ Δ開始 (°)", { exact: true }).fill("-1.9");
  await page.getByLabel("2θ Δ終了 (°)", { exact: true }).fill("1.9");
  await page.getByLabel("2θ Δ終了 (°)", { exact: true }).press("Enter");
  await page.getByLabel("再生速度").selectOption("600");
  await page.getByLabel("ω ステップ (°)", { exact: true }).fill("0.2");
  await page.getByLabel("ω ステップ (°)", { exact: true }).press("Enter");
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.getByRole("button", { name: /スキャン実行/ })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".profile .plot-sub")).toContainText("RSM (高速ωスキャン · 1D)");
  // Switch to 1D single exposure (stationary/multi-2θ, ω-step still exposure) and run a quick scan.
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("1d-single");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await expect(canvas).toHaveAttribute("data-has-detector-arc", "1");
  await page.getByLabel("ω ステップ (°)", { exact: true }).fill("0.5");
  await page.getByLabel("ω ステップ (°)", { exact: true }).press("Enter");
  await page.getByLabel("露光時間 (秒/ステップ)", { exact: true }).fill("0.5");
  await page.getByLabel("露光時間 (秒/ステップ)", { exact: true }).press("Enter");
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.getByRole("button", { name: /スキャン実行/ })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".profile .plot-sub")).toContainText("RSM (1Dシングル露光)");
  // Verify 2D wide-area RSM (χ-step, 2θ/ω-scan): 2D-XRD optics, auto Qy–Qz projection, distance selector, return-to-start toggle, and scan execution.
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("2d");
  await expect(rsmModeSelect).toHaveValue("chiStepTwoThetaOmega");
  await expect(page.locator(".optics-details summary")).toContainText("2D-XRD");
  await expect(page.getByLabel("逆格子の投影")).toHaveValue("yz");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await expect(canvas).toHaveAttribute("data-has-detector-arc", "1");
  await expect(map.locator(".recip-legend")).toContainText("2D 検出器開口");
  await expect(page.getByLabel("χ ステップ数")).toContainText("5 ステップ");
  await page.getByLabel("検出器距離 (mm)", { exact: true }).selectOption("300");
  await expect(page.getByLabel("χ ステップ数")).toContainText("9 ステップ");
  await page.getByLabel("検出器距離 (mm)", { exact: true }).selectOption("150");
  await page.getByLabel("2θ/ω 開始 (°)", { exact: true }).fill("40");
  await page.getByLabel("2θ/ω 終了 (°)", { exact: true }).fill("50");
  await page.getByLabel("2θ/ω ステップ (°)", { exact: true }).fill("1");
  await page.getByLabel("χ 開始 (°)", { exact: true }).fill("-5");
  await page.getByLabel("χ 終了 (°)", { exact: true }).fill("25");
  await page.getByLabel("χ 終了 (°)", { exact: true }).press("Enter");
  const returnToggle = page.getByLabel("測定後に元位置へ戻す", { exact: true });
  await expect(returnToggle).toBeChecked();
  const chiBefore2d = await page.locator("#axis-chi").inputValue();
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.getByRole("button", { name: /スキャン実行/ })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".profile .plot-sub")).toContainText("RSM (2D · χステップ 2θ/ω)");
  // With return-to-start enabled (default), χ returns to its pre-scan position.
  await expect(page.locator("#axis-chi")).toHaveValue(chiBefore2d);
  // With return-to-start disabled, the goniometer stays at the scan's end pose.
  await returnToggle.uncheck();
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.getByRole("button", { name: /スキャン実行/ })).toBeVisible({ timeout: 30000 });
  await expect(page.locator("#axis-chi")).toHaveValue("25");
  await returnToggle.check();
  // Verify In-plane RSM: auto Qx–Qy projection, in-plane schemes, grouped rows, and scan execution.
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("inplaneRsm");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(page.getByLabel("逆格子の投影")).toHaveValue("xy");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await expect(rsmModeSelect).toHaveValue("phiStepTwoThetaChiPhi");
  await rsmModeSelect.selectOption("twoThetaChiStepPhi");
  await expect(canvas).toHaveAttribute("data-has-planned-region", "1");
  await rsmModeSelect.selectOption("phiStepTwoThetaChiPhi");
  await page.getByLabel("2θχ 範囲指定", { exact: true }).selectOption("relative");
  await page.getByLabel("2θχ Δ開始 (°)", { exact: true }).fill("-1");
  await page.getByLabel("2θχ Δ終了 (°)", { exact: true }).fill("1");
  await page.getByLabel("2θχ ステップ (°)", { exact: true }).fill("0.5");
  await page.getByLabel("φ 行数", { exact: true }).fill("5");
  await page.getByLabel("φ 行数", { exact: true }).press("Enter");
  await page.getByRole("button", { name: /スキャン実行/ }).click();
  await expect(page.getByRole("button", { name: /スキャン実行/ })).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".profile h2")).toHaveText("面内逆格子マップ");
  // Verify every grouped measurement row stays aligned on one horizontal line on desktop.
  const rowWraps = await page.evaluate(() =>
    [...document.querySelectorAll(".measurement-row")].map((row) => {
      const tops = [...row.children].map((el) => Math.round(el.getBoundingClientRect().top));
      return Math.max(...tops) - Math.min(...tops);
    }),
  );
  assert.ok(
    rowWraps.every((spread) => spread <= 4),
    `expected grouped measurement rows to stay aligned without mid-group wrapping, got ${JSON.stringify(rowWraps)}`,
  );
  // 1D continuous mode is also available on symmetric 2θ/ω scans.
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("symmetric");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("1d");
  await expect(canvas).toHaveAttribute("data-has-detector-arc", "1");
  await expect(page.locator(".measurement-estimate")).toContainText("1D-TDI 開口");
  await page.getByLabel("スキャンモード", { exact: true }).selectOption("continuous");
  await expect(canvas).toHaveAttribute("data-has-detector-arc", "0");

  // Verify the alignment & measurement workflow tab end-to-end.
  await page.getByLabel("再生速度").selectOption("600");
  await page.getByRole("button", { name: "手順", exact: true }).click();
  await page.getByRole("button", { name: "未調整試料をセット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  const runScan = async () => {
    await page.getByRole("button", { name: /スキャン実行/ }).click();
    await expect(page.getByRole("button", { name: /スキャン実行/ })).toBeVisible({ timeout: 30000 });
  };
  await page.getByRole("button", { name: "Z走査セット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await runScan();
  await page.getByRole("button", { name: /半割り Z=/ }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.getByRole("button", { name: "ω走査セット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await runScan();
  await page.getByRole("button", { name: /→ Ry補正/ }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.getByRole("button", { name: "基板ωセット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await runScan();
  await page.getByRole("button", { name: /Δω=.*→ Ry補正/ }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.getByRole("button", { name: "基板Rxセット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await runScan();
  await page.getByRole("button", { name: /Rx=.*へ/ }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.getByRole("button", { name: "2θ/ω セット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await runScan();
  await expect(page.locator(".plot-note")).toContainText("4501 点");
  await page.getByRole("button", { name: "膜位置へ移動 & ωセット" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await runScan();
  await expect(page.locator(".peak-readout")).toContainText("FWHM");
  await page.getByRole("button", { name: "整列済みに戻す" }).click();
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.getByRole("button", { name: "軸位置", exact: true }).click();
  // Out-of-range axis input displays a fixed warning toast without shifting layout.
  await page.locator("#axis-omega").fill("-10");
  await page.locator("#axis-omega").press("Enter");
  const toast = page.locator(".toast.error");
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("ω の入力範囲は -5 ～ 90 ° です。");
  assert.equal(
    await toast.evaluate((el) => getComputedStyle(el).position),
    "fixed",
  );
  await toast.getByRole("button", { name: "エラーを閉じる" }).click();
  await expect(toast).toHaveCount(0);

  // Verify coupled axis controls (2θ/θ, 2θ/ω, 2θχ/φ) and planned-trace error toast.
  await page.getByLabel("アームの操作座標").selectOption("coupled");
  await page.locator("#coupled-2theta-theta").fill("40");
  await page.locator("#coupled-2theta-theta").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(page.locator("#axis-omega")).toHaveValue("20");
  await page.locator("#axis-omega").fill("22");
  await page.locator("#axis-omega").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.locator("#coupled-2theta-omega").fill("44");
  await page.locator("#coupled-2theta-omega").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(page.locator("#axis-omega")).toHaveValue("24");
  await page.locator("#coupled-2thetachi-phi").fill("20");
  await page.locator("#coupled-2thetachi-phi").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(page.locator("#axis-phi")).toHaveValue("10");
  await page.locator("#coupled-2thetachi-phi").fill("0");
  await page.locator("#coupled-2thetachi-phi").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  // Trigger planned-trace θd limit error via a valid ω offset (twoTheta=40, omega=35 → θd=-10° at 2θ=10°)
  // and verify it surfaces as a toast (no inline .recip-error).
  await page.getByLabel("アームの操作座標").selectOption("scan");
  await page.getByLabel("スキャン軸", { exact: true }).selectOption("symmetric");
  await page.locator("#axis-twoTheta").fill("40");
  await page.locator("#axis-twoTheta").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await page.locator("#axis-omega").fill("35");
  await page.locator("#axis-omega").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(page.locator(".recip-error")).toHaveCount(0);
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("予定範囲を表示できません。");
  await expect(toast).toContainText("受光アーム θd = 2θ − ω がモデル範囲");
  await page.getByLabel("アームの操作座標").selectOption("coupled");
  await page.locator("#coupled-2theta-theta").fill("46.472");
  await page.locator("#coupled-2theta-theta").press("Enter");
  await expect(page.locator(".state")).toHaveText("操作待機中", { timeout: 20000 });
  await expect(toast).toHaveCount(0);
  await page.getByLabel("アームの操作座標").selectOption("scan");

  await page.getByRole("button", { name: "逆格子", exact: true }).click();
  await page.getByRole("button", { name: "視点リセット" }).click();
  await page.getByRole("button", { name: "逆格子3Dを拡大" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await page
    .getByRole("navigation", { name: "ワークスペース表示" })
    .getByRole("button", { name: "装置", exact: true })
    .click();
  const xTag = page.locator(".stage").getByText("Qx", { exact: true });
  await expect(xTag).toBeVisible();
  await canvasFrame(stage);
  const resized = await xTag.boundingBox();
  await page.getByRole("button", { name: "視点リセット" }).click();
  await page.getByRole("button", { name: "逆格子3Dを拡大" }).click();
  await canvasFrame(stage);
  const nativeAspect = await xTag.boundingBox();
  assert.ok(
    Math.hypot(resized.x - nativeAspect.x, resized.y - nativeAspect.y) < 1,
    "responsive camera fit preserves manual magnification when switching to portrait",
  );
  await page.setViewportSize({ width: 1320, height: 960 });

  const touchContext = await page
    .context()
    .browser()
    .newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
  try {
    const phone = await touchContext.newPage();
    await phone.goto(page.url());
    await phone.evaluate(() => document.fonts.ready);
    await expect(phone.locator(".stage-msg")).toHaveCount(0, { timeout: 35000 });
    await phone
      .getByRole("navigation", { name: "ワークスペース表示" })
      .getByRole("button", { name: "Qマップ" })
      .click();
    const mobileCanvas = phone.locator(".recip-map canvas");
    await expect(mobileCanvas).toBeVisible();
    const before = await viewWidth(mobileCanvas);
    const a = await coordinates(mobileCanvas, -4, 0.8),
      b = await coordinates(mobileCanvas, 3.8, 5.2);
    const session = await touchContext.newCDPSession(phone);
    for (const [type, where] of [
      ["touchStart", a],
      ["touchMove", b],
      ["touchEnd", null],
    ]) {
      await session.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: where ? [{ x: where.x, y: where.y }] : [],
      });
    }
    await expect.poll(() => viewWidth(mobileCanvas)).toBeLessThan(before * 0.6);
    const reset = phone.getByRole("button", { name: "全範囲に戻す" });
    await expect(reset).toBeInViewport({ ratio: 1 });
    // Keep the drag and subsequent finger tap on the same emulated input device.
    const box = await reset.boundingBox();
    const tap = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const hit = await phone.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.textContent.trim(),
      tap,
    );
    assert.equal(hit, "全範囲に戻す");
    await phone.evaluate(() => {
      window.zoomInputLog = [];
      for (const type of ["pointerdown", "pointerup", "pointercancel", "click"]) {
        document.addEventListener(
          type,
          (e) =>
            window.zoomInputLog.push([
              type,
              e.target.tagName,
              e.target.textContent?.slice(0, 22),
              e.clientX,
              e.clientY,
            ]),
          { capture: true, once: true },
        );
      }
    });
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [tap],
    });
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    try {
      await expect(reset).toBeDisabled({ timeout: 15000 });
    } catch (error) {
      console.error(
        "Mobile map reset",
        tap,
        await phone.evaluate(() => ({
          events: window.zoomInputLog,
          scale: visualViewport.scale,
          offset: visualViewport.offsetTop,
        })),
      );
      throw error;
    }
    await expect.poll(() => viewWidth(mobileCanvas)).toBe(before);
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally {
    await touchContext.close();
  }
}
