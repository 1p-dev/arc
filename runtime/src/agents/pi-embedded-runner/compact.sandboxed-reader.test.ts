/**
 * What a compaction that fails says of the account, on the owner's own `/compact`: its name in an ordinary chat, and
 * neither its name nor its id in a sandboxed one.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  contextEngineCompactMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
} from "./compact.hooks.harness.js";

const ACCOUNT = "anthropic:jane.doe@example.com";
const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    [ACCOUNT]: { type: "api_key", provider: "anthropic", key: "test-key", metadata: { displayName: "Sam" } }, // secret-scan-ok: test fixture
  },
};

describe("why a compaction failed, as the chat is told", () => {
  let compact: Awaited<ReturnType<typeof loadCompactHooksHarness>>["compactEmbeddedPiSession"];
  let refusals: typeof import("../auth-profiles/account-use-refusal.js");
  let store: typeof import("../auth-profiles/store.js");
  let dir = "";

  beforeAll(async () => {
    ({ compactEmbeddedPiSession: compact } = await loadCompactHooksHarness());
    // From the graph the compaction was loaded in: the harness resets the modules.
    refusals = await import("../auth-profiles/account-use-refusal.js");
    store = await import("../auth-profiles/store.js");
  });

  beforeEach(() => {
    resetCompactHooksHarnessMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compact-reader-"));
    vi.stubEnv("HOME", dir);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
    store.clearRuntimeAuthProfileStoreSnapshots();
    store.saveAuthProfileStore(STORE, dir);
  });

  afterEach(() => {
    store.clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const compactIn = (mode: "all" | "off") =>
    compact({
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      sessionFile: path.join(dir, "session.jsonl"),
      workspaceDir: dir,
      agentDir: dir,
      config: { agents: { defaults: { sandbox: { mode } } } },
      turnContext: { outside: false, unattended: false },
      enqueue: async (task) => await task(),
    });

  /** The words the key step gives for an account that is switched off, made where the compaction asks for its key. */
  const refusal = () => refusals.accountUseRefusalMessage(STORE, ACCOUNT, "not_used_in_arc");

  it("names the account in an ordinary chat, and not in a sandboxed one", async () => {
    contextEngineCompactMock.mockImplementation(async () => ({
      ok: false,
      compacted: false,
      reason: refusal(),
      result: undefined,
    }));

    expect((await compactIn("off")).reason).toContain("Sam");
    const { reason } = await compactIn("all");
    expect(reason).toBeTruthy();
    expect(reason).not.toMatch(/Sam|jane|example\.com/u);
  });

  it("shows an account id as its stand-in in a sandboxed chat, in a reason and in an error", async () => {
    const words = `No credentials found for profile "${ACCOUNT}".`;
    const standIn = /^No credentials found for profile "anthropic:acct-[0-9a-f]{10}"\.$/u;
    contextEngineCompactMock.mockImplementation(async () => ({
      ok: false,
      compacted: false,
      reason: words,
      result: undefined,
    }));
    expect((await compactIn("off")).reason).toBe(words);
    expect((await compactIn("all")).reason).toMatch(standIn);

    contextEngineCompactMock.mockRejectedValue(new Error(words));
    await expect(compactIn("off")).rejects.toThrow(ACCOUNT);
    contextEngineCompactMock.mockRejectedValue(new Error(words));
    await expect(compactIn("all")).rejects.toThrow(standIn);
  });
});
