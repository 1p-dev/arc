import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const previousAuthSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-ai")>();
  return { ...original };
});

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>(
    "@earendil-works/pi-ai/oauth",
  );
  return {
    ...actual,
    getOAuthApiKey: () => undefined,
    getOAuthProviders: () => [],
  };
});

const { createOpenClawCodingTools } = await import("./pi-tools.js");

afterAll(() => {
  if (previousAuthSingleStore === undefined) {
    delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
  } else {
    process.env.OPENCLAW_AUTH_SINGLE_STORE = previousAuthSingleStore;
  }
});

describe("core file tools protected paths", () => {
  let root = "";
  let stateDir = "";
  let workspaceDir = "";
  let agentDir = "";
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-protected-tools-"));
    stateDir = path.join(root, "state");
    workspaceDir = path.join(stateDir, "workspace");
    agentDir = path.join(root, "agent-runtime");
    await Promise.all([
      fs.mkdir(workspaceDir, { recursive: true }),
      fs.mkdir(agentDir, { recursive: true }),
    ]);
    process.env.OPENCLAW_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function tools() {
    return createOpenClawCodingTools({
      workspaceDir,
      agentDir,
      config: { tools: { fs: { workspaceOnly: false } } },
    });
  }

  function tool(name: "read" | "write" | "edit") {
    const found = tools().find((candidate) => candidate.name === name);
    expect(found).toBeDefined();
    return found!;
  }

  it("blocks read, write and edit against sensitive gateway state", async () => {
    const vaultPath = path.join(stateDir, "vault.db");
    await fs.writeFile(vaultPath, "before");

    await expect(tool("read").execute("read-protected", { path: vaultPath })).rejects.toThrow(
      /protected/i,
    );
    await expect(
      tool("write").execute("write-protected", { path: vaultPath, content: "after" }),
    ).rejects.toThrow(/protected/i);
    await expect(
      tool("edit").execute("edit-protected", {
        path: vaultPath,
        oldText: "before",
        newText: "after",
      }),
    ).rejects.toThrow(/protected/i);
    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("before");
  });

  it("keeps the explicit workspace capability usable under state", async () => {
    const target = path.join(workspaceDir, "allowed.txt");

    await expect(
      tool("write").execute("write-allowed", { path: target, content: "before" }),
    ).resolves.toBeDefined();
    await expect(
      tool("edit").execute("edit-allowed", {
        path: target,
        oldText: "before",
        newText: "after",
      }),
    ).resolves.toBeDefined();
    await expect(tool("read").execute("read-allowed", { path: target })).resolves.toBeDefined();
    await expect(fs.readFile(target, "utf8")).resolves.toBe("after");
  });

  it("allows cross-agent workspaces, named workspaces, and temp paths when workspaceOnly is false", async () => {
    const targets = [
      path.join(stateDir, "agents", "worker", "workspace", "shared.txt"),
      path.join(stateDir, "workspaces", "coordinator", "AGENTS.md"),
      path.join(root, "tmp", "scratch.txt"),
    ];

    for (const target of targets) {
      await expect(
        tool("write").execute("write-permitted", { path: target, content: "before" }),
      ).resolves.toBeDefined();
      await expect(
        tool("edit").execute("edit-permitted", {
          path: target,
          oldText: "before",
          newText: "after",
        }),
      ).resolves.toBeDefined();
      await expect(tool("read").execute("read-permitted", { path: target })).resolves.toBeDefined();
      await expect(fs.readFile(target, "utf8")).resolves.toBe("after");
    }
  });

  it("protects a custom agent runtime directory outside state", async () => {
    const authPath = path.join(agentDir, "auth-profiles.json");

    await expect(
      tool("write").execute("write-agent-state", { path: authPath, content: "{}" }),
    ).rejects.toThrow(/protected/i);
    await expect(fs.stat(authPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
