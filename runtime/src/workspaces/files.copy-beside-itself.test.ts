import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { duplicateNames } from "./duplicate-name.js";
import { copyWorkspacePath } from "./files.js";

/**
 * A copy pasted into the folder it came from is a duplicate named as a file manager names one, `report (copy).pdf`, then
 * `report (copy 2).pdf`; it used to refuse with "That name is already taken.". Anywhere else a taken name still refuses.
 */
describe("a copy pasted into its own folder", () => {
  let root: string;
  const ref = () => ({ provider: "local" as const, uri: root });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-copy-beside-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("takes the next free (copy) name, the extension last", async () => {
    fs.writeFileSync(path.join(root, "report.pdf"), "pdf");
    expect(await copyWorkspacePath(ref(), "report.pdf", ref(), "")).toEqual({ path: "report (copy).pdf" });
    expect(await copyWorkspacePath(ref(), "report.pdf", ref(), "")).toEqual({ path: "report (copy 2).pdf" });
    expect(fs.readFileSync(path.join(root, "report (copy 2).pdf"), "utf8")).toBe("pdf");
  });

  it("names a folder in a subfolder whole, with what it holds", async () => {
    fs.mkdirSync(path.join(root, "docs", "v1.2"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "v1.2", "notes.md"), "notes");
    expect(await copyWorkspacePath(ref(), "docs/v1.2", ref(), "docs")).toEqual({ path: "docs/v1.2 (copy)" });
    expect(fs.readFileSync(path.join(root, "docs", "v1.2 (copy)", "notes.md"), "utf8")).toBe("notes");
  });

  it("still refuses a taken name in another folder", async () => {
    fs.writeFileSync(path.join(root, "report.pdf"), "pdf");
    fs.mkdirSync(path.join(root, "out"));
    fs.writeFileSync(path.join(root, "out", "report.pdf"), "other");
    await expect(copyWorkspacePath(ref(), "report.pdf", ref(), "out")).rejects.toThrow("name_exists");
    expect(fs.readdirSync(path.join(root, "out"))).toEqual(["report.pdf"]);
  });

  it("keeps a leading-dot name whole", () => {
    expect(duplicateNames(".env", false).slice(0, 2)).toEqual([".env (copy)", ".env (copy 2)"]);
  });
});
