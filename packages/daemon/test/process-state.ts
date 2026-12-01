import { readFileSync } from "node:fs";

/** Linux containers may retain the PID of a terminated child until PID 1 reaps it. */
export function processRunning(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat[stat.lastIndexOf(")") + 2] !== "Z";
    } catch {
      // A missing /proc mount and a child that just exited both fall back to the PID check.
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw err;
  }
}
