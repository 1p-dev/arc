import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHostWorkspaceEditTool, createHostWorkspaceWriteTool } from "./pi-tools.read.js";
import { addedRedactionMarkers } from "./redaction-marker-notice.js";

const MARKER = "[REDACTED:key]";
const WARNING = `brings in ${MARKER}, which wasn't there before`;

let workspace: string;
let target: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "redaction-marker-"));
  target = path.join(workspace, "List.tsx");
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text ?? "").join("\n");

const write = async (content: string, options?: { workspaceOnly?: boolean }) =>
  textOf(await createHostWorkspaceWriteTool(workspace, options).execute("w", { path: target, content }));

const edit = async (oldText: string, newText: string) =>
  textOf(await createHostWorkspaceEditTool(workspace).execute("e", { path: target, oldText, newText }));

describe("a mask copied into a file", () => {
  it("is saved by write, with a warning that names it", async () => {
    const masked = `<li key=${MARKER} className="row">\n`;

    expect(await write(masked)).toContain(WARNING);
    await expect(fs.readFile(target, "utf8")).resolves.toBe(masked);
  });

  it("is saved by edit, with a warning that names it", async () => {
    await fs.writeFile(target, "<li>\n");

    expect(await edit("<li>", `<li key=${MARKER}>`)).toContain(WARNING);
    await expect(fs.readFile(target, "utf8")).resolves.toBe(`<li key=${MARKER}>\n`);
  });

  it("gives no warning when the file or the replaced text already had it", async () => {
    await fs.writeFile(target, `The mask reads ${MARKER}.\n`);

    expect(await write(`The mask is ${MARKER}.\n`)).not.toContain("Warning:");
    expect(await write(`The mask is still ${MARKER}.\n`, { workspaceOnly: true })).not.toContain("Warning:");
    expect(await edit(`still ${MARKER}`, `now ${MARKER}`)).not.toContain("Warning:");
  });

  it("warns when one more of a marker comes in", async () => {
    await fs.writeFile(target, `The mask reads ${MARKER}.\n`);

    expect(await write(`The mask reads ${MARKER}.\n<li key=${MARKER}>\n`)).toContain(WARNING);
  });

  it("gives no warning for ordinary text, a pattern in code or the marker's name in prose", async () => {
    expect(await write("const marker = `[REDACTED:${name}]`; // [REDACTED:...] or [REDACTED]\n")).not.toContain(
      "Warning:",
    );
  });

  it("counts a marker moved between two edits as the same one", () => {
    expect(addedRedactionMarkers([MARKER, "a"], ["b", MARKER])).toEqual([]);
    expect(addedRedactionMarkers([MARKER], ["[REDACTED:token]"])).toEqual(["[REDACTED:token]"]);
  });
});
