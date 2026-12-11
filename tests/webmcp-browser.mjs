import assert from "node:assert/strict";
import { expect } from "@playwright/test";

/**
 * Verify W3C WebMCP (`document.modelContext`) integration end-to-end inside Chromium.
 * Injects a spec-compliant mock `document.modelContext` before page scripts run,
 * verifies all 10 SmartLab tools register cleanly, shows the header badge, and
 * exercises read/move/configure/scan tools against the live SolidJS + Three.js UI.
 */
export async function checkWebMcp(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1320, height: 960 } });
  const errors = [];
  try {
    const page = await context.newPage();
    page.on("pageerror", (err) => {
      console.error("WebMCP page error", err.stack);
      errors.push(err.message);
    });
    await page.addInitScript(() => {
      const registered = new Map();
      Object.defineProperty(document, "modelContext", {
        configurable: true,
        value: {
          registerTool(tool, options) {
            if (registered.has(tool.name)) {
              return Promise.reject(new DOMException("Duplicate tool", "InvalidStateError"));
            }
            registered.set(tool.name, tool);
            options?.signal?.addEventListener(
              "abort",
              () => {
                registered.delete(tool.name);
              },
              { once: true },
            );
            return Promise.resolve();
          },
          getTools() {
            return [...registered.values()].map((t) => ({
              name: t.name,
              title: t.title,
              description: t.description,
              inputSchema: t.inputSchema,
              outputSchema: t.outputSchema,
              annotations: t.annotations,
            }));
          },
          async executeTool(name, input = {}, options) {
            const tool = registered.get(name);
            if (!tool) throw new Error(`Unknown tool: ${name}`);
            const res = await tool.execute(input, options);
            return JSON.stringify(res);
          },
        },
      });
    });

    await page.goto(url);
    await expect(page.locator(".stage-msg")).toHaveCount(0, { timeout: 35000 });
    await expect(page.locator(".webmcp-badge")).toHaveText("WebMCP · 10");

    // Check layout stays scroll-free at 1280x720 even with the WebMCP badge visible.
    await page.setViewportSize({ width: 1280, height: 720 });
    assert.ok(
      await page.evaluate(
        () =>
          document.documentElement.scrollHeight <= innerHeight + 1 &&
          document.documentElement.scrollWidth <= innerWidth,
      ),
      "desktop 1280x720 stays free of overflow with WebMCP badge",
    );
    await page.setViewportSize({ width: 1320, height: 960 });

    const tools = await page.evaluate(() => document.modelContext.getTools());
    assert.equal(tools.length, 10);

    // 1. Read state & list reflections
    const state = JSON.parse(
      await page.evaluate(() => document.modelContext.executeTool("smartlab_get_state", {})),
    );
    assert.equal(state.spectrum, "ka1");
    assert.equal(state.optics.train, "outOfPlane");

    // 2. Move to STO (200) coplanar reflection and check UI axis readout updates
    const moved = JSON.parse(
      await page.evaluate(() =>
        document.modelContext.executeTool("smartlab_move_to_reflection", {
          phase: "STO",
          hkl: [2, 0, 0],
          mode: "coplanar",
          instant: true,
        }),
      ),
    );
    assert.ok(Math.abs(moved.pose.twoTheta - 46.47) < 0.05);
    await expect(page.locator("#axis-twoTheta")).toHaveValue(/46\.47/);

    // 3. Configure & execute a 2D wide-area RSM scan synchronously via WebMCP
    const rsm2d = JSON.parse(
      await page.evaluate(() =>
        document.modelContext.executeTool("smartlab_run_scan", {
          config: {
            mode: "rsm",
            acquisition: "2d",
            detectorDistance: 200,
            start: 42,
            end: 50,
            step: 0.5,
            stepStart: -4,
            stepEnd: 4,
            moveToPresetBase: true,
          },
          instant: true,
        }),
      ),
    );
    assert.equal(rsm2d.complete, true);
    assert.equal(rsm2d.plan.optics.train, "twoDim");
    assert.ok(rsm2d.pointCount > 100);
    await expect(page.locator(".optics-details summary")).toContainText("2D-XRD");

    // 4. Inspect recorded scan result with CSV export
    const result = JSON.parse(
      await page.evaluate((idx) =>
        document.modelContext.executeTool("smartlab_get_scan_result", {
          scanIndex: idx,
          includeCsv: true,
        }),
      rsm2d.scanIndex),
    );
    assert.equal(result.scanIndex, rsm2d.scanIndex);
    assert.ok(result.csv.includes("detector_window_deg"));

    // 5. Run SPEC command via WebMCP
    const wa = JSON.parse(
      await page.evaluate(() =>
        document.modelContext.executeTool("smartlab_run_command", { command: "wa" }),
      ),
    );
    assert.ok(wa.message.includes("2θ"));

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
