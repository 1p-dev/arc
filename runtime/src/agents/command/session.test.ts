import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, CURRENT_PLAYER_ONE_SESSION_VERSION } from "../../config/sessions.js";
import { resolveSession } from "./session.js";

describe("resolveSession Player One metadata", () => {
  let tempDir: string;
  let storePath: string;

  beforeEach(() => {
    clearSessionStoreCacheForTest();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "command-session-version-"));
    storePath = path.join(tempDir, "sessions.json");
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function config(): PlayerOneConfig {
    return {
      session: { store: storePath, reset: { mode: "idle", idleMinutes: 1 } },
    } as PlayerOneConfig;
  }

  it("versions a new conversation identity created from a stale legacy row", () => {
    const sessionKey = "agent:main:legacy-stale";
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: {
          sessionId: "legacy-session",
          sessionFile: "legacy-session.jsonl",
          updatedAt: 0,
          inputTokens: 30_000,
          outputTokens: 2_000,
          lastCallOutputTokens: 500,
          totalTokens: 28_000,
          totalTokensFresh: true,
          cacheRead: 20_000,
          cacheWrite: 1_000,
          estimatedCostUsd: 1.25,
          contextTokens: 64_000,
          compactionCount: 2,
        },
      }),
      "utf-8",
    );

    const result = resolveSession({ cfg: config(), sessionKey });

    expect(result.isNewSession).toBe(true);
    expect(result.sessionId).not.toBe("legacy-session");
    expect(result.sessionEntry).toMatchObject({
      sessionId: result.sessionId,
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      systemSent: false,
      totalTokensFresh: false,
      compactionCount: 0,
    });
    expect(result.sessionEntry?.inputTokens).toBeUndefined();
    expect(result.sessionEntry?.outputTokens).toBeUndefined();
    expect(result.sessionEntry?.lastCallOutputTokens).toBeUndefined();
    expect(result.sessionEntry?.totalTokens).toBeUndefined();
    expect(result.sessionEntry?.cacheRead).toBeUndefined();
    expect(result.sessionEntry?.cacheWrite).toBeUndefined();
    expect(result.sessionEntry?.estimatedCostUsd).toBeUndefined();
    expect(result.sessionEntry?.contextTokens).toBeUndefined();
    expect(result.sessionEntry?.sessionFile).toBeUndefined();
    expect(result.sessionStore?.[sessionKey]).toBe(result.sessionEntry);
  });

  it("does not upgrade a fresh legacy conversation", () => {
    const sessionKey = "agent:main:legacy-fresh";
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: { sessionId: "legacy-session", updatedAt: Date.now() },
      }),
      "utf-8",
    );

    const result = resolveSession({ cfg: config(), sessionKey });

    expect(result.isNewSession).toBe(false);
    expect(result.sessionEntry?.playerOneSessionVersion).toBeUndefined();
  });
});
