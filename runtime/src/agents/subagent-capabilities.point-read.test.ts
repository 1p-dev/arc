/**
 * Subagent capability resolution is a point read, on both of its arms.
 *
 * #735. `pi-tools.policy.ts` calls `resolveStoredSubagentCapabilities` while
 * building the tool policy for a turn, and it used to answer from a whole-store
 * read: 250 ms per call at 22k sessions. It only ever wants one entry. The key
 * arm was always point-queryable; the by-sessionId arm was not, because the
 * `session_id` column had been dropped as write-only, and that is why the whole
 * read survived as a KNOWN. #727's v5 `idx_sessions_session_id_json` is the
 * index it was waiting for.
 *
 * Both arms are pinned here, with the same answer as before and no whole read,
 * because a point query that quietly stops finding the by-sessionId case would
 * look exactly like a passing test and a silently weaker tool policy.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EasyConfig } from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  upsertSessionStoreEntry,
} from "../config/sessions.js";
import * as sessionsDb from "../config/sessions/sessions-db.js";
import { resolveStoredSubagentCapabilities } from "./subagent-capabilities.js";

describe("subagent capabilities resolve without materialising the store", () => {
  let tmpDir = "";
  let storePath = "";
  let cfg: EasyConfig;

  const childKey = "agent:main:subagent:worker:child-one";
  const childSessionId = "11111111-1111-4111-8111-111111111111";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-caps-"));
    storePath = path.join(
      tmpDir,
      "agents",
      "{agentId}",
      "sessions",
      "sessions.json",
    );
    fs.mkdirSync(path.join(tmpDir, "agents", "main", "sessions"), {
      recursive: true,
    });
    clearSessionStoreCacheForTest();
    cfg = { session: { store: storePath } } as unknown as EasyConfig;

    const resolved = path.join(
      tmpDir,
      "agents",
      "main",
      "sessions",
      "sessions.json",
    );
    await upsertSessionStoreEntry({
      storePath: resolved,
      sessionKey: childKey,
      entry: {
        sessionId: childSessionId,
        updatedAt: 1_700_000_000_000,
        spawnDepth: 1,
        subagentRole: "leaf",
        subagentControlScope: "none",
      } as never,
    });
    // Noise the old implementation would have read and parsed on every turn.
    for (let i = 0; i < 400; i++) {
      await upsertSessionStoreEntry({
        storePath: resolved,
        sessionKey: `agent:main:webchat:dm:${i}`,
        entry: {
          sessionId: `noise-${i}`,
          updatedAt: 1_700_000_000_000,
        } as never,
      });
    }
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("answers the key arm from the stored entry, reading no other row", () => {
    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      const caps = resolveStoredSubagentCapabilities(childKey, { cfg });

      expect(caps.role).toBe("leaf");
      expect(caps.controlScope).toBe("none");
      expect(caps.canSpawn).toBe(false);
      expect(caps.canControlChildren).toBe(false);
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });

  it("answers the by-sessionId arm from the index, reading no other row", async () => {
    // The arm the whole-store read existed for, pinned as it actually behaves
    // rather than as it reads: the scan compared `entry.sessionId` against the
    // WHOLE lookup key, not a suffix of it, so it only ever answered when a row
    // stored a full session key in its `sessionId`. The indexed lookup asks the
    // identical question, and this is the case that proves it still answers.
    const aliasKey = "agent:main:subagent:worker:alias-holder";
    const resolved = path.join(
      tmpDir,
      "agents",
      "main",
      "sessions",
      "sessions.json",
    );
    await upsertSessionStoreEntry({
      storePath: resolved,
      sessionKey: aliasKey,
      entry: {
        sessionId: "agent:main:subagent:worker:aliased",
        updatedAt: 1_700_000_000_000,
        spawnDepth: 1,
        subagentRole: "leaf",
        subagentControlScope: "none",
      } as never,
    });

    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      const caps = resolveStoredSubagentCapabilities(
        "agent:main:subagent:worker:aliased",
        { cfg },
      );

      expect(caps.role).toBe("leaf");
      expect(caps.controlScope).toBe("none");
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });

  it("falls back to depth-derived capabilities for a key it has never seen", () => {
    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      const caps = resolveStoredSubagentCapabilities(
        "agent:main:subagent:worker:absent",
        { cfg },
      );

      expect(caps.role).toBe("orchestrator");
      expect(caps.canSpawn).toBe(true);
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });
});
