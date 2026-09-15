/**
 * `loadSessionMeta`'s fallback is an indexed lookup, not a walk of every agent.
 *
 * #735's second, UNMARKED whole scan. `loadSessionMeta` point-queries when the
 * key names its agent, and when it does not it used to call the module's own
 * `loadSessionStore()`, which reads the agents directory and materialises EVERY
 * namespace through `SessionStore.list`. Its callers are session events --
 * `session-index-hooks.ts` (selfHealUsageTracking), `context-usage.ts`,
 * `chat-append-session.ts` -- so any lookup of a key not in the store was a full
 * scan of every namespace, on an event that fires constantly.
 *
 * The primary key leads with `agent_id`, so before `idx_sessions_session_key`
 * there was genuinely no way to ask the database "who owns this key". That index
 * is the whole of the v6 schema change, and these are the cases it has to answer
 * identically: a hit in a non-default namespace, a miss, and a key held by two
 * namespaces at once.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearSessionStoreCacheForTest,
  upsertSessionStoreEntry,
} from "../config/sessions.js";
import { resolveSessionEntryAnyNamespace } from "../config/sessions/store.js";

describe("a session key with no agent resolves by index", () => {
  let tmpDir = "";

  const storeFor = (agentId: string) =>
    path.join(tmpDir, "agents", agentId, "sessions", "sessions.json");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meta-fallback-"));
    for (const agentId of ["main", "ops", "research"]) {
      fs.mkdirSync(path.dirname(storeFor(agentId)), { recursive: true });
    }
    clearSessionStoreCacheForTest();
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("finds a legacy key living in a namespace the key does not name", async () => {
    await upsertSessionStoreEntry({
      storePath: storeFor("research"),
      sessionKey: "legacy-standalone-key",
      entry: { sessionId: "s-legacy", updatedAt: 1_700_000_000_000 } as never,
    });
    // Noise in the namespaces the walk used to read on the way past.
    for (const agentId of ["main", "ops"]) {
      for (let i = 0; i < 50; i++) {
        await upsertSessionStoreEntry({
          storePath: storeFor(agentId),
          sessionKey: `agent:${agentId}:webchat:dm:${i}`,
          entry: {
            sessionId: `${agentId}-${i}`,
            updatedAt: 1_700_000_000_000,
          } as never,
        });
      }
    }

    const match = resolveSessionEntryAnyNamespace("legacy-standalone-key");

    expect(match?.namespace).toBe("research");
    expect(match?.sessionKey).toBe("legacy-standalone-key");
    expect(match?.entry.sessionId).toBe("s-legacy");
  });

  it("returns nothing for a key no namespace holds", async () => {
    await upsertSessionStoreEntry({
      storePath: storeFor("main"),
      sessionKey: "agent:main:webchat:dm:1",
      entry: { sessionId: "s-one", updatedAt: 1_700_000_000_000 } as never,
    });

    expect(resolveSessionEntryAnyNamespace("no-such-key")).toBeUndefined();
    expect(resolveSessionEntryAnyNamespace("   ")).toBeUndefined();
  });

  it("answers the same namespace every time when two hold the same key", async () => {
    // The walk's answer here depended on readdir order, which is the filesystem's
    // business and not stable across machines. `ORDER BY agent_id` makes it the
    // same namespace on every instance and every boot.
    for (const agentId of ["ops", "main", "research"]) {
      await upsertSessionStoreEntry({
        storePath: storeFor(agentId),
        sessionKey: "shared-legacy-key",
        entry: {
          sessionId: `s-${agentId}`,
          updatedAt: 1_700_000_000_000,
        } as never,
      });
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const match = resolveSessionEntryAnyNamespace("shared-legacy-key");
      expect(match?.namespace).toBe("main");
      expect(match?.entry.sessionId).toBe("s-main");
    }
  });
});
