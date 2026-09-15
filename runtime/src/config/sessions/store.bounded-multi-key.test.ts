/**
 * The bounded multi-key write touches its keys and nothing else, ever.
 *
 * #735 part 2. `updateSessionStoreKeys` exists so the writers whose mutators
 * genuinely span several keys -- legacy-key migrations, renames, alias prunes --
 * can come off `updateSessionStore` without being silently narrowed to a single
 * entry. It hands the mutator a map of only the keys it asked for.
 *
 * That shape carries one enormous hazard, and these tests exist for it. The
 * whole-map save ends in `dbReplaceAllEntries`, which deletes every row absent
 * from the map it is given; a bounded map reaching that path would delete the
 * entire store. So the writer diffs the map against a pre-mutation snapshot and
 * writes only the difference, and the case that matters most below is the one
 * where the mutator changes NOTHING and several thousand untouched rows have to
 * still be there afterwards.
 *
 * Same hazard as on the reaper in part 1, one function along.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearSessionStoreCacheForTest,
  countSessionEntries,
  getSessionEntry,
  loadSessionStore,
  updateSessionStoreKeys,
  upsertSessionStoreEntry,
} from "../sessions.js";
import { dbUpsertEntry } from "./sessions-db.js";

describe("updateSessionStoreKeys writes only what changed", () => {
  let tmpDir = "";
  let storePath = "";

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bounded-multikey-"));
    storePath = path.join(tmpDir, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    clearSessionStoreCacheForTest();
    for (let i = 0; i < 500; i++) {
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: `agent:main:webchat:dm:${i}`,
        entry: { sessionId: `s-${i}`, updatedAt: 1_700_000_000_000 } as never,
      });
    }
  });

  afterEach(() => {
    clearSessionStoreCacheForTest();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("leaves every untouched row in place when the mutator changes nothing", async () => {
    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: ["agent:main:webchat:dm:1"],
      mutate: () => undefined,
    });

    // The whole point. A bounded map that reached the whole-map save would have
    // left exactly one row here.
    expect(countSessionEntries(storePath)).toBe(500);
  });

  it("writes the keys the mutator changed, and no others", async () => {
    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: ["agent:main:webchat:dm:1", "agent:main:webchat:dm:2"],
      mutate: (store) => {
        store["agent:main:webchat:dm:1"] = {
          ...store["agent:main:webchat:dm:1"],
          sessionId: "changed",
        } as never;
      },
    });

    expect(getSessionEntry(storePath, "agent:main:webchat:dm:1")?.sessionId).toBe("changed");
    expect(getSessionEntry(storePath, "agent:main:webchat:dm:2")?.sessionId).toBe("s-2");
    expect(countSessionEntries(storePath)).toBe(500);
  });

  it("adds a key the mutator created", async () => {
    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: ["agent:main:webchat:dm:new"],
      mutate: (store) => {
        store["agent:main:webchat:dm:new"] = {
          sessionId: "s-new",
          updatedAt: 1_700_000_000_001,
        } as never;
      },
    });

    expect(getSessionEntry(storePath, "agent:main:webchat:dm:new")?.sessionId).toBe("s-new");
    expect(countSessionEntries(storePath)).toBe(501);
  });

  it("deletes only the key the mutator removed", async () => {
    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: ["agent:main:webchat:dm:1", "agent:main:webchat:dm:2"],
      mutate: (store) => {
        delete store["agent:main:webchat:dm:1"];
      },
    });

    expect(getSessionEntry(storePath, "agent:main:webchat:dm:1")).toBeUndefined();
    expect(getSessionEntry(storePath, "agent:main:webchat:dm:2")).toBeDefined();
    expect(countSessionEntries(storePath)).toBe(499);
  });

  /**
   * The map holds STORED spellings, never requested ones.
   *
   * `getManySessionEntries` keys its result by the key the caller asked for, and
   * `dbUpsertEntry` does not normalise, so building this map from it would let a
   * request for one spelling write the entry back as a SECOND row under that
   * spelling -- recreating exactly the duplicate-key mess the legacy prune this
   * primitive serves exists to clean up.
   */
  it("writes back under the stored spelling, not the requested one", async () => {
    dbUpsertEntry(storePath, "agent:main:webchat:dm:Cased", {
      sessionId: "s-cased",
      updatedAt: 1_700_000_000_000,
    } as never);
    const countBefore = countSessionEntries(storePath);

    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      // Asked for in a different case from how it is stored.
      sessionKeys: ["agent:main:webchat:dm:cased"],
      mutate: (store) => {
        expect(Object.keys(store)).toEqual(["agent:main:webchat:dm:Cased"]);
        store["agent:main:webchat:dm:Cased"] = {
          ...store["agent:main:webchat:dm:Cased"],
          sessionId: "s-updated",
        } as never;
      },
    });

    expect(countSessionEntries(storePath)).toBe(countBefore);
    expect(getSessionEntry(storePath, "agent:main:webchat:dm:Cased")?.sessionId).toBe("s-updated");
  });

  it("can see and prune a legacy mixed-case key under its stored spelling", async () => {
    // The migrate-and-prune shape: a legacy row the facade can no longer create,
    // beside its canonical twin. The mutator has to be able to SEE the stored
    // spelling to delete it, which is why the bounded read is case-insensitive.
    dbUpsertEntry(storePath, "agent:main:webchat:dm:Legacy", {
      sessionId: "s-legacy",
      updatedAt: 1_700_000_000_000,
    } as never);
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: "agent:main:webchat:dm:legacy",
      entry: { sessionId: "s-canonical", updatedAt: 1_700_000_000_000 } as never,
    });

    const seen = await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: ["agent:main:webchat:dm:legacy"],
      mutate: (store) => {
        const keys = Object.keys(store).toSorted();
        delete store["agent:main:webchat:dm:Legacy"];
        return keys;
      },
    });

    expect(seen).toEqual(["agent:main:webchat:dm:Legacy", "agent:main:webchat:dm:legacy"]);
    const after = loadSessionStore(storePath, "test");
    expect(after["agent:main:webchat:dm:Legacy"]).toBeUndefined();
    expect(after["agent:main:webchat:dm:legacy"]?.sessionId).toBe("s-canonical");
    expect(countSessionEntries(storePath)).toBe(501);
  });
});
