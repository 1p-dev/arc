import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPatch } from "./apply-patch.js";
import { createHostWorkspaceEditTool, createSandboxedEditTool } from "./pi-tools.read.js";

/** The coding `edit` tool and `apply_patch` refuse a file that is not UTF-8, on every way they reach one. */

const LATIN1 = Buffer.from("caf\u00e9\nbeacon\nna\u00efve\n", "latin1");
const REFUSAL = /'notes\.txt' was not edited and is unchanged: it is not valid UTF-8.*convert it to UTF-8 first/s;

let root: string;
let file: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "edit-not-utf8-")));
  file = path.join(root, "notes.txt");
  await fs.writeFile(file, LATIN1);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** A sandbox bridge over the real folder that records what is written through it. */
function bridgeOver() {
  const writeFile = vi.fn(async ({ filePath, data }: { filePath: string; data: Buffer | string }) => {
    await fs.writeFile(path.resolve(root, filePath), data);
  });
  const bridge = {
    resolvePath: ({ filePath }: { filePath: string }) => {
      const hostPath = path.resolve(root, filePath);
      return { hostPath, relativePath: path.relative(root, hostPath), containerPath: hostPath };
    },
    readFile: async ({ filePath }: { filePath: string }) => await fs.readFile(path.resolve(root, filePath)),
    stat: async () => ({ type: "file", size: LATIN1.length, mtimeMs: 0 }),
    remove: vi.fn(async ({ filePath }: { filePath: string }) => await fs.rm(path.resolve(root, filePath))),
    mkdirp: async () => {},
    writeFile,
  };
  return { bridge: bridge as never, writeFile };
}

const change = { path: "notes.txt", edits: [{ oldText: "beacon", newText: "light" }] };

describe("the edit tool on a file that is not UTF-8", () => {
  it.each([false, true])("refuses on the host (workspaceOnly: %s) and leaves the file as it was", async (only) => {
    const tool = createHostWorkspaceEditTool(root, { workspaceOnly: only });

    await expect(tool.execute("e", change)).rejects.toMatchObject({
      message: expect.stringMatching(REFUSAL),
      code: "file_not_utf8",
      platformRefusal: true,
    });
    expect((await fs.readFile(file)).equals(LATIN1)).toBe(true);
  });

  it("refuses in a sandbox and writes nothing through its bridge", async () => {
    const { bridge, writeFile } = bridgeOver();

    await expect(createSandboxedEditTool({ root, bridge }).execute("e", change)).rejects.toThrow(REFUSAL);
    expect(writeFile).not.toHaveBeenCalled();
    expect((await fs.readFile(file)).equals(LATIN1)).toBe(true);
  });

  it("still edits UTF-8 text, keeping its byte-order mark and accents", async () => {
    await fs.writeFile(file, "\uFEFFcaf\u00e9\nbeacon\n");
    await createHostWorkspaceEditTool(root).execute("e", change);
    expect((await fs.readFile(file)).equals(Buffer.from("\uFEFFcaf\u00e9\nlight\n"))).toBe(true);
  });
});

describe("apply_patch on a file that is not UTF-8", () => {
  const patch = (move = "") => `*** Begin Patch
*** Update File: notes.txt
${move}@@
-beacon
+light
*** End Patch`;

  it.each([true, false])("refuses an update (workspaceOnly: %s) and leaves the file as it was", async (only) => {
    await expect(applyPatch(patch(), { cwd: root, workspaceOnly: only })).rejects.toMatchObject({
      message: expect.stringMatching(REFUSAL),
      code: "file_not_utf8",
    });
    expect((await fs.readFile(file)).equals(LATIN1)).toBe(true);
  });

  it("refuses an update that moves the file, making no destination and keeping the source", async () => {
    await expect(applyPatch(patch("*** Move to: moved.txt\n"), { cwd: root })).rejects.toThrow(REFUSAL);
    expect(await fs.readdir(root)).toEqual(["notes.txt"]);
    expect((await fs.readFile(file)).equals(LATIN1)).toBe(true);
  });

  it("refuses in a sandbox and writes nothing through its bridge", async () => {
    const { bridge, writeFile } = bridgeOver();
    await expect(applyPatch(patch(), { cwd: root, sandbox: { root, bridge } })).rejects.toThrow(REFUSAL);
    expect(writeFile).not.toHaveBeenCalled();
  });
});
