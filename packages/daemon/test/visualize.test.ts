import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, linkSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, describe, afterEach, beforeEach } from "vitest";
import { VISUALIZE_CSP, VISUALIZE_FIT, VISUALIZE_SHELL, visualizePluginDir, visualizeSystem } from "../src/visualize.ts";
import { isVisualizeWrite, visualizeReadable } from "../src/visualize-write.ts";
import { canSymlink } from "./symlink-support.ts";

it("the CSP is exactly the documented policy", () => {
  expect(VISUALIZE_CSP).toBe(
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; img-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
  );
});

it("a side install finds the plugin next to its cli.js", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "viz-")), "node_modules/claude-code-ui/dist");
  mkdirSync(join(dist, "plugins/visualize/skills/visualize"), { recursive: true });
  writeFileSync(join(dist, "cli.js"), "");
  expect(visualizePluginDir(pathToFileURL(join(dist, "cli.js")).href)).toBe(join(dist, "plugins/visualize"));
});

// A fixture skill: the shipped wording is the skill author's to change, the parsing is ours.
const pluginWith = (skill: string | undefined): string => {
  const dir = mkdtempSync(join(tmpdir(), "viz-skill-"));
  if (skill !== undefined) {
    mkdirSync(join(dir, "skills/visualize"), { recursive: true });
    writeFileSync(join(dir, "skills/visualize/SKILL.md"), skill);
  }
  return dir;
};

it("visualizeSystem is the description, a blank line and the body, without frontmatter", () => {
  expect(visualizeSystem(pluginWith("---\nname: visualize\ndescription: WHEN-TEXT\n---\n\nBODY-TEXT\n"))).toBe("WHEN-TEXT\n\nBODY-TEXT");
});

it("visualizeSystem reads a CRLF skill file (a Windows checkout with autocrlf)", () => {
  expect(visualizeSystem(pluginWith("---\r\nname: visualize\r\ndescription: WHEN-TEXT\r\n---\r\nBODY-TEXT\r\n"))).toBe("WHEN-TEXT\n\nBODY-TEXT");
});

it("visualizeSystem is undefined without a description, a frontmatter, a file, a folder or a dir", () => {
  expect(visualizeSystem(pluginWith("---\nname: visualize\n---\nBODY-TEXT\n"))).toBeUndefined();
  expect(visualizeSystem(pluginWith("BODY-TEXT\n"))).toBeUndefined();
  expect(visualizeSystem(pluginWith(undefined))).toBeUndefined();
  expect(visualizeSystem(undefined)).toBeUndefined();
  expect(visualizeSystem(join(tmpdir(), "no-such-plugin"))).toBeUndefined();
});

it("the shipped skill has a description and yields a non-empty system text", () => {
  const dir = visualizePluginDir()!;
  expect(readFileSync(join(dir, "skills/visualize/SKILL.md"), "utf8")).toMatch(/^description:\s*\S/m);
  expect(visualizeSystem(dir)).toEqual(expect.stringMatching(/\S/));
});

it("visualizeSystem for OpenCode puts the HTML in the fence (no uploads folder, no file write); the Claude text is unchanged; a drifted SKILL.md falls back untransformed", () => {
  const dir = visualizePluginDir()!;
  const oc = visualizeSystem(dir, "opencode")!;
  expect(oc).not.toMatch(/Write tool|<session id>|additional working directory|uploads\//);
  expect(oc).toContain("directly in the fence");
  expect(oc).toContain("Example fragment (the fence content):");
  expect(oc).toContain("Draw one whenever the reply covers");
  expect(visualizeSystem(dir, "claude")).toBe(visualizeSystem(dir));
  expect(visualizeSystem(dir)).toContain("uploads");
  const drift = pluginWith("---\nname: visualize\ndescription: D\n---\nBODY with uploads\n");
  expect(visualizeSystem(drift, "opencode")).toBe("D\n\nBODY with uploads");
});

it("the shell script is valid and renders only a render message from the parent", () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(VISUALIZE_SHELL)![1]!;
  const written: string[] = [];
  const handlers: ((e: unknown) => void)[] = [];
  const posted: unknown[] = [];
  const parent = { postMessage: (m: unknown) => posted.push(m) };
  new Function("parent", "addEventListener", "document", script)(parent, (_: string, h: (e: unknown) => void) => handlers.push(h), { open() {}, write: (s: string) => written.push(s), close() {} });
  expect(posted).toEqual([{ v: 1, type: "ready" }]);
  const send = (source: unknown, data: unknown) => handlers[0]!({ source, data });
  send({}, { v: 1, type: "render", html: "<p>no</p>" }); // not the parent
  send(parent, { v: 2, type: "render", html: "<p>no</p>" });
  expect(written).toEqual([]);
  send(parent, { v: 1, type: "render", html: "<p>yes</p>", vars: { "--background": "#fff", "--bad": "red;}</style>", "x y": "1" } });
  expect(written).toHaveLength(1);
  expect(written[0]).toContain("--background:#fff;");
  expect(written[0]).not.toContain("--bad");
  expect(written[0]).not.toContain("x y");
  expect(written[0]!.endsWith("<p>yes</p>")).toBe(true);
  send(parent, { v: 1, type: "render", html: "<p>again</p>" }); // once only
  expect(written).toHaveLength(1);
});

it("the written prefix paints the page with the host colours and color-scheme before the fence HTML", () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(VISUALIZE_SHELL)![1]!;
  const written: string[] = [];
  const handlers: ((e: unknown) => void)[] = [];
  const parent = { postMessage() {} };
  new Function("parent", "addEventListener", "document", script)(parent, (_: string, h: (e: unknown) => void) => handlers.push(h), { open() {}, write: (s: string) => written.push(s), close() {} });
  handlers[0]!({ source: parent, data: { v: 1, type: "render", html: "<p>x</p>", vars: { "--background": "#111", "--scheme": "dark" } } });
  const doc = written[0]!;
  expect(doc).toContain(":root{--background:#111;--scheme:dark;}");
  expect(doc).toContain("html{color-scheme:var(--scheme,light)}");
  expect(doc).toContain("html,body{margin:0;background:var(--background);color:var(--foreground);font:13px var(--font-sans,ui-sans-serif,system-ui,sans-serif)}body{padding:12px}");
  expect(doc).not.toContain("background:transparent");
  // Narrow-frame fallbacks at specificity 0, before the fence HTML so its own CSS wins.
  expect(doc).toContain(`${VISUALIZE_FIT}</style>`);
  expect(VISUALIZE_FIT).toContain(":where(*,*::before,*::after){box-sizing:border-box;min-width:0}");
  expect(doc.indexOf("<style>")).toBeLessThan(doc.indexOf("<p>x</p>"));
  // The theme listener of the written document sets the same variables, --scheme included, and refuses unsafe ones.
  const inner = /<script>([\s\S]*)<\/script>/.exec(doc)![1]!;
  const style: Record<string, string> = {};
  const listeners: ((e: unknown) => void)[] = [];
  const p2 = { postMessage() {} };
  const fired: string[] = [];
  new Function("parent", "addEventListener", "document", "ResizeObserver", "dispatchEvent", inner)(p2, (t: string, h: (e: unknown) => void) => t === "message" && listeners.push(h), { documentElement: { scrollHeight: 0, getBoundingClientRect: () => ({ height: 0 }), style: { setProperty: (k: string, v: string) => (style[k] = v) } } }, class { observe() {} }, (e: Event) => fired.push(`${e.type}:${style["--background"]}`));
  listeners[0]!({ source: p2, data: { v: 1, type: "theme", vars: { "--background": "#fff", "--scheme": "light", "--bad": "a;b" } } });
  expect(style).toEqual({ "--background": "#fff", "--scheme": "light" });
  // JS-drawn visuals redraw on `themechange`, fired after the variables are set.
  expect(fired).toEqual(["themechange:#fff"]);
  // Height is the root box: scrollHeight never falls below the frame height, so the frame could not shrink.
  let sent: unknown;
  const content = { height: 50 };
  const shrink = new Function("parent", "addEventListener", "document", "ResizeObserver", inner);
  shrink({ postMessage: (m: unknown) => (sent = m) }, (t: string, h: () => void) => t === "load" && h(), { documentElement: { scrollHeight: 432, getBoundingClientRect: () => content, style: {} } }, class { observe() {} });
  expect(sent).toEqual({ v: 1, type: "height", height: 50 });
});

it("the plugin's SessionStart hook hands the model the same text as OpenCode's system, except on resume and fork", () => {
  const hook = (source: string) => execFileSync(process.execPath, [join(visualizePluginDir()!, "hooks/session-start.mjs")], { input: JSON.stringify({ source }), encoding: "utf8" });
  for (const source of ["startup", "clear", "compact"])
    expect(JSON.parse(hook(source))).toEqual({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: visualizeSystem(visualizePluginDir()) } });
  for (const source of ["resume", "fork"]) expect(hook(source)).toBe("");
});

describe("visualize-write", () => {
describe("isVisualizeWrite", () => {
  let root: string;
  let up: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "vis-write-")));
    up = join(root, "uploads", "s1");
    mkdirSync(up, { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const w = (file_path: unknown, tool = "Write") => isVisualizeWrite(tool, { file_path, content: "<b>x</b>" }, up);

  it("allows a Write of a new .html file directly in <uploads>/visualize, the folder absent or present", () => {
    expect(w(join(up, "visualize", "sales.html"))).toBe(true);
    mkdirSync(join(up, "visualize"));
    expect(w(join(up, "visualize", "sales-chart_2.html"))).toBe(true);
    writeFileSync(join(up, "visualize", "old.html"), "x");
    expect(w(join(up, "visualize", "old.html"))).toBe(true);
  });

  it("refuses another tool, no upload folder, a relative or non-string path, another extension or folder", () => {
    expect(w(join(up, "visualize", "a.html"), "Edit")).toBe(false);
    expect(w(join(up, "visualize", "a.html"), "Bash")).toBe(false);
    expect(isVisualizeWrite("Write", { file_path: join(up, "visualize", "a.html") }, undefined)).toBe(false);
    expect(w("visualize/a.html")).toBe(false);
    expect(w(42)).toBe(false);
    expect(w(join(up, "visualize", "a.js"))).toBe(false);
    expect(w(join(up, "visualize", "a.html.sh"))).toBe(false);
    expect(w(join(up, "visualize", ".html"))).toBe(false);
    expect(w(join(up, "a.html"))).toBe(false);
    expect(w(join(up, "visualize", "sub", "a.html"))).toBe(false);
    expect(w(join(up, "other", "a.html"))).toBe(false);
    expect(w(join(root, "uploads", "s2", "visualize", "a.html"))).toBe(false);
  });

  it("refuses path traversal and a NUL byte", () => {
    expect(w(`${up}/visualize/../../s2/visualize/a.html`)).toBe(false);
    expect(w(`${up}/visualize/../a.html`)).toBe(false);
    expect(w(`${up}/visualize/./a.html`)).toBe(false);
    expect(w(`${up}/x/../visualize/a.html`)).toBe(false);
    expect(w(`${up}/visualize/a.html\0`)).toBe(false);
  });

  it("refuses a hard link to a file elsewhere", () => {
    mkdirSync(join(up, "visualize"));
    writeFileSync(join(root, "secret.html"), "x");
    linkSync(join(root, "secret.html"), join(up, "visualize", "h.html"));
    expect(w(join(up, "visualize", "h.html"))).toBe(false);
  });

  it("refuses an existing target that is a folder", () => {
    mkdirSync(join(up, "visualize", "d.html"), { recursive: true });
    expect(w(join(up, "visualize", "d.html"))).toBe(false);
  });

  it.runIf(canSymlink)("refuses a symlinked visualize folder or target file", () => {
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(up, "visualize"), "dir");
    expect(w(join(up, "visualize", "a.html"))).toBe(false);
    rmSync(join(up, "visualize"));
    mkdirSync(join(up, "visualize"));
    writeFileSync(join(root, "target.html"), "x");
    symlinkSync(join(root, "target.html"), join(up, "visualize", "l.html"));
    expect(w(join(up, "visualize", "l.html"))).toBe(false);
    symlinkSync(join(root, "missing.html"), join(up, "visualize", "dangling.html"));
    expect(w(join(up, "visualize", "dangling.html"))).toBe(false);
  });

  it.runIf(canSymlink)("accepts the path through a symlinked upload folder (e.g. /tmp -> /private/tmp) and its real path", () => {
    const link = join(root, "link");
    symlinkSync(join(root, "uploads"), link, "dir");
    const viaLink = join(link, "s1");
    expect(isVisualizeWrite("Write", { file_path: join(viaLink, "visualize", "a.html") }, viaLink)).toBe(true);
    expect(isVisualizeWrite("Write", { file_path: join(up, "visualize", "a.html") }, viaLink)).toBe(true);
    expect(isVisualizeWrite("Write", { file_path: join(viaLink, "visualize", "a.html") }, up)).toBe(false);
  });
});

describe("visualizeReadable", () => {
  let parent: string;
  beforeEach(() => {
    parent = join(realpathSync(mkdtempSync(join(tmpdir(), "vis-read-"))), "uploads");
    mkdirSync(join(parent, "s1", "visualize"), { recursive: true });
    writeFileSync(join(parent, "s1", "visualize", "a.html"), "<b>a</b>");
    writeFileSync(join(parent, "s1", "b.html"), "x");
  });
  afterEach(() => rmSync(dirname(parent), { recursive: true, force: true }));

  it("reads an existing <parent>/<id>/visualize/<name>.html only", () => {
    expect(visualizeReadable(join(parent, "s1", "visualize", "a.html"), parent)).toBe(join(parent, "s1", "visualize", "a.html"));
    expect(visualizeReadable(join(parent, "s1", "visualize", "missing.html"), parent)).toBeUndefined();
    expect(visualizeReadable(join(parent, "s1", "b.html"), parent)).toBeUndefined();
    expect(visualizeReadable(`${parent}/s1/visualize/../b.html`, parent)).toBeUndefined();
    expect(visualizeReadable(join(dirname(parent), "s1", "visualize", "a.html"), parent)).toBeUndefined();
    expect(visualizeReadable("visualize/a.html", parent)).toBeUndefined();
    expect(visualizeReadable(42, parent)).toBeUndefined();
  });

  it.runIf(canSymlink)("refuses a symlinked file", () => {
    writeFileSync(join(dirname(parent), "secret.html"), "x");
    symlinkSync(join(dirname(parent), "secret.html"), join(parent, "s1", "visualize", "l.html"));
    expect(visualizeReadable(join(parent, "s1", "visualize", "l.html"), parent)).toBeUndefined();
  });

  it.runIf(canSymlink)("refuses a symlinked session folder", () => {
    mkdirSync(join(dirname(parent), "out", "visualize"), { recursive: true });
    writeFileSync(join(dirname(parent), "out", "visualize", "a.html"), "x");
    symlinkSync(join(dirname(parent), "out"), join(parent, "s2"), "dir");
    expect(visualizeReadable(join(parent, "s2", "visualize", "a.html"), parent)).toBeUndefined();
  });
});
});
