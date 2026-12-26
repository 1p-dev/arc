/**
 * Work made for a chat (a tool's own model run, a helper job, a side call) while the chat's own stored row cannot be
 * read: the row may name the pool picked for the chat, so nothing pays in its place. Real session, project and routing
 * stores.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProjectPoolFixture, LOCAL_POOL_ID } from "../../../test/helpers/project-pools.js";
import { CHAT_ROW_UNREADABLE_POOL_REFUSAL } from "../../canon/account-pools-unreadable.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { setSessionProjectId } from "../../projects/store.js";
import { withTurnPool } from "../turn-use-context-of-run.js";
import { effectiveTurnUseContext } from "../turn-use-scope.js";
import { createHelperModelChooser, resolveHelperPoolScope, withHelperPoolScope } from "./helper-model.runtime.js";
import { DEFAULT_ACCOUNT_POOL_ID, UNREADABLE_ACCOUNT_POOL_ID } from "./pools-store.js";
import { resolveTurnPoolIdOfSession } from "./session-pool-scope.js";
import { readSessionRowForSideWork } from "./session-row-for-side-work.js";
import { resolveSessionPoolIdForSideRun } from "./session-side-run-pool.js";

const CHAT = "agent:main:chat";
const OLDER_SPELLING = "agent:main:Chat";
/** The chat's project sets no pool, so without the chat's own the Default Pool would pay. */
const PICKED: Partial<SessionEntry> = { poolId: LOCAL_POOL_ID, poolAssignedBy: "operator" };
const pools = createProjectPoolFixture();
let databasePath = "";

const storePath = () => resolveStorePath(undefined, { agentId: "main" });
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
/** A folder is no database, so every read fails. */
const shutStore = () => setSessionsDbPathForTests(process.env.PLAYER_ONE_STATE_DIR ?? "");
/** A backup with no import on record: the import of the older `sessions.json` counts as failed. */
function failImport(): void {
  mkdirSync(dirname(storePath()), { recursive: true });
  writeFileSync(`${storePath()}.premigration.bak`, "{}");
  expect(SessionStore.getStrict(storePath(), CHAT).state).toBe("unavailable");
}

const helper = { agentId: "main", sessionKey: CHAT, modelProvider: "anthropic", modelId: "claude-opus-5-5" };
const sideRunPool = (sessionKey = CHAT) => resolveSessionPoolIdForSideRun({ sessionKey, agentId: "main" });

beforeEach(() => {
  pools.setUp();
  databasePath = join(process.env.PLAYER_ONE_STATE_DIR ?? "", "sessions.db");
  setSessionsDbPathForTests(databasePath);
  setSessionProjectId(CHAT, pools.playerOneProjectId);
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  pools.tearDown();
});

describe.each([
  ["on an ordinary store", () => {}],
  ["on a store whose older sessions.json was never imported", failImport],
])("a chat %s", (_label, prepare) => {
  beforeEach(() => prepare());

  it("has its work paid from the pool picked for it", async () => {
    await writeRow(PICKED);
    expect(sideRunPool()).toBe(LOCAL_POOL_ID);
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT })).toBe(LOCAL_POOL_ID);
    expect(resolveHelperPoolScope(helper).poolId).toBe(LOCAL_POOL_ID);
  });

  it("follows its agent and project while it has no row", () => {
    expect(readSessionRowForSideWork(storePath(), CHAT)).toEqual({ state: "read", row: undefined });
    expect(sideRunPool()).toBeUndefined();
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT })).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(resolveHelperPoolScope(helper).poolId).toBeUndefined();
  });
});

describe.each([
  ["is damaged", () => {}, damageRow],
  ["is damaged, on a store whose older sessions.json was never imported", failImport, damageRow],
  ["cannot be read, as the session store does not open", () => {}, shutStore],
])("while the chat's own row %s", (_label, prepare, breakRow) => {
  beforeEach(async () => {
    prepare();
    await writeRow(PICKED);
    breakRow();
  });

  it("a tool's own model run is refused, and says what to do", () => {
    expect(() => sideRunPool()).toThrow(CHAT_ROW_UNREADABLE_POOL_REFUSAL);
  });

  it("a side call carries the id that refuses every stored account", () => {
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT })).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    expect(withTurnPool({ unattended: false, outside: false }, CHAT).poolId).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  });

  it("a helper job has no model, and says why", () => {
    const chooser = createHelperModelChooser(helper, { scope: "search-ranking", label: "search ranking" });
    expect(chooser.choose()).toBeNull();
    expect(chooser.chooseChatFallback?.()).toBeNull();
    expect(chooser.noModelReason()).toBe(CHAT_ROW_UNREADABLE_POOL_REFUSAL);
    withHelperPoolScope(helper, () => {
      expect(effectiveTurnUseContext(undefined).poolId).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    });
  });

  it("the pool a caller names for a helper job still holds, and so does the one a side call's turn carries", () => {
    expect(resolveHelperPoolScope({ ...helper, poolId: LOCAL_POOL_ID }).poolId).toBe(LOCAL_POOL_ID);
    expect(withTurnPool({ unattended: false, outside: false }, CHAT, LOCAL_POOL_ID).poolId).toBe(LOCAL_POOL_ID);
  });
});

describe.each([
  ["on an ordinary store", () => {}],
  ["on a store whose older sessions.json was never imported", failImport],
])("a chat with an older row under another spelling of its key, %s", (_label, prepare) => {
  beforeEach(async () => {
    prepare();
    await writeRow({ sessionId: "s-older" });
    changeStoredRow("UPDATE sessions SET session_key = ? WHERE session_key = ?", OLDER_SPELLING, CHAT);
  });

  it("is read from it while it is the chat's only row", () => {
    expect(readSessionRowForSideWork(storePath(), OLDER_SPELLING)).toMatchObject({
      state: "read",
      row: { sessionId: "s-older" },
    });
  });

  it("has nothing paid while that only row is damaged", () => {
    changeStoredRow("UPDATE sessions SET data_json = ? WHERE session_key = ?", "[]", OLDER_SPELLING);
    expect(() => sideRunPool()).toThrow(CHAT_ROW_UNREADABLE_POOL_REFUSAL);
    expect(resolveTurnPoolIdOfSession({ sessionKey: CHAT })).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  });

  it("does not take it for the chat's own row that cannot be read", async () => {
    await writeRow(PICKED);
    damageRow();
    expect(SessionStore.get(storePath(), OLDER_SPELLING)?.sessionId).toBe("s-older");
    expect(() => sideRunPool(OLDER_SPELLING)).toThrow(CHAT_ROW_UNREADABLE_POOL_REFUSAL);
    expect(resolveTurnPoolIdOfSession({ sessionKey: OLDER_SPELLING })).toBe(UNREADABLE_ACCOUNT_POOL_ID);
  });
});
