/**
 * A full-boot instance, and the one thing only a full boot can prove: a session
 * created before a restart is still there after it.
 *
 * Milestone 1 says direct and teammate conversations continue across a restart,
 * and the default minimal-boot instance cannot show that. Its session store is
 * `":memory:"` -- `config/sessions/sessions-db.ts:114-122` decides that on the
 * presence of `VITEST`, which a minimal-boot child must carry because
 * `canon/test-gateway-mode.ts` grants the minimal boot only to something that
 * looks like a test run. So `boot: "full"` drops the marker, which turns the
 * minimal boot off and gives the child a real `sessions.db` in one move.
 *
 * This is the SLOW file, deliberately alone: measured on the dev box at 79 s to
 * boot cold, 27 s to come back, 139 s end to end, against 13 s for a minimal
 * instance. Run it when a claim needs durable state, not by habit. The repo's
 * own `test:gateway:full-boot` lane budgets 300 s for one full boot, so the
 * timeouts here are scaled from that and not from what this box happened to do.
 */

import fs from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { easyWorkspaceDir, resolveEasyStateDir } from "../../src/canon/paths.js";
import { scaleTestTimeout } from "../helpers/timeout-scale.js";
import { type EasyInstance, startEasyInstance } from "./easy-instance.js";

/**
 * `sessions-db.ts` keeps its filename private (`sessionsDbPath()` at line 114
 * is not exported), so this is the one literal here. The DIRECTORY still comes
 * from the canon.
 */
const SESSIONS_DB_FILENAME = "sessions.db";

const BOOT_TIMEOUT_MS = scaleTestTimeout(420_000);
const TEST_TIMEOUT_MS = scaleTestTimeout(600_000);

type SessionsList = { total?: number; sessions?: Array<{ key?: string }> };

describe("a full-boot instance", () => {
  let instance: EasyInstance;

  beforeAll(async () => {
    instance = await startEasyInstance({ name: "full-boot", boot: "full", startTimeoutMs: BOOT_TIMEOUT_MS });
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await instance?.stop();
  }, 120_000);

  it(
    "keeps a session created before a restart, in a sessions database on disk",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      // The mode itself, asserted rather than assumed: it is the ABSENCE of the
      // marker that does the work, so a future edit that puts it back would
      // otherwise silently return this file to an in-memory store.
      expect(instance.env.VITEST).toBeUndefined();
      // The one that actually cost a red run: `test/setup.ts` sets this for
      // every vitest process, the child inherits the runner's environment, and
      // `sessionsDbPath()` honours it exactly as it honours VITEST.
      expect(instance.env.EASY_TEST_FAST).toBeUndefined();
      expect(instance.env.EASY_TEST_MINIMAL_GATEWAY).toBe("0");

      const agentId = `a2a-full-${Date.now().toString(36)}`;
      await instance.rpc("agents.create", { name: agentId, workspace: easyWorkspaceDir(agentId, instance.env) });
      const created = await instance.rpc<{ key: string }>("sessions.create", { agentId });
      expect(created.key).toContain(agentId);

      // Assert on the directory listing rather than one `stat`, so a failure
      // says what IS in the state dir instead of only that one name was not.
      const stateDir = resolveEasyStateDir(instance.env);
      expect(await fs.readdir(stateDir)).toContain(SESSIONS_DB_FILENAME);

      const before = await instance.rpc<SessionsList>("sessions.list", {});
      expect(before.sessions?.map((session) => session.key)).toContain(created.key);

      await instance.restart({ startTimeoutMs: BOOT_TIMEOUT_MS });

      // The point of the file. On a minimal-boot instance this list is empty
      // here, and the store it was read from never existed on disk.
      const after = await instance.rpc<SessionsList>("sessions.list", {});
      expect(after.sessions?.map((session) => session.key)).toContain(created.key);
      await expect(instance.rpc("sessions.resolve", { key: created.key })).resolves.toMatchObject({
        ok: true,
        key: created.key,
      });
      expect(await fs.readdir(stateDir)).toContain(SESSIONS_DB_FILENAME);
    },
  );
});
