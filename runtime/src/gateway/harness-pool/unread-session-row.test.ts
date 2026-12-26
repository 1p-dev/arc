/**
 * A coding-harness chat whose own stored row cannot be read: the row may name the pool that pays, so no door takes the
 * agent's, the project's or the harness's pool in its place. Real session, project and routing stores.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { openHarnessAgentChat } from "../../agents/agent-harness/open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { setSessionProjectId } from "../../projects/store.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { resolveProxyCallerPolicy } from "./api-key-policy.js";
import { resolveHarnessCaller } from "./caller.js";
import { resolveEffectiveHarnessPool, resolveHarnessScopeForSession } from "./effective-pool.js";
import { readEffectiveHarnessPoolForSession } from "./overview.js";
import { openHarnessPool } from "./pool.js";
import { readSessionRowForPool } from "./session-row.js";

const AGENT = "wren";
const CHAT = `agent:${AGENT}:acp:11111111-2222-4333-8444-555555555555`;
const OLDER_SPELLING = `agent:${AGENT}:ACP:11111111-2222-4333-8444-555555555555`;
const STORE: AuthProfileStore = { version: 1, profiles: {} };
/** The project of the chat sets no pool, so without the chat's own the Default Pool would pay. */
const PICKED: Partial<SessionEntry> = { poolId: LOCAL_POOL_ID, poolAssignedBy: "operator" };
const pools = createProjectPoolFixture();
let databasePath = "";

const storePath = () => resolveStorePath(undefined, { agentId: AGENT });
const writeRow = (row: Partial<SessionEntry>) =>
  SessionStore.upsert(storePath(), CHAT, { sessionId: "s-1", updatedAt: 1, ...row });

function changeStoredRow(sql: string, ...values: string[]): void {
  closeSessionsDb();
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(databasePath);
  expect(database.prepare(sql).run(...values).changes).toBe(1);
  database.close();
}
const damageRow = () => changeStoredRow("UPDATE sessions SET data_json = ? WHERE session_key = ?", "[]", CHAT);

const seat: SeatKeyRow = {
  keyId: "ak_wren",
  claimId: `harness-session:${CHAT}`,
  resource: "harness:claude",
  sessionKey: CHAT,
  agentId: AGENT,
  projectId: "",
  vaultItemId: "",
  createdAt: 1,
  expiresAt: 9e12,
};
const callerOfRequest = () =>
  resolveHarnessCaller("ak_wren", { seatOf: () => seat, entryOf: readSessionRowForPool, projectOf: () => undefined });
const poolOfRequest = () =>
  openHarnessPool({ apiKeyId: "ak_wren", provider: "anthropic", caller: callerOfRequest(), store: () => STORE })
    .walkOptions;
const shownPool = () => readEffectiveHarnessPoolForSession({ sessionKey: CHAT, harness: "claude", store: STORE });

beforeEach(async () => {
  pools.setUp();
  databasePath = join(process.env.PLAYER_ONE_STATE_DIR ?? "", "sessions.db");
  setSessionsDbPathForTests(databasePath);
  await setAgentHarness(defaultAgentHarnessRow(AGENT, "claude"));
  setSessionProjectId(CHAT, pools.playerOneProjectId);
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  pools.tearDown();
});

describe("a harness chat whose row can be read", () => {
  it("is paid from the pool picked for it", async () => {
    await writeRow(PICKED);
    expect(shownPool()).toMatchObject({ source: "session", poolId: LOCAL_POOL_ID, unreadable: false });
    expect(poolOfRequest().poolId).toBe(LOCAL_POOL_ID);
  });

  it("follows its agent, project and harness when it has no row yet", () => {
    expect(readSessionRowForPool(CHAT)).toBeUndefined();
    expect(resolveHarnessScopeForSession({ sessionKey: CHAT })).not.toHaveProperty("sessionRowUnreadable");
    expect(shownPool().unreadable).toBe(false);
  });
});

describe("a chat on a store whose older sessions.json was never imported", () => {
  const ORDINARY = "agent:scout:aa:22222222-3333-4444-8555-666666666666";

  beforeEach(() => {
    for (const agentId of [AGENT, "scout"]) {
      const file = resolveStorePath(undefined, { agentId });
      mkdirSync(dirname(file), { recursive: true });
      // A backup with no import on record: the store counts as failed.
      writeFileSync(`${file}.premigration.bak`, "{}");
    }
    expect(SessionStore.getStrict(storePath(), CHAT).state).toBe("unavailable");
  });

  it.each([
    ["a harness agent", CHAT],
    ["an ordinary agent", ORDINARY],
  ])("is not refused when it is a new one of %s", async (_label, sessionKey) => {
    expect(resolveHarnessScopeForSession({ sessionKey })).not.toHaveProperty("sessionRowUnreadable");
    const opening = await openHarnessAgentChat(
      { cfg: {}, sessionKey, readEntry: () => undefined, byPerson: true },
      { initialize: async () => {}, stampOperatorOrigin: async () => {} },
    );
    expect(opening.kind).toBe(sessionKey === CHAT ? "opened" : "none");
  });

  it("is still refused when its row is there and damaged", async () => {
    await writeRow(PICKED);
    damageRow();
    expect(resolveHarnessScopeForSession({ sessionKey: CHAT })).toMatchObject({ sessionRowUnreadable: true });
    expect(shownPool().unreadable).toBe(true);
  });
});

describe("a chat while the session store cannot be opened", () => {
  it("is on no pool", () => {
    closeSessionsDb();
    // A folder is no database, so every read fails.
    setSessionsDbPathForTests(process.env.PLAYER_ONE_STATE_DIR ?? "");
    expect(shownPool()).toMatchObject({ source: "session", poolId: null, unreadable: true });
  });
});

describe("a harness chat whose row cannot be read", () => {
  beforeEach(async () => {
    await writeRow(PICKED);
    damageRow();
  });

  it("is shown with no pool, as unreadable", () => {
    expect(shownPool()).toMatchObject({ source: "session", poolId: null, poolName: null, unreadable: true });
  });

  it("starts nothing", async () => {
    const initialize = vi.fn(async () => {});
    expect(
      await openHarnessAgentChat(
        { cfg: {}, sessionKey: CHAT, readEntry: () => undefined, byPerson: true },
        { initialize, store: STORE },
      ),
    ).toMatchObject({ kind: "refused" });
    expect(initialize).not.toHaveBeenCalled();
  });

  it("is refused by the check before a session starts or resumes", async () => {
    expect(await checkHarnessSessionPoolAllowed({ harness: "claude", cfg: {}, sessionKey: CHAT })).toMatchObject({
      ok: false,
      code: "pool_unreadable",
    });
  });

  it("has no request served, and its key stays its harness's", () => {
    expect(callerOfRequest()).toMatchObject({ harness: "claude", sessionRowUnreadable: true });
    expect(poolOfRequest().listed).toEqual([]);
    expect([LOCAL_POOL_ID, "default"]).not.toContain(poolOfRequest().poolId);
    expect(resolveProxyCallerPolicy({ apiKeyId: "ak_wren", cfg: {}, caller: callerOfRequest() }).unreadable).toBe(true);
  });

  it("is on the pool a request names for it", () => {
    const scope = resolveHarnessScopeForSession({
      sessionKey: CHAT,
      sessionPoolId: LOCAL_POOL_ID,
      sessionPoolAssignedBy: "operator",
    });
    expect(resolveEffectiveHarnessPool({ harness: "claude", scope, store: STORE })).toMatchObject({
      unreadable: false,
      source: "session",
      poolId: LOCAL_POOL_ID,
    });
  });
});

describe("a harness chat with an older row under another spelling of its key", () => {
  beforeEach(async () => {
    await writeRow({ sessionId: "s-older" });
    changeStoredRow("UPDATE sessions SET session_key = ? WHERE session_key = ?", OLDER_SPELLING, CHAT);
  });

  it("is read from it while it is the chat's only row", () => {
    expect(readSessionRowForPool(CHAT)?.sessionId).toBe("s-older");
  });

  it("does not take it for the chat's own row that cannot be read", async () => {
    await writeRow(PICKED);
    damageRow();
    expect(loadSessionEntry(CHAT).entry?.sessionId).toBe("s-older");
    expect(() => readSessionRowForPool(CHAT)).toThrow(/could not be read/u);
    expect(shownPool().unreadable).toBe(true);
  });
});
