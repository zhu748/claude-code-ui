import { describe, expect, it, afterEach, vi } from "vitest";
import { emptyGraph, layoutPage } from "./git-graph.ts";
import { noteRefs, refsOf, subscribeRefs } from "./git-refs.ts";
import { blameEntries } from "./blame.ts";
import type { connect } from "./client.ts";
import { dismissRemoteResult, forgetRemoteOps, remoteOpOf, runRemoteOp } from "./git-remote-ops.ts";

const c = (hash: string, ...parents: string[]) => ({ hash, parents });
const shape = (commits: ReturnType<typeof c>[]) => layoutPage(commits, emptyGraph()).rows.map((r) => ({ col: r.col, color: r.color, input: r.input.map((l) => l.hash), output: r.output.map((l) => l.hash) }));

describe("layoutPage", () => {
  it("linear history: one lane, col 0", () => {
    const rows = shape([c("c", "b"), c("b", "a"), c("a")]);
    expect(rows.map((r) => r.col)).toEqual([0, 0, 0]);
    expect(rows.map((r) => r.output)).toEqual([["b"], ["a"], []]);
    expect(new Set(rows.map((r) => r.color)).size).toBe(1);
  });

  it("branch + merge: second parent opens lane 1, rejoins at the fork", () => {
    // m merges f into main; both come from root r.
    const rows = shape([c("m", "x", "f"), c("f", "r"), c("x", "r"), c("r")]);
    expect(rows[0]).toMatchObject({ col: 0, input: [], output: ["x", "f"] });
    expect(rows[1]).toMatchObject({ col: 1, input: ["x", "f"], output: ["x", "r"] });
    expect(rows[2]).toMatchObject({ col: 0, input: ["x", "r"], output: ["r", "r"] });
    // Both lanes wait for r: the node takes the first and the second ends there.
    expect(rows[3]).toMatchObject({ col: 0, input: ["r", "r"], output: [] });
    expect(rows[1]!.color).not.toBe(rows[0]!.color);
  });

  it("octopus merge opens one lane per extra parent", () => {
    const rows = shape([c("o", "a", "b", "d"), c("a"), c("b"), c("d")]);
    expect(rows[0]!.output).toEqual(["a", "b", "d"]);
    expect(rows.map((r) => r.col)).toEqual([0, 0, 0, 0]);
  });

  it("several roots end their lanes; a new tip takes a new color", () => {
    const rows = shape([c("a"), c("b", "p"), c("p")]);
    expect(rows[0]).toMatchObject({ col: 0, output: [] });
    expect(rows[1]).toMatchObject({ col: 0, input: [], output: ["p"] });
    expect(rows[1]!.color).toBe(1);
    expect(rows[2]!.color).toBe(1);
  });

  it("a second tip gets its own lane beside the first", () => {
    const rows = shape([c("a", "r"), c("b", "r"), c("r")]);
    expect(rows[1]).toMatchObject({ col: 1, input: ["r"], output: ["r", "r"] });
  });

  it("edges end in the lane pushed for that parent, also with duplicate lanes", () => {
    const rows = layoutPage([c("a", "r"), c("b", "r"), c("r")], emptyGraph()).rows;
    // b forks from r like a: its edge goes to its own new lane 1, not to the lane of a.
    expect(rows[1]!.edges).toEqual([1]);
    expect(rows[1]!.output.map((l) => l.hash)).toEqual(["r", "r"]);
    // Both lanes end at r, which sits in the first.
    expect(rows[2]!.input).toEqual(rows[1]!.output);
    expect(rows[2]!.col).toBe(0);
    expect(rows[2]!.output).toEqual([]);
  });

  it("a merge reuses the lane that already waits for its second parent", () => {
    const rows = layoutPage([c("f", "r"), c("m", "x", "r"), c("x", "r"), c("r")], emptyGraph()).rows;
    expect(rows[1]).toMatchObject({ col: 1, edges: [1, 0] });
    expect(rows[1]!.output.map((l) => l.hash)).toEqual(["r", "x"]);
  });

  it("lanes and colors are the same when laid out in pages of 1, 2, 3 as in one pass", () => {
    const commits = [c("m", "x", "f"), c("t", "m"), c("f", "r"), c("x", "r", "q"), c("q"), c("r", "z"), c("z")];
    const one = layoutPage(commits, emptyGraph()).rows;
    for (const size of [1, 2, 3]) {
      let state = emptyGraph();
      const rows = [];
      for (let i = 0; i < commits.length; i += size) {
        const page = layoutPage(commits.slice(i, i + size), state);
        rows.push(...page.rows);
        state = page.state;
      }
      expect(rows).toEqual(one);
    }
  });

  it("does not mutate the state it continues", () => {
    const s = layoutPage([c("a", "b")], emptyGraph()).state;
    const copy = structuredClone(s);
    layoutPage([c("b")], s);
    expect(s).toEqual(copy);
  });

  it("through[i] is the output index of input lane i, -1 when the lane ends at the node", () => {
    const fixtures = [
      [c("m", "x", "f"), c("f", "r"), c("x", "r"), c("r")],
      [c("o", "a", "b", "d"), c("a"), c("b"), c("d")],
      [c("a", "p"), c("b", "p"), c("p")],
    ];
    for (const commits of fixtures) {
      const { rows } = layoutPage(commits, emptyGraph());
      rows.forEach((row, n) => {
        expect(row.through).toHaveLength(row.input.length);
        row.input.forEach((l, i) => expect(row.through[i]).toBe(l.hash === commits[n]!.hash ? -1 : row.output.indexOf(l)));
      });
    }
  });
});

describe("git-refs", () => {
  describe("git-refs", () => {
    it("noteRefs notifies subscribers only when the stamp of that folder changes; undefined is ignored", () => {
      const cwd = "/refs-test";
      let n = 0;
      const off = subscribeRefs(() => n++);
      noteRefs(cwd, undefined);
      expect([refsOf(cwd), n]).toEqual([undefined, 0]);
      noteRefs(cwd, "a");
      expect([refsOf(cwd), n]).toEqual(["a", 1]);
      noteRefs(cwd, "a");
      noteRefs(cwd, undefined);
      expect([refsOf(cwd), n]).toEqual(["a", 1]);
      noteRefs(cwd, "b");
      expect([refsOf(cwd), n]).toEqual(["b", 2]);
      off();
      noteRefs(cwd, "c");
      expect(n).toBe(2);
    });
  });
});

describe("blame", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const blame = { commits: { [A]: { author: "Ann", time: 1700000000, summary: "first" }, [B]: { author: "Bob", time: 1700100000, summary: "second" } }, lines: [A, A, null, B] };

  describe("blameEntries", () => {
    it("labels the first line of each run only", () => {
      const e = blameEntries(blame, 4);
      expect(e.map((x) => x.hash)).toEqual([A, A, null, B]);
      expect(e[0]!.label).toMatch(/^aaaaaaa .+ Ann$/);
      expect(e[1]!.label).toBe("");
      expect(e[2]!.label).toBe("not committed");
      expect(e[3]!.label).toMatch(/^bbbbbbb .+ Bob$/);
      expect(e[0]!.aria).toMatch(/^Commit aaaaaaa by Ann, /);
      expect(e[2]!.aria).toBe("Not committed");
    });
    it("lines past the blame (the empty last line, lines typed after it) have no entry", () => {
      expect(blameEntries(blame, 6).map((x) => x.hash)).toEqual([A, A, null, B]);
      expect(blameEntries(blame, 2)).toHaveLength(2);
    });
    it("untracked: every line not committed", () => {
      const e = blameEntries({ commits: {}, lines: [], untracked: true }, 3);
      expect(e.map((x) => x.hash)).toEqual([null, null, null]);
      expect(e.map((x) => x.label)).toEqual(["not committed", "", ""]);
    });
  });
});

describe("git-remote-ops", () => {
  afterEach(forgetRemoteOps);
  type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void };
  function fake() {
    const sent: { type: string; cwd: string }[] = [];
    const pending: Pending[] = [];
    const request = vi.fn((m: { type: string; cwd: string }) => {
      sent.push(m);
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    });
    return { client: { request } as unknown as ReturnType<typeof connect>, sent, pending };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const read = remoteOpOf;

  it("runRemoteOp refuses a second op for the same repository and allows another repository", () => {
    const f = fake();
    expect(runRemoteOp(f.client, { type: "git.fetch", cwd: "/p" }, "done", "run")).toBe(true);
    expect(runRemoteOp(f.client, { type: "git.fetch", cwd: "/p" }, "done", "run")).toBe(false);
    expect(runRemoteOp(f.client, { type: "git.fetch", cwd: "/p/lib" }, "done", "run")).toBe(true);
    expect(f.sent.map((m) => m.cwd)).toEqual(["/p", "/p/lib"]);
    expect(read("/p").running).toBe("run");
  });

  it("a success notes the refs stamp under the repository path and sets the result", async () => {
    const f = fake();
    runRemoteOp(f.client, { type: "git.fetch", cwd: "/ops-a" }, "Fetched", "Fetching");
    f.pending[0]!.resolve({ remote: { output: "out", refs: "s9" } });
    await flush();
    expect(refsOf("/ops-a")).toBe("s9");
    expect(refsOf("/ops-b")).toBeUndefined();
    expect(read("/ops-a")).toEqual({ running: undefined, result: { ok: true, text: "Fetched", output: "out" }, settled: 1 });
  });

  it("a failure keeps git's message; Dismiss clears only that repository", async () => {
    const f = fake();
    runRemoteOp(f.client, { type: "git.fetch", cwd: "/a" }, "d", "r");
    runRemoteOp(f.client, { type: "git.fetch", cwd: "/b" }, "d", "r");
    f.pending[0]!.reject({ message: "boom" });
    f.pending[1]!.resolve({ remote: { output: "", refs: null } });
    await flush();
    expect(read("/a").result).toEqual({ ok: false, text: "boom" });
    dismissRemoteResult("/a");
    expect(read("/a").result).toBeUndefined();
    expect(read("/b").result?.ok).toBe(true);
  });
});
