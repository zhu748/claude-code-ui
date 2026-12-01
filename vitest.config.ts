import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
const win = process.platform === "win32";
// Windows starts a process several times slower: tests that spawn many git processes need more under a full suite (files that need more than this say so themselves).
const testTimeout = win ? 60_000 : 15_000;
const shared = {
  testTimeout,
};
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./packages/web/src", import.meta.url)) } },
  test: {
    // All cores: a full suite at "50%" ran half its files at a time (a 4-core CI: 2 workers), nearly twice the wall time.
    // VITEST_MAX_WORKERS (a count or a percentage) caps it for a machine that also runs a second suite or other agents:
    // jsdom files starve there and hit the worker startup timeout.
    maxWorkers: process.env.VITEST_MAX_WORKERS ?? "100%",
    // One run-scoped temp root for everything the tests create, removed at the end.
    globalSetup: ["vitest.global.ts"],
    projects: [
      {
        extends: true,
        // Only the node setup: the web setup loads the English locale (~180 KB parsed) and jsdom shims, which
        // daemon, protocol, sdk and static web checks in packages/*/test never need.
        test: { ...shared, setupFiles: ["vitest.env.ts"], name: "node", include: ["packages/*/test/**/*.test.ts"] },
      },
      {
        extends: true,
        // Web files (jsdom and browser-facing helpers) run in worker threads without the git/execFileSync node setup.
        test: { ...shared, setupFiles: ["packages/web/src/vitest.setup.ts"], name: "web", include: ["packages/web/src/**/*.test.{ts,tsx}"], pool: "threads" },
      },
    ],
  },
});
