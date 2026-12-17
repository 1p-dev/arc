// See session-override.test.ts: the auth single store must be off before the first path resolution.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getSessionEntry, type SessionEntry } from "../../config/sessions.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { resolveSessionAuthProfileOverride } from "./session-override.js";

// Account placement, part 6, on the chat path: a quiet chat's free move is
// asked only when a turn starts with no run active, and once made it is
// persisted with the move on the row. The decision itself is
// place-moving-session.test.ts's; here it is stood in for.

const moveSpy = vi.hoisted(() => ({
  moveColdSessionAccount:
    vi.fn<(params: { entry: SessionEntry; cacheColdAt: number | undefined }) => string | undefined>(),
}));

// The chat settles through settleSessionAccountForTurn; its free move is the
// stand-in, asked only when the chat passes `coldMove`.
vi.mock("./place-moving-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./place-moving-session.js")>()),
  settleSessionAccountForTurn: (params: { entry: SessionEntry; coldMove?: { cacheColdAt: number | undefined } }) =>
    params.coldMove
      ? moveSpy.moveColdSessionAccount({ entry: params.entry, cacheColdAt: params.coldMove.cacheColdAt })
      : undefined,
}));

const IDS = ["anthropic:d2", "anthropic:d4"];
const KEY = "agent:main:chat:quiet";

async function setup(stateDir: string) {
  const agentDir = path.join(stateDir, "agent");
  await fs.mkdir(agentDir, { recursive: true });
  const expires = Date.now() + 60 * 60 * 1000;
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: Object.fromEntries(
        IDS.map((id) => [
          id,
          { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires },
        ]),
      ),
      order: { anthropic: IDS },
    }),
    "utf-8",
  );
  const sessionEntry: SessionEntry = {
    sessionId: "s-quiet",
    updatedAt: 1,
    authProfileOverride: "anthropic:d2",
    authProfileOverrideSource: "auto",
    authProfileOverrideCompactionCount: 0,
    compactionCount: 0,
  };
  return { agentDir, sessionEntry, storePath: path.join(stateDir, "sessions.json") };
}

beforeEach(() => {
  moveSpy.moveColdSessionAccount.mockReset();
  moveSpy.moveColdSessionAccount.mockImplementation((params) => {
    params.entry.authProfileOverride = "anthropic:d4";
    params.entry.authProfileOverrideSource = "auto";
    params.entry.authProfileMove = { from: "anthropic:d2", to: "anthropic:d4", at: 5, cause: "cache_cold" };
    return "anthropic:d4";
  });
});

describe("a quiet chat's free move", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "is persisted, with the move on the row, when a turn starts with no run active",
    async () => {
      await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
        const { agentDir, sessionEntry, storePath } = await setup(stateDir);
        const resolved = await resolveSessionAuthProfileOverride({
          cfg: {} as PlayerOneConfig,
          provider: "anthropic",
          agentDir,
          sessionEntry,
          sessionStore: { [KEY]: sessionEntry },
          sessionKey: KEY,
          storePath,
          coldMove: { agentId: "main" },
        });

        expect(resolved).toBe("anthropic:d4");
        expect(moveSpy.moveColdSessionAccount).toHaveBeenCalledTimes(1);
        const stored = getSessionEntry(storePath, KEY);
        expect(stored?.authProfileOverride).toBe("anthropic:d4");
        expect(stored?.authProfileMove).toMatchObject({
          from: "anthropic:d2",
          to: "anthropic:d4",
          cause: "cache_cold",
        });
      });
    },
  );

  it("is never asked for a steer, a side question or a compact, which pass no turn start", async () => {
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const { agentDir, sessionEntry, storePath } = await setup(stateDir);
      const resolved = await resolveSessionAuthProfileOverride({
        cfg: {} as PlayerOneConfig,
        provider: "anthropic",
        agentDir,
        sessionEntry,
        sessionStore: { [KEY]: sessionEntry },
        sessionKey: KEY,
        storePath,
      });

      expect(resolved).toBe("anthropic:d2");
      expect(moveSpy.moveColdSessionAccount).not.toHaveBeenCalled();
      expect(sessionEntry.authProfileMove).toBeUndefined();
    });
  });

  it("keeps the account when the move declines, and writes nothing new", async () => {
    moveSpy.moveColdSessionAccount.mockReturnValue(undefined);
    await withStateDirEnv("player-one-auth-", async ({ stateDir }) => {
      const { agentDir, sessionEntry, storePath } = await setup(stateDir);
      const resolved = await resolveSessionAuthProfileOverride({
        cfg: {} as PlayerOneConfig,
        provider: "anthropic",
        agentDir,
        sessionEntry,
        sessionStore: { [KEY]: sessionEntry },
        sessionKey: KEY,
        storePath,
        coldMove: {},
      });

      expect(resolved).toBe("anthropic:d2");
      expect(getSessionEntry(storePath, KEY)).toBeUndefined();
    });
  });
});
