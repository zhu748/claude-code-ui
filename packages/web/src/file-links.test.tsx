// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeAll, expect, it, vi, describe } from "vitest";
import { loadMessageResponse, MessageResponse } from "@/components/ai-elements/message";
import { FileBaseContext, FileLinkContext, fileRef, linkRef, resolveIn } from "./file-links.tsx";
import { CwdContext } from "./tool-card.tsx";

const MD = "Edit `src/a.ts:12` and `process.env`, see [the doc](docs/x.md#L3), [up](./y.md), [web](https://example.com/a) and [none](README).";

beforeAll(loadMessageResponse);

async function render(open: ((p: string, l?: number) => void) | undefined, base?: { base: string; root: string }) {
  const el = document.createElement("div");
  const root = createRoot(el);
  await act(async () =>
    root.render(
      <CwdContext value="/w">
        <FileLinkContext value={open}>
          <FileBaseContext value={base}>
            <MessageResponse mode="static" linkFiles>
              {MD}
            </MessageResponse>
          </FileBaseContext>
        </FileLinkContext>
      </CwdContext>,
    ),
  );
  await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
  return { el, done: () => act(() => root.render(null)) };
}

it("inline code and relative links that are file references become buttons that call the handler with path and line; other code and links stay as they are", async () => {
  const open = vi.fn();
  const { el, done } = await render(open);
  const buttons = [...el.querySelectorAll<HTMLButtonElement>("button[title='Open in file dialog']")];
  expect(buttons.map((b) => b.textContent)).toEqual(["src/a.ts:12", "the doc", "up", "none"]);
  buttons[0]!.click();
  expect(open).toHaveBeenLastCalledWith("/w/src/a.ts", 12);
  buttons[1]!.click();
  expect(open).toHaveBeenLastCalledWith("/w/docs/x.md", 3);
  buttons[2]!.click();
  expect(open).toHaveBeenLastCalledWith("/w/y.md", undefined);
  expect([...el.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["process.env"]);
  // An external link keeps Streamdown's own link (with its safety prompt).
  expect([...el.querySelectorAll("[data-streamdown=link]")].map((l) => l.textContent)).toEqual(["web"]);
  expect(el.textContent).toContain("none");
  expect(el.querySelector("[title^='Blocked']")).toBeNull();
  await done();
});

it("without a provider the same markdown is plain code and no file buttons", async () => {
  const { el, done } = await render(undefined);
  expect(el.querySelector("button[title='Open in file dialog']")).toBeNull();
  expect([...el.querySelectorAll("code")].map((c) => c.textContent)).toContain("src/a.ts:12");
  await done();
});

it("a FileBaseContext resolves relative references from the markdown file's folder", async () => {
  const open = vi.fn();
  const { el, done } = await render(open, { base: "/w/docs", root: "/w" });
  [...el.querySelectorAll<HTMLButtonElement>("button[title='Open in file dialog']")].at(-2)!.click();
  expect(open).toHaveBeenLastCalledWith("/w/docs/y.md", undefined);
  await done();
});

it("resolveBareName: one match opens it, several pick, none is missing, a path with a folder is not looked up", async () => {
  const { resolveBareName } = await import("./file-links.tsx");
  const find = (paths: string[]) => vi.fn(async () => paths);
  expect(await resolveBareName("/w/A.java", "/w", find(["src/main/A.java", "src/main/A.javaX", "src/"]))).toEqual({ open: "/w/src/main/A.java" });
  expect(await resolveBareName("/w/A.java", "/w", find(["x/A.java", "y/A.java"]))).toEqual({ pick: "A.java" });
  expect(await resolveBareName("/w/A.java", "/w", find(["x/B.java"]))).toEqual({ missing: "A.java" });
  expect(await resolveBareName("/w/package.json", "/w", find(["package.json", "web/package.json"]))).toEqual({ open: "/w/package.json" });
  expect(await resolveBareName("/w/readme.md", "/w", find(["docs/README.md"]))).toEqual({ open: "/w/docs/README.md" });
  const never = find([]);
  expect(await resolveBareName("/w/src/A.java", "/w", never)).toBeUndefined();
  expect(never).not.toHaveBeenCalled();
});

describe("file-links", () => {
  it("fileRef accepts relative and absolute paths inside the base, with a line from :N, :N:M, :N-M, #LN and #LN-M", () => {
    expect(fileRef("src/a.ts", "/w")).toEqual({ path: "/w/src/a.ts" });
    expect(fileRef("./src/a.ts:12", "/w")).toEqual({ path: "/w/src/a.ts", line: 12 });
    expect(fileRef("src/a.ts#L5-9", "/w")).toEqual({ path: "/w/src/a.ts", line: 5 });
    expect(fileRef("src/a.ts#L5-L9", "/w")).toEqual({ path: "/w/src/a.ts", line: 5 });
    expect(fileRef("/w/in/cwd.ts:3:1", "/w")).toEqual({ path: "/w/in/cwd.ts", line: 3 });
    expect(fileRef("a.ts:7-9", "/w")).toEqual({ path: "/w/a.ts", line: 7 });
    expect(fileRef("app.tsx", "/w")).toEqual({ path: "/w/app.tsx" });
    expect(fileRef("README.md", "/w/")).toEqual({ path: "/w/README.md" });
    expect(fileRef("docs/Dockerfile.dev", "/w")).toEqual({ path: "/w/docs/Dockerfile.dev" });
    expect(fileRef("src\\a.ts:2", "C:\\w")).toEqual({ path: "C:\\w\\src\\a.ts", line: 2 });
    expect(fileRef("c:\\W\\x\\a.ts", "C:\\w")).toEqual({ path: "c:\\W\\x\\a.ts" });
  });

  it("fileRef rejects code and prose: process.env, JSON.parse, e.g, URLs, .. paths, paths outside the root, spaces, no extension", () => {
    for (const t of ["process.env", "JSON.parse", "e.g", "https://x/y.ts", "../out.ts", "a/../b.ts", "/other/x.ts", "a b.ts", "Makefile", "src/Makefile", "-rf.ts", "@scope/pkg.ts", "~/a.ts", "v1.2", "src/1.2", "*.ts", "", "/w", "src/a.ts:0x"])
      expect(fileRef(t, "/w"), t).toBeUndefined();
    expect(fileRef("/w/../x.ts", "/w")).toBeUndefined();
    expect(fileRef("/ww/x.ts", "/w")).toBeUndefined();
  });

  it("fileRef resolves against a base but stays inside the root (markdown preview)", () => {
    expect(fileRef("./b.md", "/w/docs", "/w")).toEqual({ path: "/w/docs/b.md" });
    expect(fileRef("/w/src/a.ts", "/w/docs", "/w")).toEqual({ path: "/w/src/a.ts" });
    expect(fileRef("/x/a.ts", "/w/docs", "/w")).toBeUndefined();
  });

  it("resolveIn resolves ./ and .. against the base and refuses what leaves the root", () => {
    expect(resolveIn("img/a.png", "/w/docs", "/w")).toBe("/w/docs/img/a.png");
    expect(resolveIn("./a%20b.png?x=1", "/w/docs", "/w")).toBe("/w/docs/a b.png");
    expect(resolveIn("../a.png", "/w/docs", "/w")).toBe("/w/a.png");
    expect(resolveIn("../../a.png", "/w/docs", "/w")).toBeUndefined();
    expect(resolveIn("/w/x/a.png", "/w/docs", "/w")).toBe("/w/x/a.png");
    expect(resolveIn("/docs/a.png", "/w/sub", "/w")).toBe("/w/docs/a.png");
    expect(resolveIn("/etc/../../a.png", "/w/docs", "/w")).toBeUndefined();
    expect(resolveIn("..\\a.png", "C:\\w\\docs", "C:\\w")).toBe("C:\\w\\a.png");
  });

  it("linkRef takes an explicit target as it is: .., a bare name, any extension, #heading, %20, a #LN line", () => {
    expect(linkRef("../README.md", "/w/docs", "/w")).toEqual({ path: "/w/README.md" });
    expect(linkRef("LICENSE", "/w/docs", "/w")).toEqual({ path: "/w/docs/LICENSE" });
    expect(linkRef("logo.png", "/w/docs", "/w")).toEqual({ path: "/w/docs/logo.png" });
    expect(linkRef("setup.md#install", "/w/docs", "/w")).toEqual({ path: "/w/docs/setup.md" });
    expect(linkRef("my%20notes.md", "/w/docs", "/w")).toEqual({ path: "/w/docs/my notes.md" });
    expect(linkRef("a.ts#L7-L9", "/w/docs", "/w")).toEqual({ path: "/w/docs/a.ts", line: 7 });
    expect(linkRef("../../x.md", "/w/docs", "/w")).toBeUndefined();
  });
});
