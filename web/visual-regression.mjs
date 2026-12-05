// Install Playwright separately from the GUI. Run with --update to create reference images.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { strict as assert } from "node:assert";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const baseline = process.env.SNAPSHOT_DIR || ".local/gui-snapshots";
await mkdir(baseline, { recursive: true });
const browser = await chromium.launch({
  channel: process.env.PW_CHANNEL || undefined,
});
try {
  const page = await browser.newPage({
    viewport: { width: 1024, height: 768 },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
    locale: "zh-CN",
    timezoneId: "UTC",
  });
  page.setDefaultTimeout(10000);
  await page.route("**/api/worktrees", (route) => route.fulfill({ json: [] }));
  await page.goto(process.env.TEST_URL || "http://127.0.0.1:8174/");
  await page.locator(".palette-option").first().waitFor({ state: "attached" });
  const themes = await page
    .locator(".palette-option")
    .evaluateAll((nodes) => nodes.map((n) => n.dataset.value));
  assert.equal(themes.length, 10);
  const mountPanels = async (layout) => {
    const base = document.querySelector("script[type=module]").src;
    const { openModelPanel } = await import(new URL("models-panel.js", base));
    const { adoptPaneStyles } = await import(new URL("pane-styles.js", base));
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;inset:0;z-index:2";
    if (layout) {
      host.className = "conversation";
      host.style.zIndex = "100";
    }
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    adoptPaneStyles(root);
    root.append(
      document.querySelector("#conversation-template").content.cloneNode(true),
    );
    const { mountIcons } = await import(new URL("icons.js", base));
    mountIcons(root);
    const models = ["aurora", "iris", "mint"].map((id) => ({
      provider: "research",
      id,
      contextWindow: 128000,
    }));
    if (layout) {
      const hidden = Array.from({ length: 13 }, (_, i) => ({
        provider: "research", id: "hidden-" + i, contextWindow: 1000000,
      }));
      localStorage.setItem("rpi-hidden-models-v1", JSON.stringify(hidden.map((m) => "pi:research/" + m.id)));
      models.push(...hidden, {
        provider: "very-long-research-provider-identifier",
        id: "experiment-model-with-a-long-name",
        contextWindow: 1000000,
      });
    }
    await openModelPanel({
      root,
      project: { id: "sample" },
      session: { idle: true, model: models[0], thinking: "low" },
      role: "leader",
      valid: () => true,
      command: async () => models,
      api: async (path) =>
        path.includes("?")
          ? {
              choices: models.map((m) => ({
                id: m.provider + "/" + m.id,
                vision: layout,
                reasoning: true,
                efforts: ["low", "high"],
              })),
            }
          : {
              roles: Object.fromEntries(
                [
                  "advisor",
                  "executor",
                  "systems-optimizer",
                  "environment",
                  "general",
                  "internal",
                ].map((role) => [
                  role,
                  { backend: "pi", model: "research/iris", thinking: "high" },
                ]),
              ),
            },
    });
    if (layout) return;
    const { mountExperimentHistory } = await import(
      new URL("experiment-history.js", base)
    );
    const experiments = document.createElement("section");
    experiments.id = "snapshot-experiments";
    experiments.className = "experiment-history";
    experiments.style.cssText =
      "position:fixed;top:1rem;left:1rem;width:32rem;height:19rem;z-index:3;background:var(--surface)";
    experiments.hidden = true;
    document.body.append(experiments);
    await mountExperimentHistory(experiments, async () => [
      {
        kind: "experiment",
        id: "sample",
        title: "Does the control group change convergence speed?",
        at: "2026-12-05T10:00:00Z",
        track: "initial",
        trackLabel: "Main track",
        judgment: "valid",
        fields: [
          ["Observation", "Steps to reach the threshold decreased"],
          ["Conclusion", "Keep control setup"],
        ],
      },
    ])();
  };
  await page.evaluate(mountPanels, true);
  await checkModelBounds(page);
  if (process.argv.includes("--layout-only")) {
    console.log("Model panel bounds and keyboard navigation passed");
  } else {
    await page.evaluate(() => localStorage.removeItem("rpi-hidden-models-v1"));
    await page.reload();
    await page.locator(".palette-option").first().waitFor({ state: "attached" });
    await page.evaluate(mountPanels, false);
    await checkSnapshots(page, themes);
  }
} finally {
  await browser.close();
}

async function checkSnapshots(page, themes) {
  for (const mode of ["light", "dark"])
    for (const palette of themes) {
      await page.evaluate(
        ({ mode, palette }) => {
          document
            .querySelector('[data-options="mode"] [data-value="' + mode + '"]')
            .click();
          document
            .querySelector('.palette-option[data-value="' + palette + '"]')
            .click();
        },
        { mode, palette },
      );
      assert.ok(
        await page
          .locator(".model-pick")
          .first()
          .evaluate((e) => e.clientWidth > e.parentElement.clientWidth * 0.65),
        "Model choice lost horizontal space",
      );
      assert.equal(
        await page
          .locator(".roles [role=tab]")
          .evaluateAll((tabs) => new Set(tabs.map((t) => t.offsetTop)).size),
        1,
        "role tabs wrapped",
      );
      for (const target of ["models", "appearance", "experiments"]) {
        const panel = page.locator(
          target === "models"
            ? "#models-panel"
            : target === "experiments"
              ? "#snapshot-experiments"
              : "#appearance",
        );
        if (target === "appearance")
          await page.evaluate(() =>
            document.querySelector("#appearance").showModal(),
          );
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        if (target === "experiments")
          await panel.evaluate((e) => (e.hidden = false));
        const bytes = await panel.screenshot({
          animations: "disabled",
          caret: "hide",
        });
        if (target === "experiments")
          await panel.evaluate((e) => (e.hidden = true));
        const path = join(
          baseline,
          palette + "-" + mode + "-" + target + ".png",
        );
        if (process.argv.includes("--update")) await writeFile(path, bytes);
        else {
          const reference = await readFile(path);
          if (!bytes.equals(reference)) {
            // Ignore subpixel text rasterization differences across browser launches.
            const diff = await page.evaluate(
              async (images) => {
                const decode = async (encoded) => {
                  const data = Uint8Array.from(atob(encoded), (c) =>
                    c.charCodeAt(0),
                  );
                  const img = await createImageBitmap(
                    new Blob([data], { type: "image/png" }),
                  );
                  const ctx = new OffscreenCanvas(
                    img.width,
                    img.height,
                  ).getContext("2d");
                  ctx.drawImage(img, 0, 0);
                  img.close();
                  return ctx.getImageData(
                    0,
                    0,
                    ctx.canvas.width,
                    ctx.canvas.height,
                  );
                };
                const [a, b] = await Promise.all(images.map(decode));
                if (a.width !== b.width || a.height !== b.height) return 1;
                let count = 0;
                for (let i = 0; i < a.data.length; i += 4)
                  if (
                    [0, 1, 2, 3].some(
                      (k) => Math.abs(a.data[i + k] - b.data[i + k]) > 8,
                    )
                  )
                    count++;
                return count / (a.width * a.height);
              },
              [bytes, reference].map((b) => b.toString("base64")),
            );
            if (diff > 0.0005)
              await writeFile(path.replace(/\.png$/, ".actual.png"), bytes);
            assert.ok(
              diff <= 0.0005,
              "Visual change: " +
                path +
                " (" +
                (diff * 100).toFixed(3) +
                "% pixels)",
            );
          }
        }
        if (target === "appearance")
          await page.evaluate(() =>
            document.querySelector("#appearance").close(),
          );
      }
    }
  console.log(
    "60 panel snapshots " +
      (process.argv.includes("--update") ? "captured" : "matched"),
  );
}

async function checkModelBounds(page) {
  const panel = page.locator("#models-panel");
  const tabs = panel.getByRole("tab");
  const apply = panel.locator(".apply");
  const hidden = panel.getByRole("button", { name: "Hidden · 13" });
  for (const [width, height] of [[800, 740], [510, 650], [375, 520], [280, 300]]) {
    await panel.evaluate((dialog, [w, h]) => {
      const host = dialog.getRootNode().host;
      host.style.width = w + "px";
      host.style.height = h + "px";
    }, [width, height]);
    if (width === 800)
      assert.ok(await panel.locator(".roles").evaluate(strip => strip.scrollWidth <= strip.clientWidth + 1),
        "All seven roles should fit at full dialog width");
    await tabs.first().focus();
    await tabs.first().press("End");
    await panel.locator(".roles .selected", { hasText: "internal" }).waitFor();
    assert.ok(await tabs.last().evaluate(tab => {
      const strip = tab.parentElement.getBoundingClientRect();
      const rect = tab.getBoundingClientRect();
      return rect.left >= strip.left - 1 && rect.right <= strip.right + 1;
    }), "Last role must be visible after keyboard selection at " + width);
    await tabs.last().press("Home");
    await hidden.click();
    const choice = panel.getByRole("option", { name: /experiment-model-with-a-long-name/ });
    await choice.click();
    await apply.scrollIntoViewIfNeeded();
    // Check the actual controls, including the footer after a long change summary.
    // A screenshot cropped to <dialog> misses content drawn outside its border.
    const offenders = await panel.evaluate(dialog => {
      const box = dialog.getBoundingClientRect();
      const host = dialog.getRootNode().host.getBoundingClientRect();
      const failures = [];
      if (box.left < host.left || box.right > host.right + 1 ||
          box.top < host.top || box.bottom > host.bottom + 1) failures.push("dialog");
      for (const selector of ["fieldset", ".roles", ".model-search input", ".show-hidden",
          ".models", ".model-row", ".provider-heading", ".model-meta", ".model-more", ".efforts",
          ".window-settings", ".changes", ".apply"]) {
        for (const node of dialog.querySelectorAll(selector)) {
          const rect = node.getBoundingClientRect();
          if (rect.width && (rect.left < box.left - 1 || rect.right > box.right + 1)) {
            failures.push(selector);
            break;
          }
        }
      }
      for (const node of [dialog, dialog.querySelector(".models")]) {
        if (node.scrollWidth > node.clientWidth + 1) failures.push("horizontal overflow " + node.className);
      }
      const button = dialog.querySelector(".apply");
      const rect = button.getBoundingClientRect();
      const hit = dialog.getRootNode().elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      if (!button.contains(hit)) failures.push("apply outside hit area");
      return failures;
    });
    assert.deepEqual(offenders, [], "Model panel exceeds pane at " + width + " × " + height);
    await panel.getByRole("button", { name: "Hide hidden models" }).click();
  }
}
