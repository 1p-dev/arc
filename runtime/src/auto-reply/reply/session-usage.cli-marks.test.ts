/**
 * A reply's usage write records the chat's program session, and marks it when this runtime started it
 * (`persistSessionUsageUpdate` with `cliSessionStarted`, `agents/cli-session.ts`).
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { loadSessionStore } from "../../config/sessions.js";
import { persistSessionUsageUpdate } from "./session-usage.js";

// Session-store locks are exercised elsewhere.
vi.mock("../../agents/session-write-lock.js", () => ({
  acquireSessionWriteLock: async () => ({ release: async () => {} }),
}));

let suiteRoot = "";
let suiteCase = 0;

beforeAll(async () => {
  suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-usage-marks-"));
});

afterAll(async () => {
  await fs.rm(suiteRoot, { recursive: true, force: true });
});

const SESSION_KEY = "main";
const CFG = {} as PlayerOneConfig;

async function seedStore(entry: Record<string, unknown>): Promise<string> {
  const dir = path.join(suiteRoot, `case-${++suiteCase}`);
  await fs.mkdir(dir, { recursive: true });
  const storePath = path.join(dir, "sessions.json");
  await fs.writeFile(storePath, JSON.stringify({ [SESSION_KEY]: entry }, null, 2), "utf-8");
  return storePath;
}

describe("persistSessionUsageUpdate and the program session's mark", () => {
  it("marks a session the run started here", async () => {
    const storePath = await seedStore({ sessionId: "s1", updatedAt: Date.now() });
    await persistSessionUsageUpdate({
      storePath,
      sessionKey: SESSION_KEY,
      cfg: CFG,
      modelUsed: "gpt-5.2-codex",
      providerUsed: "codex-cli",
      cliSessionId: "thread-new",
      cliSessionStarted: true,
    });
    const stored = loadSessionStore(storePath, "test")[SESSION_KEY];
    expect(stored?.cliSessionIds?.["codex-cli"]).toBe("thread-new");
    expect(stored?.cliSessionMarks).toEqual({ "codex-cli": "thread-new" });
  });

  it("marks a session the run started here on a write that carries usage", async () => {
    const storePath = await seedStore({ sessionId: "s1", updatedAt: Date.now() });
    await persistSessionUsageUpdate({
      storePath,
      sessionKey: SESSION_KEY,
      cfg: CFG,
      usage: { input: 100, output: 20, total: 120 },
      modelUsed: "opus",
      providerUsed: "claude-cli",
      cliSessionId: "claude-new",
      cliSessionStarted: true,
    });
    const stored = loadSessionStore(storePath, "test")[SESSION_KEY];
    expect(stored?.claudeCliSessionId).toBe("claude-new");
    expect(stored?.cliSessionMarks).toEqual({ "claude-cli": "claude-new" });
  });

  it("leaves an existing mark alone when the run only resumed a different session", async () => {
    const storePath = await seedStore({
      sessionId: "s1",
      updatedAt: Date.now(),
      cliSessionIds: { "codex-cli": "thread-old" },
      cliSessionMarks: { "codex-cli": "thread-marked" },
    });
    await persistSessionUsageUpdate({
      storePath,
      sessionKey: SESSION_KEY,
      cfg: CFG,
      modelUsed: "gpt-5.2-codex",
      providerUsed: "codex-cli",
      cliSessionId: "thread-old",
      cliSessionStarted: false,
    });
    const stored = loadSessionStore(storePath, "test")[SESSION_KEY];
    expect(stored?.cliSessionIds?.["codex-cli"]).toBe("thread-old");
    expect(stored?.cliSessionMarks).toEqual({ "codex-cli": "thread-marked" });
  });

  it("writes no mark for a resumed session on a row that has none", async () => {
    const storePath = await seedStore({
      sessionId: "s1",
      updatedAt: Date.now(),
      cliSessionIds: { "codex-cli": "thread-old" },
    });
    await persistSessionUsageUpdate({
      storePath,
      sessionKey: SESSION_KEY,
      cfg: CFG,
      modelUsed: "gpt-5.2-codex",
      providerUsed: "codex-cli",
      cliSessionId: "thread-old",
    });
    const stored = loadSessionStore(storePath, "test")[SESSION_KEY];
    expect(stored?.cliSessionIds?.["codex-cli"]).toBe("thread-old");
    expect(stored?.cliSessionMarks).toBeUndefined();
  });

  it("keeps another provider's mark when marking a new session", async () => {
    const storePath = await seedStore({
      sessionId: "s1",
      updatedAt: Date.now(),
      cliSessionMarks: { "claude-cli": "claude-marked" },
    });
    await persistSessionUsageUpdate({
      storePath,
      sessionKey: SESSION_KEY,
      cfg: CFG,
      modelUsed: "gpt-5.2-codex",
      providerUsed: "codex-cli",
      cliSessionId: "thread-new",
      cliSessionStarted: true,
    });
    const stored = loadSessionStore(storePath, "test")[SESSION_KEY];
    expect(stored?.cliSessionMarks).toEqual({ "claude-cli": "claude-marked", "codex-cli": "thread-new" });
  });
});
