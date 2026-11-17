import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { DEFAULT_MAX_OUTPUT } from "./bash-tools.exec-runtime.js";
import { createExecTool } from "./bash-tools.exec.js";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

type ExecResult = {
  content: { text?: string }[];
  details?: { status?: string; exitCode?: number | null; outputFile?: { path: string; bytes: number } };
};

/**
 * #883: exec's `outputFile`. A Gmail attachment arrives as JSON carrying the
 * file as base64url, far past the 200,000 characters a tool result keeps, and
 * a connected command can be neither piped nor redirected, so it had no way to
 * reach a file. With `outputFile` the whole stdout goes to a file in the
 * workspace, and the result names the file instead of holding it.
 */
describe.skipIf(process.platform === "win32")("exec outputFile", () => {
  let root: string;
  let workspace: string;
  let outside: string;

  const makeTool = () =>
    createExecTool({
      security: "full",
      ask: "off",
      allowBackground: false,
      timeoutSec: 30,
      cwd: workspace,
    });

  const run = async (params: Record<string, unknown>) =>
    (await makeTool().execute("call-output-file", params)) as ExecResult;

  const text = (result: ExecResult) => result.content.map((block) => block.text ?? "").join("\n");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-output-file-")));
    workspace = path.join(root, "workspace");
    outside = path.join(root, "outside");
    fs.mkdirSync(workspace);
    fs.mkdirSync(outside);
    resetProcessRegistryForTests();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("saves a stdout far past the result cap byte for byte, and shows its path and size, not its content", async () => {
    // Every byte value, so a decode or a sanitiser anywhere on the way breaks it.
    const source = randomBytes(3 * 1024 * 1024);
    fs.writeFileSync(path.join(root, "source.bin"), source);

    const result = await run({
      command: `cat ${JSON.stringify(path.join(root, "source.bin"))}; echo kept-on-stderr >&2`,
      outputFile: "saved/copy.bin",
    });

    const saved = path.join(workspace, "saved", "copy.bin");
    expect(fs.readFileSync(saved).equals(source)).toBe(true);
    expect(result.details?.status).toBe("completed");
    expect(result.details?.outputFile).toEqual({ path: saved, bytes: source.length });
    const shown = text(result);
    expect(shown).toContain(`[stdout saved to ${saved}: 3,145,728 bytes, not shown here. It is binary data.]`);
    // stderr is still the result's to show.
    expect(shown).toContain("kept-on-stderr");
    expect(shown.length).toBeLessThan(2_000);
  });

  it("keeps a large text answer whole where the result would keep only its tail, and shows how it begins", async () => {
    // The shape of a Gmail attachment: base64url data in a JSON body.
    const data = randomBytes(400_000).toString("base64url");
    const body = `{\n  "data": "${data}",\n  "size": 400000\n}\n`;
    expect(body.length).toBeGreaterThan(DEFAULT_MAX_OUTPUT);
    fs.writeFileSync(path.join(root, "answer.json"), body);

    const result = await run({
      command: `cat ${JSON.stringify(path.join(root, "answer.json"))}`,
      outputFile: "answer.json",
    });

    const saved = path.join(workspace, "answer.json");
    expect(fs.readFileSync(saved, "utf8")).toBe(body);
    const shown = text(result);
    expect(shown).toContain(`[stdout saved to ${saved}: ${Buffer.byteLength(body).toLocaleString("en-GB")} bytes`);
    expect(shown).toContain(`It begins: {\n  "data": "${data.slice(0, 20)}`);
    expect(shown).not.toContain(data.slice(-200));
    expect(shown.length).toBeLessThan(2_000);
  });

  it("says so when the command printed nothing, and still reports its exit code", async () => {
    const result = await run({ command: "exit 3", outputFile: "empty.txt" });
    expect(fs.readFileSync(path.join(workspace, "empty.txt"), "utf8")).toBe("");
    expect(result.details?.exitCode).toBe(3);
    expect(text(result)).toContain("0 bytes, the command printed nothing to stdout.");
    expect(text(result)).toContain("(Command exited with code 3)");
  });

  describe("refuses a file outside the workspace before anything runs", () => {
    const refused = async (params: Record<string, unknown>) => {
      const marker = path.join(root, "ran");
      await expect(run({ command: `touch ${JSON.stringify(marker)}`, ...params })).rejects.toThrow(
        /outputFile must be inside the workspace/u,
      );
      expect(fs.existsSync(marker)).toBe(false);
    };

    it("an absolute path elsewhere", async () => {
      await refused({ outputFile: path.join(outside, "copy.json") });
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("a relative path that climbs out", async () => {
      await refused({ outputFile: "../outside/copy.json" });
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("a relative path from a workdir outside the workspace (the /tmp case)", async () => {
      await refused({ workdir: outside, outputFile: "copy.json" });
      expect(fs.readdirSync(outside)).toEqual([]);
    });

    it("a directory link that points out of it", async () => {
      fs.symlinkSync(outside, path.join(workspace, "escape"));
      await refused({ outputFile: "escape/copy.json" });
      expect(fs.readdirSync(outside)).toEqual([]);
    });
  });

  // INVERSION: a workdir inside the workspace is fine, and a relative path
  // lands beside it, as a shell redirect would.
  it("takes a relative path from a workdir inside the workspace", async () => {
    fs.mkdirSync(path.join(workspace, "sub"));
    await run({ workdir: path.join(workspace, "sub"), command: "printf ok", outputFile: "here.txt" });
    expect(fs.readFileSync(path.join(workspace, "sub", "here.txt"), "utf8")).toBe("ok");
  });

  it("refuses an existing link at the path itself", async () => {
    fs.writeFileSync(path.join(outside, "target.txt"), "untouched");
    fs.symlinkSync(path.join(outside, "target.txt"), path.join(workspace, "link.txt"));
    await expect(run({ command: "printf overwritten", outputFile: "link.txt" })).rejects.toThrow(
      /must not be a symbolic link/u,
    );
    expect(fs.readFileSync(path.join(outside, "target.txt"), "utf8")).toBe("untouched");
  });

  it("refuses pty, where stderr and stdout are one stream", async () => {
    await expect(run({ command: "printf x", pty: true, outputFile: "x.txt" })).rejects.toThrow(
      /outputFile cannot be used with pty/u,
    );
    expect(fs.existsSync(path.join(workspace, "x.txt"))).toBe(false);
  });
});
