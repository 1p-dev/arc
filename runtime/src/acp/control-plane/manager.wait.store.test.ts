import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, loadSessionStore } from "../../config/sessions.js";
import { AcpSessionManager } from "./manager.js";

/**
 * `recordWait` against the real session store, where the manager's test double
 * (`manager.wait.test.ts`) once hid a bug: a mutate that answers `null` means
 * "drop the acp block and persist the row" to the store, so a row with no `acp`
 * block was rewritten and the wait read as recorded. The model endpoint's pool
 * relies on the answer to log `evt=harness-pool-waiting` only for a harness
 * session that really waits.
 */

const ACP_KEY = "agent:claude:acp:store-wait";
const PLAIN_KEY = "agent:main:main";

let tempDir = "";
let storePath = "";

function seed(rows: Record<string, unknown>): PlayerOneConfig {
  fs.writeFileSync(storePath, JSON.stringify(rows, null, 2), "utf-8");
  return { session: { store: storePath } } as PlayerOneConfig;
}

/** The manager as the gateway builds it: its default deps write through the real session store. */
function manager(): AcpSessionManager {
  return new AcpSessionManager();
}

beforeEach(() => {
  clearSessionStoreCacheForTest();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-wait-store-"));
  storePath = path.join(tempDir, "sessions.json");
});

afterEach(() => {
  clearSessionStoreCacheForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("recordWait on the real session store", () => {
  it("records nothing, and leaves the row as it was, for a session whose row has no acp block", async () => {
    const cfg = seed({ [PLAIN_KEY]: { sessionId: "sess-plain", updatedAt: 100 } });

    const recorded = await manager().recordWait({ cfg, sessionKey: PLAIN_KEY, until: 5_000, now: 1_000 });

    expect(recorded).toBe(false);
    const row = loadSessionStore(storePath, "test")[PLAIN_KEY];
    expect(row?.acp).toBeUndefined();
    // Not rewritten: a write would have moved its updatedAt.
    expect(row?.updatedAt).toBe(100);
  });

  it("records nothing, and creates no row, for a session that has none", async () => {
    const cfg = seed({});

    expect(await manager().recordWait({ cfg, sessionKey: "agent:claude:acp:nobody", until: 5_000 })).toBe(false);
    expect(loadSessionStore(storePath, "test")["agent:claude:acp:nobody"]).toBeUndefined();
  });

  it("records the wait beside the state on a harness session's row", async () => {
    const cfg = seed({
      [ACP_KEY]: {
        sessionId: "sess-acp",
        updatedAt: 100,
        acp: {
          backend: "acpx",
          agent: "claude",
          runtimeSessionName: "claude-rt",
          mode: "persistent",
          state: "error",
          lastActivityAt: 100,
        },
      },
    });

    const recorded = await manager().recordWait({ cfg, sessionKey: ACP_KEY, until: 5_000, now: 1_000 });

    expect(recorded).toBe(true);
    const acp = loadSessionStore(storePath, "test")[ACP_KEY]?.acp;
    expect(acp?.state).toBe("error");
    expect(acp?.waiting).toEqual({ until: 5_000, since: 1_000, reason: "all-accounts-resting" });
  });
});
