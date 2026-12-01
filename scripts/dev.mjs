#!/usr/bin/env node
// Cross-platform dev runner: starts @claude-ui/daemon and @claude-ui/web together and tears both down cleanly on exit.
import { spawn } from "node:child_process";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const workspaces = ["@claude-ui/daemon", "@claude-ui/web"];
const children = workspaces.map((ws) =>
  spawn(npm, ["run", "dev", "-w", ws], { stdio: "inherit" }),
);

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && !child.killed) {
      child.kill(process.platform === "win32" ? undefined : "SIGTERM");
    }
  }
  process.exitCode = code;
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => shutdown(0));
}

for (const child of children) {
  child.on("exit", (code) => shutdown(code ?? 0));
  child.on("error", (err) => {
    console.error(err);
    shutdown(1);
  });
}
