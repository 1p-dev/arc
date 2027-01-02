/** The account a turn is on, written to the real session store and read back as the next turn reads it. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSessionEntry, upsertSessionStoreEntry } from "../../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { readChatAccountAt, recordKeptAccount } from "./keep-account.js";
import type { RunEmbeddedPiAgentParams } from "./params.js";

const ONE = "google-antigravity";
const FREE = "anthropic";
const sessionKey = "agent:main:chat:one";

describe("the account a turn is on", () => {
  let dir = "";
  let storePath = "";

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "keep-account-"));
    storePath = path.join(dir, "sessions.json");
    setSessionsDbPathForTests(path.join(dir, "sessions.db"));
    await save({ sessionId: "s-1", updatedAt: 1 });
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const save = (entry: SessionEntry) => upsertSessionStoreEntry({ storePath, sessionKey, entry });
  const chat = () => ({ config: { session: { store: storePath } }, sessionKey, agentId: "main" });
  const record = (provider: string, ref: string, more: Partial<RunEmbeddedPiAgentParams> = {}) =>
    recordKeptAccount({ ...chat(), sessionId: "s-1", prompt: "hi", ...more } as RunEmbeddedPiAgentParams, {
      provider,
      profileId: `${provider}:${ref}`,
    });
  const kept = () => readChatAccountAt(chat())(ONE);

  it("is on the chat's row for its next turn, and changes when the turn moves", async () => {
    await record(ONE, "a1");
    expect(kept()).toBe(`${ONE}:a1`);
    await record(ONE, "a2");
    expect(kept()).toBe(`${ONE}:a2`);
  });

  it("stays when a run saves the older copy of the row it holds", async () => {
    const older = { ...getSessionEntry(storePath, sessionKey) } as SessionEntry;
    await record(ONE, "a1");
    await save({ ...older, label: "renamed" });
    expect(getSessionEntry(storePath, sessionKey)?.label).toBe("renamed");
    expect(kept()).toBe(`${ONE}:a1`);
  });

  it("is not recorded where the provider allows moves, nor for a run with its own model or another transcript", async () => {
    await record(FREE, "a1");
    await record(ONE, "a1", { keepSessionAccount: true });
    await record(ONE, "a1", { sessionId: "s-0" });
    expect(getSessionEntry(storePath, sessionKey)).not.toHaveProperty("keptAccounts");
  });
});
