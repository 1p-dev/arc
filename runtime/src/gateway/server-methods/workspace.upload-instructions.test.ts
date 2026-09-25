import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easy-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../easy-db/orchestration-store.js";
import { workspaceHandlers } from "./workspace.js";

/**
 * agency-agent#859: the agent page saves an agent's AGENTS.md through
 * workspace.files.upload, which took any length without a word, and the prompt
 * then cut the file silently. The save still happens; its answer now says what
 * every prompt will leave out.
 */

type Responded = [ok: boolean, payload?: unknown, error?: unknown];

let directory: string;
let previousBase: string | undefined;

async function ok<T>(method: keyof typeof workspaceHandlers, params: Record<string, unknown>): Promise<T> {
  const seen: Responded[] = [];
  const handler = workspaceHandlers[method] as (opts: {
    params: Record<string, unknown>;
    respond: (...args: Responded) => void;
  }) => Promise<void> | void;
  await handler({ params, respond: (...args: Responded) => seen.push(args) });
  const [success, payload] = seen[0] ?? [false];
  if (!success) {
    throw new Error(`${method} failed: ${JSON.stringify(payload)}`);
  }
  return payload as T;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "workspace-upload-instructions-"));
  setEasyDbPathForTests(":memory:");
  setOrchestrationDbPathForTests(":memory:");
  previousBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspaces");
});

afterEach(() => {
  closeOrchestrationDb();
  closeEasyDb();
  setOrchestrationDbPathForTests(null);
  setEasyDbPathForTests(null);
  if (previousBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

describe("saving an agent's AGENTS.md through the workspace (#859)", () => {
  it("saves a file longer than a prompt carries, and warns what every prompt leaves out", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Agent home" });
    const long = Buffer.from("r".repeat(20_088)).toString("base64");

    const uploaded = await ok<{ warning?: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "AGENTS.md",
      contentBase64: long,
    });
    const nested = await ok<{ warning?: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "notes/AGENTS.md",
      contentBase64: long,
    });
    const short = await ok<{ warning?: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "./AGENTS.md",
      contentBase64: Buffer.from("Be brief.").toString("base64"),
    });

    expect(uploaded.warning).toBe(
      "AGENTS.md is 20,088 characters, over the 20,000-character limit for always-on instructions, so characters " +
        "16,001 to 16,088 (88 characters) are left out of every prompt until it is shortened.",
    );
    // Only the workspace's own AGENTS.md is loaded on every turn.
    expect(nested).not.toHaveProperty("warning");
    expect(short).not.toHaveProperty("warning");
    expect(readFileSync(join(ws.localPath, "AGENTS.md"), "utf8")).toBe("Be brief.");
  });

  it("warns the same way for ROLE.md, which every prompt carries as a startup file (#865)", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Agent home" });

    const role = await ok<{ warning?: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "ROLE.md",
      contentBase64: Buffer.from("r".repeat(20_088)).toString("base64"),
    });
    const other = await ok<{ warning?: string }>("workspace.files.upload", {
      workspaceId: ws.id,
      path: "NOTES.md",
      contentBase64: Buffer.from("r".repeat(20_088)).toString("base64"),
    });
    const read = await ok<{ warning?: string }>("workspace.files.download", { workspaceId: ws.id, path: "ROLE.md" });

    expect(role.warning).toBe(
      "ROLE.md is 20,088 characters, over the 20,000-character limit for always-on instructions, so characters " +
        "16,001 to 16,088 (88 characters) are left out of every prompt until it is shortened.",
    );
    expect(read.warning).toBe(role.warning);
    expect(other).not.toHaveProperty("warning");
  });

  it("warns where the agent page reads the file, too", async () => {
    const ws = await ok<{ id: string; localPath: string }>("workspace.create", { name: "Agent home" });
    await ok("workspace.files.upload", {
      workspaceId: ws.id,
      path: "AGENTS.md",
      contentBase64: Buffer.from("r".repeat(20_088)).toString("base64"),
    });

    const downloaded = await ok<{ warning?: string; contentBase64: string }>("workspace.files.download", {
      workspaceId: ws.id,
      path: "AGENTS.md",
    });

    expect(downloaded.warning).toContain("AGENTS.md is 20,088 characters");
    expect(Buffer.from(downloaded.contentBase64, "base64").toString("utf8")).toHaveLength(20_088);
  });
});
