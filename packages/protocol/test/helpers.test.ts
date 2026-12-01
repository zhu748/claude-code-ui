import { describe, expect, it } from "vitest";
import {
  agentMentions,
  checkAnswer,
  isActive,
  isBackgroundShell,
  MEDIA_INLINE_MAX,
  omitMedia,
  omittedImage,
  parseOmitted,
  partHash,
  PERMISSION_MODES,
  permissionModesFor,
  repoTree,
  type GitRepo,
  type Part,
  type Question,
} from "../src/index.ts";
import { alwaysRule, ruleString } from "../src/always-rule.ts";
import { fileNameError } from "../src/file-name.ts";
import { HARDEN, rewordRebaseArgv, tagCreateArgv, tagDeleteRemoteArgv } from "../src/git-argv.ts";
import { isRemoteOf, jiraKeyInBranch, pullRequestOf, remoteRepoOf } from "../src/pull-request.ts";
import { wslHostPath, wslPathOf } from "../src/wsl-path.ts";

describe("ruleString & alwaysRule", () => {
  it("escapes parentheses and backslashes in the content", () => {
    expect(ruleString({ toolName: "Bash", ruleContent: "echo (a) \\n" })).toBe("Bash(echo \\(a\\) \\\\n)");
    expect(ruleString({ toolName: "WebSearch" })).toBe("WebSearch");
  });
  it("uses the exact shell command", () => {
    expect(alwaysRule("Bash", { command: "git push --force origin main" })).toEqual({ toolName: "Bash", ruleContent: "git push --force origin main" });
    expect(alwaysRule("PowerShell", { command: "Get-ChildItem" })).toEqual({ toolName: "PowerShell", ruleContent: "Get-ChildItem" });
  });
  it("a command with a * has no rule (the CLI never matched the escaped form); a backslash alone is kept", () => {
    expect(alwaysRule("Bash", { command: "rm -rf build/*" })).toEqual({ unavailable: "input" });
    expect(alwaysRule("PowerShell", { command: "ls *.txt" })).toEqual({ unavailable: "input" });
    expect(alwaysRule("Bash", { command: "echo a\\nb" })).toEqual({ toolName: "Bash", ruleContent: "echo a\\nb" });
  });
  it("a pipe or a redirect has no rule; && and ; compounds keep one", () => {
    for (const command of ["echo hi | tee x", "echo hi > f 2>&1", "cat < f"]) expect(alwaysRule("Bash", { command })).toEqual({ unavailable: "input" });
    expect(alwaysRule("Bash", { command: "touch a && touch b; touch c" })).toEqual({ toolName: "Bash", ruleContent: "touch a && touch b; touch c" });
  });
  it("rejects an empty or missing command", () => {
    expect(alwaysRule("Bash", { command: "  " })).toEqual({ unavailable: "input" });
    expect(alwaysRule("PowerShell", {})).toEqual({ unavailable: "input" });
    expect(alwaysRule("Bash", null)).toEqual({ unavailable: "input" });
  });
  it("WebFetch is the whole domain, a bad URL is input", () => {
    expect(alwaysRule("WebFetch", { url: "https://docs.example.com/a?b=1" })).toEqual({ toolName: "WebFetch", ruleContent: "domain:docs.example.com" });
    expect(alwaysRule("WebFetch", { url: "not a url" })).toEqual({ unavailable: "input" });
  });
  it("WebSearch and MCP tools are whole-tool rules", () => {
    expect(alwaysRule("WebSearch", { query: "x" })).toEqual({ toolName: "WebSearch" });
    expect(alwaysRule("mcp__a__b", { x: 1 })).toEqual({ toolName: "mcp__a__b" });
  });
  it("file tools use the absolute path", () => {
    expect(alwaysRule("Write", { file_path: "/tmp/a.txt" })).toEqual({ toolName: "Edit", ruleContent: "//tmp/a.txt" });
    expect(alwaysRule("MultiEdit", { file_path: "/tmp/a.txt" })).toEqual({ toolName: "Edit", ruleContent: "//tmp/a.txt" });
    expect(alwaysRule("NotebookEdit", { notebook_path: "/tmp/n.ipynb" })).toEqual({ toolName: "Edit", ruleContent: "//tmp/n.ipynb" });
    expect(alwaysRule("Read", { file_path: "/etc/hosts" })).toEqual({ toolName: "Read", ruleContent: "//etc/hosts" });
  });
  it("converts a Windows path and escapes gitignore specials", () => {
    expect(alwaysRule("Edit", { file_path: "C:\\x\\y z" })).toEqual({ toolName: "Edit", ruleContent: "//c/x/y z" });
    expect(alwaysRule("Edit", { file_path: "/a/b[1]*?.txt" })).toEqual({ toolName: "Edit", ruleContent: "//a/b\\[1\\]\\*\\?.txt" });
  });
  it("rejects a relative or missing path", () => {
    expect(alwaysRule("Edit", { file_path: "src/a.ts" })).toEqual({ unavailable: "input" });
    expect(alwaysRule("Read", {})).toEqual({ unavailable: "input" });
  });
  it("Agent, Task and Monitor are agent, other tools are tool", () => {
    for (const t of ["Agent", "Task", "Monitor"]) expect(alwaysRule(t, {})).toEqual({ unavailable: "agent" });
    expect(alwaysRule("Skill", { skill: "x" })).toEqual({ unavailable: "tool" });
  });
});

describe("permissionModesFor", () => {
  it.each([
    [false, false, ["default", "acceptEdits", "plan", "dontAsk"]],
    [true, false, ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions"]],
    [false, true, ["default", "acceptEdits", "plan", "auto", "dontAsk"]],
    [true, true, PERMISSION_MODES],
  ])("allowBypass %s, supportsAuto %s keeps the Claude list", (allowBypass, supportsAuto, want) => {
    expect(permissionModesFor({ allowBypass, supportsAuto })).toEqual(want);
  });

  it("filters the given modes only, in their order", () => {
    const modes = ["default", "plan", "acceptEdits", "bypassPermissions"] as const;
    expect(permissionModesFor({ allowBypass: true, supportsAuto: true, modes: [...modes] })).toEqual(modes);
  });
});

describe("fileNameError", () => {
  it.each([[""], ["  "], ["."], [".."], ["a/b"], ["a\\b"], ["a\u0001b"], ["a\u007f"], ["x".repeat(256)], ["é".repeat(128)]])("refuses %j on both systems", (n) => {
    expect(fileNameError(n, false)).toBeTruthy();
    expect(fileNameError(n, true)).toBeTruthy();
  });
  it.each([["a:b"], ["a<b"], ["a?"], ["a*"], ['a"'], ["a|b"], ["a."], ["a "], ["CON"], ["con"], ["CON.txt"], ["lpt9.x"], ["NUL"]])("refuses %j on Windows only", (n) => {
    expect(fileNameError(n, true)).toBeTruthy();
    expect(fileNameError(n, false)).toBeUndefined();
  });
  it.each([[".env"], ["a b.ts"], ["ünï.md"], ["x".repeat(255)], ["console"], ["com10"], [".gitignore"]])("accepts %j", (n) => {
    expect(fileNameError(n, false)).toBeUndefined();
    expect(fileNameError(n, true)).toBeUndefined();
  });
});

describe("git-argv", () => {
  const hash = "a".repeat(40);
  it("tagCreateArgv: lightweight without a message, annotated with text", () => {
    expect(tagCreateArgv("v1", hash)).toEqual(["tag", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "")).toEqual(["tag", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "  \n ")).toEqual(["tag", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "release one")).toEqual(["tag", "-a", "-m", "release one", "v1", hash]);
  });
  it("tagCreateArgv: sign true signs (-s, the message defaults to the name), sign false overrides tag.gpgSign", () => {
    expect(tagCreateArgv("v1", hash, undefined, true)).toEqual(["tag", "-s", "-m", "v1", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "  ", true)).toEqual(["tag", "-s", "-m", "v1", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "release one", true)).toEqual(["tag", "-s", "-m", "release one", "v1", hash]);
    expect(tagCreateArgv("v1", hash, undefined, false)).toEqual(["tag", "--no-sign", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "release one", false)).toEqual(["tag", "-a", "--no-sign", "-m", "release one", "v1", hash]);
    expect(tagCreateArgv("v1", hash, "release one", undefined)).toEqual(["tag", "-a", "-m", "release one", "v1", hash]);
  });
  it("tagDeleteRemoteArgv: hardened push with a lease on the shown hash", () => {
    expect(tagDeleteRemoteArgv("origin", "v1", hash)).toEqual([...HARDEN, "push", "--no-recurse-submodules", `--force-with-lease=refs/tags/v1:${hash}`, "origin", "--delete", "refs/tags/v1"]);
  });
  it("rewordRebaseArgv: amend! commit, then autosquash rebase onto the parent or --root", () => {
    const [commit, rebase] = rewordRebaseArgv(hash, "new\n\nbody", "b".repeat(40));
    expect(commit).toEqual(["commit", "--only", "--allow-empty", "--no-verify", "-m", `amend! ${hash}\n\nnew\n\nbody`]);
    expect(rebase).toEqual(["-c", "sequence.editor=:", "rebase", "-i", "--autosquash", "--autostash", "b".repeat(40)]);
    expect(rewordRebaseArgv(hash, "new")[1]!.at(-1)).toBe("--root");
  });
});

describe("omitMedia & partHash", () => {
  const big = "A".repeat(20_000);
  const image = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const result = (output: unknown): Part => ({ type: "tool_result", id: "r1", toolUseId: "t1", output, isError: false });
  const prompt = (images: string[]): Part => ({ type: "user_text", id: "u1", text: "hi", images });
  const text = (t: string, streaming = false): Part => ({ type: "assistant_text", id: "a1", text: t, streaming });

  it("leaves out large tool_result image and document data, keeps small ones and other blocks", () => {
    const tBlock = { type: "text", text: "x" };
    const small = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(100) } };
    const out = (omitMedia(result([tBlock, image(big), small, { type: "document", source: { type: "base64", media_type: "application/pdf", data: big } }])) as Extract<Part, { type: "tool_result" }>).output as Record<string, unknown>[];
    expect(out[1]).toMatchObject({ type: "image", source: { type: "omitted", media_type: "image/png", bytes: 15000 } });
    expect(out[3]).toMatchObject({ type: "document", source: { type: "omitted", media_type: "application/pdf", bytes: 15000 } });
    expect(out[0]).toBe(tBlock);
    expect(out[2]).toBe(small);
  });

  it("replaces large user_text images with an omitted marker parseOmitted reads", () => {
    const smallUrl = "data:image/png;base64,AAAA";
    const r = omitMedia(prompt([`data:image/png;base64,${big}`, smallUrl])) as Extract<Part, { type: "user_text" }>;
    expect(parseOmitted(r.images[0]!)).toEqual({ mediaType: "image/png", bytes: 15000 });
    expect(r.images[1]).toBe(smallUrl);
    expect(parseOmitted(smallUrl)).toBeUndefined();
    expect(parseOmitted(omittedImage("image/webp", 7))).toEqual({ mediaType: "image/webp", bytes: 7 });
  });

  it("returns the same part when nothing is large", () => {
    const parts = [text("x"), result("string output"), prompt(["data:image/png;base64,AAAA"])];
    for (const p of parts) expect(omitMedia(p)).toBe(p);
    expect(MEDIA_INLINE_MAX).toBe(16_384);
  });

  it("partHash is stable, sensitive to changes, invariant to omitMedia and JSON round trips", () => {
    const h = partHash(text("hello"));
    expect(h).toMatch(/^[0-9a-z]{1,11}$/);
    expect(h.length).toBeLessThanOrEqual(16);
    expect(partHash(text("hello"))).toBe(h);
    expect(partHash(text("hellp"))).not.toBe(h);
    expect(partHash(text("hello", true))).not.toBe(h);
    expect(partHash({ type: "assistant_text", id: "a2", text: "hello", streaming: false })).not.toBe(h);

    const live = result([image(big)]);
    const omitted = omitMedia(live);
    expect(omitted).not.toBe(live);
    expect(partHash(live)).toBe(partHash(omitted));
    expect(omitMedia(omitted)).toBe(omitted);

    const p = prompt([`data:image/png;base64,${big}`]);
    const p1 = omitMedia(p);
    expect(omitMedia(p1)).toEqual(p1);
    expect(partHash(p1)).toBe(partHash(p));

    const smallPart = result([{ type: "text", text: "x" }, image("AAAA")]);
    expect(partHash(JSON.parse(JSON.stringify(smallPart)))).toBe(partHash(smallPart));
  });
});

describe("agentMentions", () => {
  const names = ["explore", "general"];
  const at = (text: string) => agentMentions(text, names).map((m) => [m.name, m.start, m.end, m.value]);
  it("finds a token at the start, after whitespace, an opening bracket or quote, and before punctuation or an ellipsis, with exclusive end offsets", () => {
    expect(at("@general look")).toEqual([["general", 0, 8, "@general"]]);
    expect(at("hi\n@explore, then @general.")).toEqual([["explore", 3, 11, "@explore"], ["general", 18, 26, "@general"]]);
    expect(at('(@explore) "@general"')).toEqual([["explore", 1, 9, "@explore"], ["general", 12, 20, "@general"]]);
    expect(at("@explore...")).toEqual([["explore", 0, 8, "@explore"]]);
  });
  it("is no mention for a folder, a file, a longer name, an email-like prefix or an unknown name", () => {
    for (const t of ["@explore/src", "@explore.md", "@explorer", "a@explore", "@nobody"]) expect(at(t)).toEqual([]);
  });
  it("keeps the first occurrence per name only and ignores pasted-content blocks", () => {
    expect(at("@explore and @explore")).toEqual([["explore", 0, 8, "@explore"]]);
    const t = 'see\n\n<pasted_content id="ab12">\n@explore\n</pasted_content id="ab12">\n @general';
    expect(at(t).map((m) => m[0])).toEqual(["general"]);
  });
});

describe("isBackgroundShell", () => {
  const bash = (extra: object = {}, input: object = { command: "x" }, tool = "Bash") =>
    ({ type: "tool_call", id: "t", toolUseId: "t", tool, input, status: "running", ...extra }) as Part;
  it("run_in_background or shell background, Bash only", () => {
    expect(isBackgroundShell(bash({ shell: "background" }))).toBe(true);
    expect(isBackgroundShell(bash({}, { command: "x", run_in_background: true }))).toBe(true);
    expect(isBackgroundShell(bash({ shell: "foreground" }))).toBe(false);
    expect(isBackgroundShell(bash())).toBe(false);
    expect(isBackgroundShell(bash({}, { run_in_background: true }, "Task"))).toBe(false);
    expect(isBackgroundShell({ type: "user_text", id: "u", text: "", images: [] })).toBe(false);
  });
});

describe("pullRequestOf / remoteRepoOf / jiraKeyInBranch", () => {
  it("Bitbucket Server, GitHub, GitLab, Bitbucket Cloud and non-links", () => {
    const bb = "https://bitbucket.example.com/projects";
    expect(pullRequestOf(`${bb}/PROJ/repos/web-app/pull-requests/318/overview`)).toEqual({ host: "bitbucket.example.com", repo: "proj/web-app", number: 318, refs: ["refs/pull-requests/318/from"] });
    expect(pullRequestOf(`${bb}/TEAM/repos/core-lib/pull-requests/439/commits`)?.repo).toBe("team/core-lib");
    expect(pullRequestOf(`${bb}/TEAM/repos/core-lib/pull-requests/439/diff#corelib%2Fsrc%2FX.java`)?.number).toBe(439);
    expect(pullRequestOf("https://host.example/bitbucket/projects/P/repos/r/pull-requests/7")?.repo).toBe("p/r");
    expect(pullRequestOf("https://host.example/users/ann/repos/dots/pull-requests/2/overview")?.repo).toBe("~ann/dots");
    expect(pullRequestOf("https://github.com/zhu748/claude-code-ui/pull/160/files")).toEqual({ host: "github.com", repo: "zhu748/claude-code-ui", number: 160, refs: ["refs/pull/160/head"] });
    expect(pullRequestOf("https://gitlab.example.com/grp/sub/app/-/merge_requests/12/diffs")).toEqual({ host: "gitlab.example.com", repo: "grp/sub/app", number: 12, refs: ["refs/merge-requests/12/head"] });
    expect(pullRequestOf("https://bitbucket.org/ws/app/pull-requests/3")).toEqual({ host: "bitbucket.org", repo: "ws/app", number: 3, refs: [] });
    for (const t of ["PRJ-1", "fix login", "https://jira.example.com/browse/PRJ-1", "https://github.com/o/r/issues/4", "https://github.com/o/r/pull/x", "ftp://github.com/o/r/pull/1"]) expect(pullRequestOf(t)).toBeUndefined();
  });
  it("remoteRepoOf / isRemoteOf / jiraKeyInBranch", () => {
    expect(remoteRepoOf("https://github.com/Zhu748/claude-code-ui.git")).toEqual({ host: "github.com", path: "zhu748/claude-code-ui" });
    expect(remoteRepoOf("git@github.com:o/r.git")).toEqual({ host: "github.com", path: "o/r" });
    expect(remoteRepoOf("ssh://git@bitbucket.example.com:7999/proj/web-app.git")).toEqual({ host: "bitbucket.example.com", path: "proj/web-app" });
    expect(remoteRepoOf("https://ann@bitbucket.example.com/scm/team/core-lib.git")).toEqual({ host: "bitbucket.example.com", path: "team/core-lib" });
    expect(remoteRepoOf("https://host.example/bitbucket/scm/~ann/dots.git")).toEqual({ host: "host.example", path: "~ann/dots" });
    expect(remoteRepoOf("/srv/git/o.git")).toBeUndefined();
    const pr = pullRequestOf("https://bitbucket.example.com/projects/TEAM/repos/core-lib/pull-requests/439/overview")!;
    expect(isRemoteOf(pr, "ssh://git@bitbucket.example.com:7999/team/core-lib.git")).toBe(true);
    expect(isRemoteOf(pr, "https://bitbucket.example.com/scm/TEAM/core-lib.git")).toBe(true);
    expect(isRemoteOf(pr, "ssh://git@bitbucket.example.com:7999/team/other-repo.git")).toBe(false);
    expect(isRemoteOf(pr, "https://other.example/scm/team/core-lib.git")).toBe(false);
    expect(jiraKeyInBranch("feature/esaca-138-trim-ticket")).toBe("ESACA-138");
    expect(jiraKeyInBranch("bugfix/PRJ-12")).toBe("PRJ-12");
    expect(jiraKeyInBranch("main")).toBeUndefined();
    expect(jiraKeyInBranch("release-0.7.1")).toBeUndefined();
  });
});

describe("checkAnswer & isActive", () => {
  const code = (input: Parameters<typeof checkAnswer>[0], text: string) => checkAnswer(input, text)?.code;
  it.each([
    ["date", "2026-12-01", undefined],
    ["date", "2026-02-30", "date"],
    ["date", "12/01/2026", "date"],
    ["date-time", "2026-12-01T10:00:00Z", undefined],
    ["date-time", "2026-12-01T10:00:00.250+01:00", undefined],
    ["date-time", "2026-12-01T10:00:00", "date-time"],
    ["date-time", "2026-13-01T10:00:00Z", "date-time"],
    ["email", "a@b.co", undefined],
    ["email", "a@b", "email"],
    ["email", "a b@c.de", "email"],
    ["uri", "https://example.com/x", undefined],
    ["uri", "example.com", "uri"],
    ["number", "0.5", undefined],
    ["number", "", "number"],
    ["integer", "2.5", "integer"],
  ] as const)("%s %j -> %s", (type, text, expected) => expect(code({ type }, text)).toBe(expected));

  it("range, length by code points and unanchored pattern", () => {
    expect(checkAnswer({ type: "integer", minimum: 1, maximum: 5 }, "9")).toEqual({ code: "maximum", limit: 5 });
    expect(code({ type: "number", minimum: 1 }, "0")).toBe("minimum");
    expect(code({ type: "text", maxLength: 1 }, "😀")).toBeUndefined();
    expect(code({ type: "text", minLength: 3 }, "😀😀")).toBe("minLength");
    expect(code({ type: "text", pattern: "\\d{3}" }, "ab123")).toBeUndefined();
    expect(code({ type: "text", pattern: "^\\d{3}$" }, "ab123")).toBe("pattern");
    expect(code({ type: "text", pattern: "(" }, "anything")).toBeUndefined();
    // ReDoS patterns (nested quantifiers, backreferences, or overly long) are skipped safely instead of hanging.
    expect(code({ type: "text", pattern: "(a+)+$" }, "a".repeat(35) + "!")).toBeUndefined();
    expect(code({ type: "text", pattern: "([a-z]+)*$" }, "a".repeat(35) + "!")).toBeUndefined();
    expect(code({ type: "text", pattern: "(a)\\1+" }, "aaa")).toBeUndefined();
    expect(code({ type: "text", pattern: "a".repeat(600) }, "b")).toBeUndefined();
  });

  const q = (question: string, extra: Partial<Question> = {}): Question => ({ question, header: question, options: [], multiSelect: false, ...extra });
  const yes = [{ label: "Yes", description: "" }, { label: "No", description: "" }];
  const deploy = q("Deploy", { options: yes });
  const where = q("Where", { when: [{ question: "Deploy", op: "eq", value: "Yes" }] });
  const all = [deploy, where];
  it("eq, neq, multi-select membership and chained inactive conditions", () => {
    expect(isActive(where, { Deploy: "Yes" }, all)).toBe(true);
    expect(isActive(where, { Deploy: "No" }, all)).toBe(false);
    expect(isActive({ ...where, when: [{ question: "Deploy", op: "neq", value: "Yes" }] }, { Deploy: "No" }, all)).toBe(true);
    expect(isActive(deploy, {}, all)).toBe(true);
    expect(isActive({ ...where, when: [{ question: "Deploy", op: "neq", value: "Yes" }] }, {}, all)).toBe(false);
    const m = q("M", { multiSelect: true, options: [{ label: "A", description: "" }, { label: "B", description: "" }] });
    const onB = q("OnB", { when: [{ question: "M", op: "eq", value: "B" }] });
    expect(isActive(onB, { M: "A, B" }, [m, onB])).toBe(true);
    expect(isActive(onB, { M: "A" }, [m, onB])).toBe(false);
    expect(isActive({ ...onB, when: [{ question: "M", op: "neq", value: "B" }] }, { M: "A" }, [m, onB])).toBe(true);
    expect(isActive({ ...onB, when: [{ question: "M", op: "neq", value: "B" }] }, { M: "A, B" }, [m, onB])).toBe(false);
    const deep = q("Deep", { when: [{ question: "Where", op: "eq", value: "x" }] });
    expect(isActive(deep, { Deploy: "No", Where: "x" }, [deploy, where, deep])).toBe(false);
    expect(isActive(deep, { Deploy: "Yes", Where: "x" }, [deploy, where, deep])).toBe(true);
  });
});

describe("repoTree & wsl-path", () => {
  const r = (path: string, kind: GitRepo["kind"], parent?: string): GitRepo => ({ path, rel: path, kind, ...(parent && { parent }) });
  it("repoTree nests entries under their parent and handles missing parents/empty lists", () => {
    const tree = repoTree([r("m", "main"), r("libs/a", "submodule", "m"), r("tools/x", "nested", "m"), r("tools/x/m", "submodule", "tools/x"), r("tools/y", "nested", "m")]);
    expect(tree.map((n) => n.path)).toEqual(["m"]);
    expect(tree[0]!.children.map((n) => n.path)).toEqual(["libs/a", "tools/x", "tools/y"]);
    expect(tree[0]!.children[1]!.children.map((n) => n.path)).toEqual(["tools/x/m"]);
    expect(repoTree([])).toEqual([]);
    expect(repoTree([r("a", "nested"), r("b", "submodule", "gone")]).map((n) => n.path)).toEqual(["a", "b"]);
    expect(repoTree([r("c", "submodule", "p"), r("p", "main")]).map((n) => [n.path, n.children.length])).toEqual([["p", 1]]);
  });

  it("wslPathOf & wslHostPath", () => {
    expect(wslPathOf("\\\\wsl.localhost\\Ubuntu\\home\\me\\")).toEqual({ distro: "Ubuntu", posix: "/home/me", root: "\\\\wsl.localhost\\Ubuntu" });
    expect(wslPathOf("//WSL$/Debian")).toEqual({ distro: "Debian", posix: "/", root: "\\\\WSL$\\Debian" });
    expect(wslPathOf("C:\\x")).toBeUndefined();
    expect(wslPathOf("\\\\server\\share\\x")).toBeUndefined();
    expect(wslPathOf("/home/me")).toBeUndefined();
    expect(wslHostPath("\\\\wsl$\\U", "/home/me/wt")).toBe("\\\\wsl$\\U\\home\\me\\wt");
    expect(wslHostPath("\\\\wsl$\\U", "/mnt/c/src")).toBe("C:\\src");
    expect(wslHostPath("\\\\wsl$\\U", "/")).toBe("\\\\wsl$\\U\\");
  });
});
