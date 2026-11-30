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
        // Only the node setup: the web setup also loads both locale files (en and vi, ~414 KB parsed) per test file, which
        // the daemon, protocol and sdk files never read (a locale test of the daemon imports the data file itself).
        test: { ...shared, setupFiles: ["vitest.env.ts"], name: "node", include: ["packages/*/test/**/*.test.ts"] },
      },
      {
        extends: true,
        // The 223 web files (jsdom) run in worker threads, not one forked process each: on Windows a forked worker has to start within vitest's fixed 60 s, which a busy machine
        // missed for one web file in most full runs ("Failed to start forks worker ... Timeout waiting for worker to respond"; never a daemon file). Nothing in them needs a process of its own.
        test: { ...shared, setupFiles: ["vitest.env.ts", "packages/web/src/vitest.setup.ts"], name: "web", include: ["packages/*/src/**/*.test.{ts,tsx}"], pool: "threads" },
      },
    ],
  },
});
