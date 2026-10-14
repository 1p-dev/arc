/**
 * The gateway's legacy-key resolution answers the same thing off an index.
 *
 * #735 part 2. `resolveGatewaySessionStoreLookup`'s non-point-query branch is
 * the last whole-store read in the gateway's lookup path, and it is the subtlest
 * thing in this lane: it does not want ONE entry, it wants every stored spelling
 * of a key so `migrateAndPruneGatewaySessionStoreKey` can migrate the survivor
 * onto the canonical key and delete the rest. That is a deletion path too.
 *
 * So the conversion does not reimplement the predicates. It shrinks their INPUT:
 * the candidate keys are fetched by index (exact plus case-insensitive) into a
 * small map, and the existing `findStoreMatch` / `findStoreKeysIgnoreCase` run
 * over that map unchanged. This suite proves the two maps give the same answer
 * on every shape that distinction can turn on.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { clearSessionStoreCacheForTest, upsertSessionStoreEntry } from "../config/sessions.js";
import * as sessionsDb from "../config/sessions/sessions-db.js";
import { resolveGatewaySessionStoreTarget } from "./session-utils.lookup.js";

describe("gateway store-target resolution is indexed, and unchanged", () => {
  let tmpDir = "";
  let cfg: PlayerOneConfig;

  const storeFor = (agentId: string) => path.join(tmpDir, "agents", agentId, "sessions", "sessions.json");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gw-lookup-"));
    for (const agentId of ["main", "ops"]) {
      fs.mkdirSync(path.dirname(storeFor(agentId)), { recursive: true });
    }
    clearSessionStoreCacheForTest();
    cfg = {
      agents: { list: [{ id: "main" }, { id: "ops" }] },
      session: { store: path.join(tmpDir, "agents", "{agentId}", "sessions", "sessions.json") },
    } as unknown as PlayerOneConfig;
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function seed(agentId: string, key: string, updatedAt = 1_700_000_000_000): Promise<void> {
    await upsertSessionStoreEntry({
      storePath: storeFor(agentId),
      sessionKey: key,
      entry: { sessionId: `s-${key}`, updatedAt } as never,
    });
  }

  /**
   * Seed a row whose key keeps its original case. The store facade normalises
   * keys on write, so a mixed-case key cannot be created through it any more --
   * which is the point: the only rows like this are LEGACY, written before
   * normalisation, and they are the entire reason the case scan exists. Writing
   * one straight to the row is how it actually looks on a tenant.
   */
  async function seedLegacyCased(agentId: string, key: string): Promise<void> {
    await seed(agentId, "agent:placeholder:seed-warmup");
    sessionsDb.dbUpsertEntry(storeFor(agentId), key, {
      sessionId: `s-${key}`,
      updatedAt: 1_700_000_000_000,
    } as never);
  }

  it("finds every stored case variant of the canonical key, and nothing else", async () => {
    await seedLegacyCased("main", "agent:main:webchat:dm:Alice");
    await seed("main", "agent:main:webchat:dm:alice");
    await seed("main", "agent:main:webchat:dm:bob");
    for (let i = 0; i < 300; i++) {
      await seed("main", `agent:main:telegram:dm:${i}`);
    }

    const target = resolveGatewaySessionStoreTarget({
      cfg,
      key: "agent:main:webchat:dm:alice",
    });

    // Both spellings are candidates for cleanup; the unrelated key is not, and
    // neither are the 300 rows the whole-map read used to deserialise to say so.
    expect(target.storeKeys.toSorted()).toEqual(["agent:main:webchat:dm:Alice", "agent:main:webchat:dm:alice"]);
    expect(target.canonicalKey).toBe("agent:main:webchat:dm:alice");
  });

  it("reads no whole store to resolve a target", async () => {
    await seed("main", "agent:main:webchat:dm:alice");
    for (let i = 0; i < 300; i++) {
      await seed("main", `agent:main:telegram:dm:${i}`);
    }

    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      const target = resolveGatewaySessionStoreTarget({
        cfg,
        key: "agent:main:webchat:dm:alice",
      });
      expect(target.canonicalKey).toBe("agent:main:webchat:dm:alice");
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });

  it("returns the canonical key alone when the store holds nothing for it", async () => {
    await seed("main", "agent:main:webchat:dm:bob");

    const target = resolveGatewaySessionStoreTarget({
      cfg,
      key: "agent:main:webchat:dm:absent",
    });

    expect(target.storeKeys).toEqual(["agent:main:webchat:dm:absent"]);
    expect(target.canonicalKey).toBe("agent:main:webchat:dm:absent");
  });

  it("keeps `global` and `unknown` out of the case scan entirely", async () => {
    await seed("main", "global");

    const target = resolveGatewaySessionStoreTarget({ cfg, key: "global" });

    expect(target.canonicalKey).toBe("global");
    expect(target.storeKeys).toEqual(["global"]);
  });

  it("still resolves the store path when legacy scanning is switched off", async () => {
    await seed("ops", "agent:ops:webchat:dm:x");

    const readAll = vi.spyOn(sessionsDb, "dbReadAllEntries");
    try {
      const target = resolveGatewaySessionStoreTarget({
        cfg,
        key: "agent:ops:webchat:dm:x",
        scanLegacyKeys: false,
      });
      expect(target.agentId).toBe("ops");
      expect(target.storePath).toBe(storeFor("ops"));
      expect(readAll).not.toHaveBeenCalled();
    } finally {
      readAll.mockRestore();
    }
  });
});
