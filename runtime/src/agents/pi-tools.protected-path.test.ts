import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const previousAuthSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
  const original = await importOriginal<typeof import("@earendil-works/pi-ai")>();
  return { ...original };
});

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
  return {
    ...actual,
    getOAuthApiKey: () => undefined,
    getOAuthProviders: () => [],
  };
});

const { createPlayerOneCodingTools } = await import("./pi-tools.js");

afterAll(() => {
  if (previousAuthSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousAuthSingleStore;
  }
});

describe("core file tools protected paths", () => {
  let root = "";
  let stateDir = "";
  let workspaceDir = "";
  let agentDir = "";
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-protected-tools-"));
    stateDir = path.join(root, "state");
    workspaceDir = path.join(stateDir, "workspace");
    agentDir = path.join(root, "agent-runtime");
    await Promise.all([fs.mkdir(workspaceDir, { recursive: true }), fs.mkdir(agentDir, { recursive: true })]);
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function tools() {
    return createPlayerOneCodingTools({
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

    await expect(tool("read").execute("read-protected", { path: vaultPath })).rejects.toThrow(/protected/i);
    await expect(tool("write").execute("write-protected", { path: vaultPath, content: "after" })).rejects.toThrow(
      /protected/i,
    );
    await expect(
      tool("edit").execute("edit-protected", {
        path: vaultPath,
        oldText: "before",
        newText: "after",
      }),
    ).rejects.toThrow(/protected/i);
    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("before");
  });

  // A job's writtenBy, payload.origin and createdBy are the gateway's to stamp
  // (cron/written-by.ts): an agent that could write the store could forge them.
  it("blocks read, write and edit of the scheduled jobs store and its run logs", async () => {
    const storePath = path.join(stateDir, "cron", "jobs.json");
    const runLogPath = path.join(stateDir, "cron", "runs", "nightly.jsonl");
    const store = JSON.stringify({ version: 1, jobs: [{ id: "nightly", payload: { kind: "agentTurn" } }] });
    await fs.mkdir(path.dirname(runLogPath), { recursive: true });
    await Promise.all([fs.writeFile(storePath, store), fs.writeFile(runLogPath, "{}\n")]);
    const forged = store.replace('"kind":"agentTurn"', '"kind":"agentTurn","origin":"operator"');

    for (const target of [storePath, runLogPath, `${storePath}.bak`]) {
      await expect(tool("read").execute("read-cron", { path: target })).rejects.toThrow(/protected/i);
      await expect(tool("write").execute("write-cron", { path: target, content: forged })).rejects.toThrow(
        /protected/i,
      );
    }
    await expect(
      tool("edit").execute("edit-cron", {
        path: storePath,
        oldText: '"kind":"agentTurn"',
        newText: '"kind":"agentTurn","writtenBy":"operator"',
      }),
    ).rejects.toThrow(/protected/i);
    await expect(fs.readFile(storePath, "utf8")).resolves.toBe(store);
    await expect(fs.stat(`${storePath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the explicit workspace capability usable under state", async () => {
    const target = path.join(workspaceDir, "allowed.txt");

    await expect(tool("write").execute("write-allowed", { path: target, content: "before" })).resolves.toBeDefined();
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

    await expect(tool("write").execute("write-agent-state", { path: authPath, content: "{}" })).rejects.toThrow(
      /protected/i,
    );
    await expect(fs.stat(authPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
