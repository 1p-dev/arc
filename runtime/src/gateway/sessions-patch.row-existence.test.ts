import { describe, expect, test } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { isSessionExistsRefusal, SESSION_EXISTS_REASON } from "./session-create-only.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

// Whether a patch may create the row it names, or must find one. The
// applier runs inside the caller's store lock, so its answer holds for the
// write it makes.

const EMPTY_CFG = {} as PlayerOneConfig;
const CHILD = "agent:main:subagent:child";

describe("a create-only patch (failIfExists)", () => {
  test("is refused on a key that already has a row, and the row is left as it was", async () => {
    const store: Record<string, SessionEntry> = {
      [CHILD]: { sessionId: "s-existing", updatedAt: 1, spawnedBy: "agent:main:main" } as SessionEntry,
    };
    const before = structuredClone(store);

    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: { key: CHILD, failIfExists: true, spawnDepth: 1, description: "Not mine." },
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.message).toBe(`session already exists: ${CHILD}`);
    expect(result.error.details).toEqual({ reason: SESSION_EXISTS_REASON });
    expect(isSessionExistsRefusal(Object.assign(new Error(result.error.message), result.error))).toBe(true);
    expect(store).toEqual(before);
  });

  test("makes the row for a key that has none", async () => {
    const store: Record<string, SessionEntry> = {};

    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: { key: CHILD, failIfExists: true, spawnDepth: 1 },
    });

    expect(result.ok).toBe(true);
    expect(store[CHILD]?.spawnDepth).toBe(1);
  });

  test("may be the agent's: a spawn makes its child with the model it named", async () => {
    const store: Record<string, SessionEntry> = {};

    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: { key: CHILD, failIfExists: true, spawnDepth: 1, initiatedBy: "agent" },
    });

    expect(result.ok).toBe(true);
    expect(store[CHILD]).toBeDefined();
  });

  test("is recognised by its reason, never by its words", () => {
    expect(isSessionExistsRefusal(new Error("session already exists: x"))).toBe(false);
    expect(isSessionExistsRefusal(Object.assign(new Error("invalid model"), { details: { reason: "other" } }))).toBe(
      false,
    );
    expect(isSessionExistsRefusal(undefined)).toBe(false);
  });
});

describe("an agent's patch", () => {
  test("is refused on a key with no row, and makes none", async () => {
    const store: Record<string, SessionEntry> = {};

    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: { key: CHILD, compaction: { idle: { enabled: true } }, initiatedBy: "agent" },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toBe(`session not found: ${CHILD}`);
    }
    expect(store).toEqual({});
  });

  test("changes a session that exists", async () => {
    const store: Record<string, SessionEntry> = { [CHILD]: { sessionId: "s-1", updatedAt: 1 } };

    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: { key: CHILD, compaction: { idle: { enabled: true } }, initiatedBy: "agent" },
    });

    expect(result.ok).toBe(true);
    expect(store[CHILD]?.compaction).toEqual({ idle: { enabled: true } });
  });

  test("leaves an operator's patch free to make the row it names, as before", async () => {
    const store: Record<string, SessionEntry> = {};

    const result = await applySessionsPatchToStore({
      cfg: EMPTY_CFG,
      store,
      storeKey: CHILD,
      patch: { key: CHILD, spawnDepth: 1 },
    });

    expect(result.ok).toBe(true);
    expect(store[CHILD]).toBeDefined();
  });
});
