/** A chat's stored row that can't be parsed is never written over by an ordinary write. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { DamagedSessionRowError } from "./damaged-row.js";
import { SessionStore } from "./session-store.js";
import { closeSessionsDb, dbListQuarantinedSessionRowsPage, setSessionsDbPathForTests } from "./sessions-db.js";
import { recordSessionMetaFromInbound, saveSessionStore, updateLastRoute, updateSessionStoreKeys } from "./store.js";
import type { SessionEntry } from "./types.js";

const CHAT = "agent:main:telegram:direct:1";
const CHAT_MIXED = "agent:main:Telegram:Direct:1";
const OTHER = "agent:main:other";
const entry = (sessionId: string): SessionEntry => ({ sessionId, updatedAt: 1 }) as SessionEntry;

describe("a damaged chat row", () => {
  let root = "";
  let storePath = "";
  let databasePath = "";

  function damageRow(sessionKey = CHAT, payload = "[]"): void {
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    const { changes } = database
      .prepare("UPDATE sessions SET data_json = ? WHERE session_key = ?")
      .run(payload, sessionKey);
    database.close();
    expect(Number(changes)).toBe(1);
  }

  function insertRawRow(sessionKey: string, payload: string, updatedAt = 1): void {
    closeSessionsDb();
    const { DatabaseSync } = requireNodeSqlite();
    const database = new DatabaseSync(databasePath);
    database
      .prepare(
        "INSERT OR REPLACE INTO sessions (agent_id, session_key, updated_at, data_json) VALUES ('main', ?, ?, ?)",
      )
      .run(sessionKey, updatedAt, payload);
    database.close();
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "damaged-row-"));
    databasePath = path.join(root, "sessions.db");
    setSessionsDbPathForTests(databasePath);
    const dir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
    await SessionStore.upsert(storePath, CHAT, { ...entry("s-chat"), poolId: "client-b", poolAssignedBy: "operator" });
    damageRow();
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ctx = { Provider: "telegram", Surface: "telegram", From: "telegram:1", To: "telegram:1", SessionKey: CHAT };

  it.each([
    ["a full write", () => SessionStore.upsert(storePath, CHAT, entry("s-new"))],
    ["a create-or-update", () => SessionStore.mutate(storePath, CHAT, () => entry("s-new"))],
    ["a default delete", () => SessionStore.delete(storePath, [CHAT])],
    [
      "a write of several keys",
      () =>
        updateSessionStoreKeys({
          storePath,
          caller: "test",
          sessionKeys: [CHAT, OTHER],
          mutate: (store) => {
            store[OTHER] = entry("s-other");
            store[CHAT] = entry("s-new");
          },
        }),
    ],
  ])("is not replaced or deleted by %s", async (_what, write) => {
    await expect(write()).rejects.toBeInstanceOf(DamagedSessionRowError);
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("corrupt");
    expect(SessionStore.getStrict(storePath, OTHER).state).toBe("missing");
  });

  it("is preserved in place by a whole-store write for other keys, and refused when targeted", async () => {
    await saveSessionStore(storePath, { [OTHER]: entry("s-other") });
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("corrupt");
    expect(SessionStore.get(storePath, OTHER)?.sessionId).toBe("s-other");

    await expect(saveSessionStore(storePath, { [CHAT]: entry("s-new") })).rejects.toBeInstanceOf(
      DamagedSessionRowError,
    );
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("corrupt");
  });

  it("is blocked when stored under a mixed-case spelling, and cleaned up on authorized replacement", async () => {
    await SessionStore.delete(storePath, [CHAT], { allowDamaged: true });
    insertRawRow(CHAT_MIXED, "[]");

    await expect(SessionStore.upsert(storePath, CHAT, entry("s-new"))).rejects.toBeInstanceOf(DamagedSessionRowError);
    expect(SessionStore.getStrict(storePath, CHAT_MIXED).state).toBe("corrupt");

    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: [CHAT, CHAT_MIXED],
      replaceDamagedRowKey: CHAT,
      replaceDamagedRowAliasKeys: [CHAT_MIXED],
      mutate: (store) => {
        store[CHAT] = entry("s-reset");
      },
    });
    expect(SessionStore.get(storePath, CHAT)?.sessionId).toBe("s-reset");
    // A lookup folds the key's case and would answer with the new row, so the stored spellings themselves are read.
    expect(SessionStore.keys(storePath)).toEqual([CHAT]);
  });

  it("is restored verbatim if commit throws after replacing a damaged row", async () => {
    await expect(
      updateSessionStoreKeys({
        storePath,
        caller: "test",
        sessionKeys: [CHAT],
        replaceDamagedRowKey: CHAT,
        mutate: (store) => {
          store[CHAT] = entry("s-new");
        },
        commit: () => {
          throw new Error("commit failed");
        },
      }),
    ).rejects.toThrow("commit failed");
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("corrupt");
  });

  it("is copied to sessions_quarantine before exact corrupt deletion", async () => {
    const strict = SessionStore.getStrict(storePath, CHAT);
    expect(strict.state).toBe("corrupt");
    if (strict.state !== "corrupt") {
      return;
    }
    const res = await SessionStore.deleteCorrupt(storePath, CHAT, {
      updatedAt: strict.updatedAt,
      identity: strict.identity,
    });
    expect(res).toBe("deleted");
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("missing");
    expect(dbListQuarantinedSessionRowsPage(0, 10).map((copy) => copy.dataText)).toEqual(["[]"]);
  });

  it("returns conflict on deleteIfSessionId when a damaged canonical row sits beside a healthy mixed-case row", async () => {
    insertRawRow(CHAT_MIXED, JSON.stringify(entry("s-legacy")));
    // Only the stored spelling reaches the healthy row; the canonical key alone finds nothing to delete.
    expect(await SessionStore.deleteIfSessionId(storePath, CHAT_MIXED, "s-legacy")).toBe("conflict");
    expect(await SessionStore.deleteIfSessionId(storePath, CHAT, "s-legacy")).toBe("missing");
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("corrupt");
    expect(SessionStore.keys(storePath).toSorted()).toEqual([CHAT_MIXED, CHAT].toSorted());
  });

  it("deletes healthy keys in a batch even when one has a damaged mixed-case leftover", async () => {
    await SessionStore.delete(storePath, [CHAT], { allowDamaged: true });
    await SessionStore.upsert(storePath, CHAT, entry("s-healthy"));
    await SessionStore.upsert(storePath, OTHER, entry("s-other"));
    insertRawRow(CHAT_MIXED, "[]");

    const removed = await SessionStore.delete(storePath, [CHAT, OTHER]);
    expect(removed).toBe(2);
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("missing");
    expect(SessionStore.getStrict(storePath, OTHER).state).toBe("missing");
    expect(SessionStore.getStrict(storePath, CHAT_MIXED).state).toBe("corrupt");
  });

  it.each([
    [
      "an incoming message's route",
      () => updateLastRoute({ storePath, sessionKey: CHAT, channel: "telegram", to: "telegram:1" }),
    ],
    ["an incoming message's details", () => recordSessionMetaFromInbound({ storePath, sessionKey: CHAT, ctx })],
  ])("is left alone by %s, which doesn't fail the message", async (_what, write) => {
    await expect(write()).resolves.toBeNull();
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("corrupt");
  });

  it("is kept as a copy each time something explicitly replaces or deletes it", async () => {
    const replace = () =>
      updateSessionStoreKeys({
        storePath,
        caller: "test",
        sessionKeys: [CHAT],
        replaceDamagedRowKey: CHAT,
        mutate: (store) => {
          store[CHAT] = entry("s-new");
        },
      });
    await replace();
    damageRow();
    await SessionStore.delete(storePath, [CHAT], { allowDamaged: true });

    const copies = dbListQuarantinedSessionRowsPage(0, 10);
    expect(copies.map((copy) => copy.dataText)).toEqual(["[]", "[]"]);
    expect(copies.every((copy) => copy.sessionKey.startsWith(`${CHAT}#`))).toBe(true);
    expect(SessionStore.getStrict(storePath, CHAT).state).toBe("missing");
  });

  it("is replaced only by the write that names it", async () => {
    await updateSessionStoreKeys({
      storePath,
      caller: "test",
      sessionKeys: [CHAT],
      replaceDamagedRowKey: CHAT,
      mutate: (store) => {
        store[CHAT] = entry("s-new");
      },
    });
    expect(SessionStore.get(storePath, CHAT)?.sessionId).toBe("s-new");
  });

  it("does not hold up the first write of a chat with no row", async () => {
    await SessionStore.upsert(storePath, OTHER, entry("s-other"));
    expect(SessionStore.get(storePath, OTHER)?.sessionId).toBe("s-other");
  });
});
