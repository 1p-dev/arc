import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import { createSandboxedSearchTool } from "./pi-tools.search.js";

type SearchResult = {
  ok: boolean;
  error?: string;
  hits?: Array<{ path: string; line: number; text: string; match: "name" | "content" }>;
  filesScanned?: number;
  truncated?: boolean;
};

function parseResult(result: AgentToolResult<unknown>): SearchResult {
  const block = result.content[0] as { text?: string } | undefined;
  return JSON.parse(block?.text ?? "{}") as SearchResult;
}

describe("sandbox_search", () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-search-root-"));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "sbx-search-outside-"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const makeTool = () => createSandboxedSearchTool({ root, bridge: createHostSandboxFsBridge(root) });

  it("finds content matches with line numbers and name matches", async () => {
    fs.writeFileSync(path.join(root, "notes.txt"), "first line\nthe SECRET is here\nthird line\n");
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs", "secret-plan.md"), "nothing relevant\n");

    const result = parseResult(await makeTool().execute("t", { query: "secret" }));
    expect(result.ok).toBe(true);
    const byPath = (p: string) => result.hits!.filter((h) => h.path === p);

    // content hit (case-insensitive) with the right line number
    const contentHit = byPath("notes.txt").find((h) => h.match === "content");
    expect(contentHit).toBeTruthy();
    expect(contentHit!.line).toBe(2);
    expect(contentHit!.text).toContain("SECRET");

    // recursive filename hit
    const nameHit = byPath("docs/secret-plan.md").find((h) => h.match === "name");
    expect(nameHit).toBeTruthy();
  });

  it("skips binary files for content matching", async () => {
    fs.writeFileSync(path.join(root, "blob.bin"), Buffer.from([0x68, 0x69, 0x00, 0x68, 0x69])); // "hi\0hi"
    const result = parseResult(await makeTool().execute("t", { query: "hi" }));
    expect(result.ok).toBe(true);
    // no content hit from the binary file (NUL-sniffed out); a name hit is fine but there is none here
    expect(result.hits!.some((h) => h.path === "blob.bin" && h.match === "content")).toBe(false);
  });

  it("does not enumerate files via a symlink that escapes the workspace", async () => {
    fs.writeFileSync(path.join(outside, "leak.txt"), "TOPSECRET host data\n");
    // a symlink inside the workspace pointing at the outside dir
    fs.symlinkSync(outside, path.join(root, "escape"), "dir");
    fs.writeFileSync(path.join(root, "inside.txt"), "TOPSECRET workspace copy\n");

    const result = parseResult(await makeTool().execute("t", { query: "TOPSECRET" }));
    expect(result.ok).toBe(true);
    // the in-workspace file is found; nothing under the escaping symlink is
    expect(result.hits!.some((h) => h.path === "inside.txt")).toBe(true);
    expect(result.hits!.every((h) => !h.path.startsWith("escape"))).toBe(true);
  });

  it("rejects a sub-path that escapes the workspace", async () => {
    const result = parseResult(await makeTool().execute("t", { query: "x", path: "../.." }));
    expect(result.ok).toBe(false);
    expect(result.error).toBe("path_escapes_workspace");
  });

  it("respects the hit limit and reports truncation", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `match ${i}`).join("\n");
    fs.writeFileSync(path.join(root, "many.txt"), `${lines}\n`);
    const result = parseResult(await makeTool().execute("t", { query: "match", limit: 5 }));
    expect(result.ok).toBe(true);
    expect(result.hits!.length).toBe(5);
    expect(result.truncated).toBe(true);
  });

  it("supports case-insensitive regex when regex:true", async () => {
    fs.writeFileSync(path.join(root, "log.txt"), "error code 4041\nok\nERROR code 5002\n");
    const result = parseResult(
      await makeTool().execute("t", { query: "error code \\d+", regex: true }),
    );
    expect(result.ok).toBe(true);
    const contentHits = result.hits!.filter((h) => h.match === "content" && h.path === "log.txt");
    expect(contentHits.length).toBe(2);
  });

  it("returns an error for an invalid regex", async () => {
    const result = parseResult(await makeTool().execute("t", { query: "(unclosed", regex: true }));
    expect(result.ok).toBe(false);
    expect(result.error).toBe("invalid_regex");
  });
});
