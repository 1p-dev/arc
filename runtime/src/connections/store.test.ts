import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ConnectionOAuthIntentStore } from "./store.js";
import type { ConnectionOAuthIntent } from "./types.js";

describe("connection OAuth intents in the database", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "connection-intents-"));
    setPlayerOneDbPathForTests(path.join(root, "player-one.db"));
  });

  afterEach(() => {
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const intent = (scopes: string[]): ConnectionOAuthIntent => ({
    id: "state-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    adapter: "dropbox",
    sessionKey: "connections:page",
    agentId: "main",
    credentialItemId: "item-1",
    options: { clientId: "app-key" },
    scopes,
    callbackUrl: "https://tenant.example.test/oauth/dropbox/callback",
    status: "pending",
    expiresAt: 2_000,
    createdAt: 1_000,
    updatedAt: 1_000,
  });

  it("reads back an intent that asked for no scopes, as Dropbox's does", () => {
    const store = new ConnectionOAuthIntentStore();
    store.create(intent([]));
    expect(store.get("dropbox", "state-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toMatchObject({
      scopes: [],
      status: "pending",
    });
  });

  it("still reads back one with scopes as it was", () => {
    const store = new ConnectionOAuthIntentStore();
    store.create(intent(["files.content.read", "account_info.read"]));
    expect(store.get("dropbox", "state-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")?.scopes).toEqual([
      "files.content.read",
      "account_info.read",
    ]);
  });
});
