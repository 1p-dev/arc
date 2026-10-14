import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { workspaceHandlers } from "./workspace.js";

/**
 * The agent page saves an agent's AGENTS.md and ROLE.md through
 * workspace.files.upload. A save over the always-on limit is refused with what
 * to cut (operator decision of 2026-09-25); a file already over it on disk
 * keeps working, cut visibly and warned on read, until its next save (#859).
 */

type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
let previousBase: string | undefined;

async function call(method: keyof typeof workspaceHandlers, params: Record<string, unknown>): Promise<Responded> {
  const seen: Responded[] = [];
  const handler = workspaceHandlers[method] as (opts: {
    params: Record<string, unknown>;
    respond: (...args: Responded) => void;
  }) => Promise<void> | void;
  await handler({ params, respond: (...args: Responded) => seen.push(args) });
  return seen[0] ?? [false];
}

async function ok<T>(method: keyof typeof workspaceHandlers, params: Record<string, unknown>): Promise<T> {
  const [success, payload] = await call(method, params);
  if (!success) {
    throw new Error(`${method} failed: ${JSON.stringify(payload)}`);
  }
  return payload as T;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-upload-instructions-"));
  setPlayerOneDbPathForTests(":memory:");
  setOrchestrationDbPathForTests(":memory:");
  previousBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  if (previousBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("saving an agent's always-on files through the workspace", () => {
  it("refuses AGENTS.md and ROLE.md over the limit with what to cut, and writes nothing", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Agent home" });
    const long = Buffer.from("r".repeat(27_310)).toString("base64");

    const agents = await call("workspace.files.upload", { workspaceId: ws.id, path: "AGENTS.md", contentBase64: long });
    const role = await call("workspace.files.upload", { workspaceId: ws.id, path: "ROLE.md", contentBase64: long });

    expect(agents).toEqual([
      false,
      {
        error: "instruction_file_too_large",
        message:
          "AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
          "(move detail into a skill or a referenced file) and save again.",
      },
    ]);
    expect(role[0]).toBe(false);
    expect((role[1] as { message: string }).message).toContain("ROLE.md is 27,310 characters");
    expect(existsSync(join(ws.localPath, "AGENTS.md"))).toBe(false);
    expect(existsSync(join(ws.localPath, "ROLE.md"))).toBe(false);
  });

  it("saves any other file, a nested AGENTS.md, and an always-on file within the limit", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Agent home" });
    const long = Buffer.from("r".repeat(27_310)).toString("base64");

    await ok("workspace.files.upload", { workspaceId: ws.id, path: "notes/AGENTS.md", contentBase64: long });
    await ok("workspace.files.upload", { workspaceId: ws.id, path: "report.md", contentBase64: long });
    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "./AGENTS.md",
      contentBase64: Buffer.from("Be brief.").toString("base64"),
    });

    expect(readFileSync(join(ws.localPath, "AGENTS.md"), "utf8")).toBe("Be brief.");
    expect(readFileSync(join(ws.localPath, "report.md"), "utf8")).toHaveLength(27_310);
  });

  it("still reads a file already over the limit on disk, with the warning, until its next save", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Agent home" });
    // Written around every save path, as an older file or a shell would.
    writeFileSync(join(ws.localPath, "AGENTS.md"), "r".repeat(25_088));

    const downloaded = await ok<{ warning?: string; contentBase64: string }>("workspace.files.download", {
      workspaceId: ws.id,
      path: "AGENTS.md",
    });

    expect(downloaded.warning).toContain("AGENTS.md is 25,088 characters");
    expect(Buffer.from(downloaded.contentBase64, "base64").toString("utf8")).toHaveLength(25_088);
  });
});
