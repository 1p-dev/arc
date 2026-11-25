// A-1125-18 (Frank, 25 Nov 2026): when an account hits its limit mid-turn and the run fails over, the session's
// account moves with it at once, on the row, so a restart, the next turn and idle compaction all follow the new
// account, and none goes back to the limited one or picks a third.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../../config/sessions/sessions-db.js";
import { getSessionEntry, upsertSessionStoreEntry } from "../../../config/sessions/store.js";
import { withStateDirEnv } from "../../../test-helpers/state-dir-env.js";
import { settleSessionAccount } from "../../auth-profiles/place-session-account.js";
import type { AuthProfileStore } from "../../auth-profiles/types.js";
import { idleAccountChanged } from "../../compaction-idle-timer.js";
import { persistSessionAccountMove } from "./session-last-turn-store.js";

const KEY = "agent:main:chat:limited";
const HOUR = 60 * 60 * 1000;

function accounts(limited: string): AuthProfileStore {
  const ids = ["anthropic:d2", "anthropic:d4", "anthropic:d1"];
  return {
    version: 1,
    profiles: Object.fromEntries(
      ids.map((id) => [
        id,
        { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires: Date.now() + HOUR },
      ]),
    ),
    order: { anthropic: ids },
    usageStats: { [limited]: { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" } },
  } as AuthProfileStore;
}

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
});

describe("a move at a limit, written on the row the moment the run leaves the account", () => {
  it("is on disk: a fresh read after a restart names the new account, and the next turn keeps it", async () => {
    await withStateDirEnv("player-one-move-", async ({ stateDir }) => {
      const storePath = path.join(stateDir, "sessions.json");
      const config = { session: { store: storePath } } as PlayerOneConfig;
      // A sessions database on disk, as the gateway has, so closing it is a real restart.
      setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
      await upsertSessionStoreEntry({
        storePath,
        sessionKey: KEY,
        entry: {
          sessionId: "s-limited",
          updatedAt: 1,
          authProfileOverride: "anthropic:d2",
          authProfileOverrideSource: "auto",
          authProfileOverrideCompactionCount: 0,
        },
      });

      await persistSessionAccountMove({
        config,
        sessionKey: KEY,
        from: "anthropic:d2",
        to: "anthropic:d4",
        cause: "limit",
      });
      // A restart mid-turn: the gateway's handle on the store is gone, and only the disk remembers.
      closeSessionsDb();
      const row = getSessionEntry(storePath, KEY);
      expect(row).toMatchObject({
        authProfileOverride: "anthropic:d4",
        authProfileOverrideSource: "auto",
        authProfileMove: { from: "anthropic:d2", to: "anthropic:d4", cause: "limit" },
      });

      // The next turn, by either path's rule: d4 is healthy, so it stays; never back to d2, never a third.
      const next = { ...row! };
      expect(
        settleSessionAccount({ entry: next, store: accounts("anthropic:d2"), provider: "anthropic" }),
      ).toBeUndefined();
      expect(next.authProfileOverride).toBe("anthropic:d4");
    });
  });
});

describe("idle compaction after the move", () => {
  it("compacts on the new account once the turn's last request was served there", () => {
    expect(idleAccountChanged({ request: { authProfileId: "anthropic:d4" }, sessionAccount: "anthropic:d4" })).toBe(
      false,
    );
  });

  it("never compacts on the limited account when the turn failed after moving: it skips", () => {
    // The failed turn left its last request on d2; the row already names d4.
    expect(idleAccountChanged({ request: { authProfileId: "anthropic:d2" }, sessionAccount: "anthropic:d4" })).toBe(
      true,
    );
  });
});
