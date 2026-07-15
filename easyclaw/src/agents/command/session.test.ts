import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearSessionStoreCacheForTest,
  CURRENT_EASY_SESSION_VERSION,
} from "../../config/sessions.js";
import { resolveSession } from "./session.js";

describe("resolveSession Easy metadata", () => {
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

  function config(): OpenClawConfig {
    return {
      session: { store: storePath, reset: { mode: "idle", idleMinutes: 1 } },
    } as OpenClawConfig;
  }

  it("versions a new conversation identity created from a stale legacy row", () => {
    const sessionKey = "agent:main:legacy-stale";
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        [sessionKey]: { sessionId: "legacy-session", updatedAt: 0 },
      }),
      "utf-8",
    );

    const result = resolveSession({ cfg: config(), sessionKey });

    expect(result.isNewSession).toBe(true);
    expect(result.sessionId).not.toBe("legacy-session");
    expect(result.sessionEntry).toMatchObject({
      sessionId: result.sessionId,
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
      systemSent: false,
    });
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
    expect(result.sessionEntry?.easySessionVersion).toBeUndefined();
  });
});
