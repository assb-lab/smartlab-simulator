import assert from "node:assert/strict";
import { expect } from "@playwright/test";

/**
 * Verify W3C WebMCP (`document.modelContext`) integration end-to-end inside Chromium.
 * Injects a spec-compliant mock `document.modelContext` before page scripts run,
 * verifies all 10 SmartLab tools register cleanly, checks responsive header layout,
 * and exercises read/move/configure/scan/abort/supersede flows against the real App bridge.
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
      const pendingControllers = new Map();
      let nextCallId = 1;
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
          async executeTool(name, input = {}) {
            const tool = registered.get(name);
            if (!tool) throw new Error(`Unknown tool: ${name}`);
            const ac = new AbortController();
            const res = await tool.execute(input, { signal: ac.signal });
            return JSON.stringify(res);
          },
          startAbortableTool(name, input = {}) {
            const tool = registered.get(name);
            if (!tool) throw new Error(`Unknown tool: ${name}`);
            const id = nextCallId++;
            const ac = new AbortController();
            const promise = Promise.resolve()
              .then(() => tool.execute(input, { signal: ac.signal }))
              .then(
                (value) => ({ ok: true, value }),
                (err) => ({ ok: false, name: err?.name, message: err?.message ?? String(err) }),
              );
            pendingControllers.set(id, { ac, promise });
            return id;
          },
          abortTool(id) {
            pendingControllers.get(id)?.ac.abort();
          },
          awaitTool(id) {
            const entry = pendingControllers.get(id);
            pendingControllers.delete(id);
            return entry.promise;
          },
        },
      });
    });

    await page.goto(url);
    await expect(page.locator(".stage-msg")).toHaveCount(0, { timeout: 35000 });
    await expect(page.locator(".webmcp-badge")).toHaveText("WebMCP · 10");

    // Verify zero overflow across desktop viewports (1366x768, 1280x720) and mid-width (900x720).
    for (const viewport of [
      { width: 1366, height: 768 },
      { width: 1280, height: 720 },
      { width: 900, height: 720 },
    ]) {
      await page.setViewportSize(viewport);
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${viewport.width}x${viewport.height} has no horizontal overflow with WebMCP badge`,
      );
      if (viewport.width >= 1100) {
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1),
          `${viewport.width}x${viewport.height} has no vertical overflow with WebMCP badge`,
        );
      }
    }
    await page.setViewportSize({ width: 1320, height: 960 });

    const tools = await page.evaluate(() => document.modelContext.getTools());
    assert.equal(tools.length, 10);

    // 1. Read state & verify fresh post-flush updates via smartlab_set_sample_and_source
    const state = JSON.parse(
      await page.evaluate(() => document.modelContext.executeTool("smartlab_get_state", {})),
    );
    assert.equal(state.spectrum, "ka1");
    assert.equal(state.optics.train, "outOfPlane");

    const updated = JSON.parse(
      await page.evaluate(() =>
        document.modelContext.executeTool("smartlab_set_sample_and_source", {
          sample: "film",
          spectrum: "doublet",
          returnToStart: false,
          view: "optics",
        }),
      ),
    );
    assert.equal(updated.spectrum, "doublet");
    assert.equal(updated.returnToStart, false);
    assert.equal(updated.view, "optics");
    await page.evaluate(() =>
      document.modelContext.executeTool("smartlab_set_sample_and_source", {
        spectrum: "ka1",
        returnToStart: true,
        view: "goniometer",
      }),
    );

    // 2. Move to STO (200) coplanar reflection and verify UI readout updates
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

    // 3. Animated move superseded by instant scan must reject cleanly (never hang)
    const superseded = await page.evaluate(async () => {
      const moveId = document.modelContext.startAbortableTool("smartlab_move_axes", {
        axes: { omega: 5, twoTheta: 10 },
        instant: false,
      });
      await new Promise((r) => requestAnimationFrame(r));
      const scanRes = JSON.parse(
        await document.modelContext.executeTool("smartlab_run_scan", {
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
      );
      const moveOutcome = await document.modelContext.awaitTool(moveId);
      return { scanRes, moveOutcome };
    });
    assert.equal(superseded.moveOutcome.ok, false);
    assert.equal(superseded.scanRes.complete, true);
    assert.equal(superseded.scanRes.plan.optics.train, "twoDim");
    assert.ok(superseded.scanRes.pointCount > 100);
    await expect(page.locator(".optics-details summary")).toContainText("2D-XRD");

    // 4. Animated scan aborted mid-flight via AbortSignal cleanly rejects with AbortError & clears busy
    const abortedScan = await page.evaluate(async () => {
      const scanId = document.modelContext.startAbortableTool("smartlab_run_scan", {
        config: {
          mode: "symmetric",
          acquisition: "continuous",
          start: 20,
          end: 80,
          step: 0.05,
          speed: 3,
        },
        instant: false,
        playbackSpeed: 1,
      });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      document.modelContext.abortTool(scanId);
      const outcome = await document.modelContext.awaitTool(scanId);
      const after = JSON.parse(await document.modelContext.executeTool("smartlab_get_state", {}));
      return { outcome, busy: after.busy, moving: after.moving };
    });
    assert.equal(abortedScan.outcome.ok, false);
    assert.equal(abortedScan.outcome.name, "AbortError");
    assert.equal(abortedScan.busy, false);
    assert.equal(abortedScan.moving, false);

    // 5. Inspect recorded 2D RSM scan result with downsampled points + CSV export
    const result = JSON.parse(
      await page.evaluate(
        (idx) =>
          document.modelContext.executeTool("smartlab_get_scan_result", {
            scanIndex: idx,
            includePoints: true,
            maxPoints: 50,
            includeCsv: true,
          }),
        superseded.scanRes.scanIndex,
      ),
    );
    assert.equal(result.scanIndex, superseded.scanRes.scanIndex);
    assert.ok(result.stride >= 1 && result.points.length <= 50);
    assert.ok(result.csv.includes("detector_window_deg"));

    // 6. Unknown parameter / incompatible option rejection
    const rejected = await page.evaluate(async () => {
      try {
        await document.modelContext.executeTool("smartlab_configure_scan", { strat: 10 });
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(rejected, true);

    // 7. Run SPEC command via WebMCP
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
