import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { evidenceDir, runDir, slug, testSlugs } from "../support/paths.ts";
import { Then } from "./fixtures.ts";

// <evidence>/<feature>--<scenario>--<nn>-<name>--<w>x<h>[-r<retry>].png, also attached to the HTML report.
Then("I capture {string}", async ({ page, evidence, $testInfo }, name: string) => {
  const dir = evidenceDir(runDir());
  mkdirSync(dir, { recursive: true });
  // Wait for running CSS transitions/animations (e.g. a toast or dialog sliding in) to finish, bounded to 500ms.
  await page.evaluate(async () => {
    const running = document.getAnimations().filter((a) => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime));
    if (running.length) {
      await Promise.race([Promise.allSettled(running.map((a) => a.finished)), new Promise((r) => setTimeout(r, 500))]);
    }
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
  });
  const size = page.viewportSize();
  const { feature, scenario } = testSlugs($testInfo);
  const retry = $testInfo.retry ? `-r${$testInfo.retry}` : "";
  const nn = String(evidence.next()).padStart(2, "0");
  const file = join(dir, `${feature}--${scenario}--${nn}-${slug(name, 30)}--${size?.width}x${size?.height}${retry}.png`);
  await page.screenshot({ path: file });
  await $testInfo.attach(name, { path: file, contentType: "image/png" });
});
