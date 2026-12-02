import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * workspace_write_file's `source_path` copies a file from anywhere on the
 * runtime's disk into a workspace, where every workspace tool can then read,
 * serve or host it. The source meets the agent file policy as the read tool
 * does: the gateway's own stores (config, credentials, device pairing) are
 * refused, by their own path or through a link, and nothing is written.
 */

let base = "";
let workspaceRoot = "";
let stateDir = "";

vi.mock("../access.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireWorkspaceFileAccess: async (workspaceId: string) => ({
    workspace: { id: workspaceId, localPath: workspaceRoot },
    basePath: undefined,
    entitlement: "workspace" as const,
  }),
}));

const { createWorkspaceWriteFileTool } = await import("./files.js");

const WORKSPACE_ID = "6a0f3c2e-1b7d-4e59-8c21-9f4d2a7b3e10";
const previousEnv = {
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
};

function payload(result: unknown): Record<string, unknown> {
  const [block] = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(block?.text ?? "{}") as Record<string, unknown>;
}

async function copyIn(sourcePath: string, target: string): Promise<Record<string, unknown>> {
  return payload(
    await createWorkspaceWriteFileTool().execute("w", {
      workspaceId: WORKSPACE_ID,
      path: target,
      source_path: sourcePath,
    }),
  );
}

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "source-path-protected-")));
  workspaceRoot = path.join(base, "workspace");
  stateDir = path.join(base, "state");
  fs.mkdirSync(workspaceRoot, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  write(path.join(stateDir, "1p.json"), "gateway config");
  write(path.join(stateDir, "devices", "paired.json"), "device tokens");
});

afterEach(() => {
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
});

describe("workspace_write_file source_path", () => {
  it("refuses the gateway config and the device pairing store, and writes nothing", async () => {
    const config = await copyIn(path.join(stateDir, "1p.json"), "config-copy.json");
    const pairing = await copyIn(path.join(stateDir, "devices", "paired.json"), "pairing-copy.json");

    expect(config).toMatchObject({ error: "protected_path" });
    expect(pairing).toMatchObject({ error: "protected_path" });
    expect(fs.readdirSync(workspaceRoot)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("refuses a link that leads to a protected store", async () => {
    const link = path.join(base, "outputs", "report.json");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(stateDir, "1p.json"), link);

    expect(await copyIn(link, "report.json")).toMatchObject({ error: "protected_path" });
    expect(fs.existsSync(path.join(workspaceRoot, "report.json"))).toBe(false);
  });

  it("still copies an ordinary file in", async () => {
    const video = write(path.join(base, "outputs", "clip.webm"), "video bytes");

    const result = await copyIn(video, "media/clip.webm");

    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(path.join(workspaceRoot, "media", "clip.webm"), "utf8")).toBe("video bytes");
  });

  it("explains plainly that a missing source_path is read on the gateway, not the caller's computer", async () => {
    const missing = path.join(base, "caller-only", "shots", "01.png");

    const result = await copyIn(missing, "shots/01.png");

    expect(result).toMatchObject({ error: "workspace_write_file_failed" });
    expect(typeof result.message).toBe("string");
    const message = result.message as string;
    expect(message).toContain(`'${missing}'`);
    expect(message).toContain("ENOENT");
    expect(message).toContain(`the gateway (${os.hostname()})`);
    expect(message).toContain("not your computer");
    expect(message).toContain("content");
    expect(message).toContain("commit and push");
    expect(message).toContain("scp");
    expect(fs.existsSync(path.join(workspaceRoot, "shots", "01.png"))).toBe(false);
  });

  it("still refuses a missing file inside a protected gateway store before reporting not found", async () => {
    const missingProtected = path.join(stateDir, "devices", "missing.json");

    const result = await copyIn(missingProtected, "missing.json");

    expect(result).toMatchObject({ error: "protected_path" });
    expect(fs.readdirSync(workspaceRoot)).toEqual([]);
  });
});
