/** The accounts' part over real stores: a chat's row, its route and the accounts, down to the words. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import {
  closeRoutingStore,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { readAccountPart } from "./account-part.js";

useFixtureCatalogue();

const CHAT = "agent:nova:aa:invoices";
const alpha = {
  id: "alpha",
  name: "Alpha",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096,
};
const provider = { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [alpha] };
const cfg = {
  agents: { list: [{ id: "nova" }] },
  channels: { telegram: { botToken: "123:fixture" } },
  models: { providers: { "fx-plan": provider } },
} as unknown as PlayerOneConfig;

describe("readAccountPart", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "payer-accounts-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", path.join(root, "agent"));
    fs.mkdirSync(path.join(root, "agent"), { recursive: true });
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    upsertProvider({ id: "fx-plan", type: "openai-compatible", enabled: true, discovery: false }, "operator");
    const account = (displayName: string) => ({
      type: "api_key" as const,
      provider: "fx-plan",
      key: `key-${displayName}`,
      metadata: { displayName },
    });
    const profiles = { "fx-plan:key": account("Company key"), "fx-plan:work": account("Work plan") };
    saveAuthProfileStore({ version: 1, profiles }, path.join(root, "agent"));
    clearRuntimeAuthProfileStoreSnapshots();
    const accountOrder = ["fx-plan:key", "fx-plan:work"];
    const strategy = { kind: "inherit" as const };
    writeAccountPool({ id: "default", name: "Default Pool", isDefault: true, accountOrder, strategy });
    writeRoutingTable({ default: { models: ["fx-plan/alpha@fx-plan:key"] } });
    flushRouterCaches();
  });

  afterEach(() => {
    closeSessionsDb();
    closeProvidersStore();
    closeRoutingStore();
    closePlayerOneDb();
    setSessionsDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function textFor(entry: Partial<SessionEntry>): Promise<string> {
    const base = { sessionId: "s-1", updatedAt: 1, displayName: "Invoices", authProfileOverride: "fx-plan:work" };
    await SessionStore.upsert(resolveStorePath(undefined, { agentId: "nova" }), CHAT, { ...base, ...entry });
    const db = getPlayerOneDb();
    db.prepare("DELETE FROM session_index WHERE sessionKey = ?").run(CHAT);
    const at = "2026-12-01T10:00:00.000Z";
    db.prepare("INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt) VALUES (?, 'nova', ?, ?)").run(
      CHAT,
      at,
      at,
    );
    return (await readAccountPart({ cfg, updatedOn: "28 Dec 2026" }))?.context ?? "";
  }

  it("names the chat, both accounts by name, and a command with the account's id", async () => {
    const text = await textFor({ authProfileOverrideSource: "user" });
    expect(text).toContain(
      "Chat **Invoices**: since the update on 28 Dec 2026, **Work plan**, the account saved for this chat, pays for its messages",
    );
    expect(text).toContain(
      "and for side questions (`/btw`). Before, **Company key**, the account your default model names",
    );
    expect(text).toContain("`/model fx-plan/alpha@fx-plan:key`");
  });

  it("says that the account Arc placed pays where the default's account did", async () => {
    const text = await textFor({ authProfileOverrideSource: "auto" });
    expect(text).toContain(
      "Chat **Invoices**: since the update on 28 Dec 2026, **Work plan**, the account this chat is on, pays for its messages from the web app and for side questions (`/btw`). Before, **Company key**, the account your routing names, paid.",
    );
  });

  it("leaves out a chat with a model of its own", async () => {
    const pinned = { providerOverride: "fx-plan", modelOverride: "alpha", authProfileOverrideSource: "user" as const };
    expect(await textFor(pinned)).not.toContain("Invoices");
  });

  it("writes a chat's name as plain words", async () => {
    const displayName = "[Pay](https://example.com) **now** www.example.com me@example.com https&colon;//example.com";
    const text = await textFor({ authProfileOverrideSource: "user", displayName });
    expect(text).toContain("Chat **Pay https: example.com now www example.com me at example.com https colon;//exam");
    expect(text).not.toMatch(/https?:\/\/|www\.|me@/);
  });

  it("names the pool's routing where its own profile names the account", async () => {
    writeRoutingTable({
      default: { models: ["fx-plan/alpha"] },
      lists: { own: { models: ["fx-plan/alpha@fx-plan:key"] } },
    });
    const accountOrder = ["fx-plan:key", "fx-plan:work"];
    const strategy = { kind: "profile" as const, profileId: "own" };
    writeAccountPool({ id: "default", name: "Default Pool", isDefault: true, accountOrder, strategy });
    flushRouterCaches();
    const text = await textFor({ authProfileOverrideSource: "user" });
    expect(text).toContain("Before, **Company key**, the account your pool's routing names");
  });

  it("names the chat's own routing where that alone names the account", async () => {
    writeRoutingTable({ default: { models: ["fx-plan/alpha"] } });
    flushRouterCaches();
    await setSessionRoute(CHAT, { models: ["fx-plan/alpha@fx-plan:key"] }, "operator");
    const text = await textFor({ authProfileOverrideSource: "user" });
    expect(text).toContain("Before, **Company key**, the account this chat's own routing names");
  });

  const FOR_CLAUDE = "fx-plan/alpha@fx-plan:key[harness=claude]";
  const FOR_ARC = "fx-plan/alpha@fx-plan:work";

  it("tells of a default whose entry for a coding harness Arc leaves out, and names nobody who paid before", async () => {
    writeRoutingTable({ default: { models: [FOR_CLAUDE, FOR_ARC] } });
    flushRouterCaches();
    const entry = await readAccountPart({ cfg, updatedOn: "28 Dec 2026" });
    expect(entry?.question).toBe("An update changed how Arc reads a model list and what happens at an account's limit");
    expect(entry?.context).toContain(
      "Your default model list has an entry set to run on a coding harness: `fx-plan/alpha` on **Company key** for Claude Code. Since the update on 28 Dec 2026, chats and jobs that follow the list on Arc leave it out, so another account may pay than before.",
    );
    expect(entry?.context).not.toContain("Before, ");
    for (const authProfileOverrideSource of ["auto", "user"] as const) {
      expect(await textFor({ authProfileOverrideSource, authProfileOverride: "fx-plan:key" })).not.toContain(
        "Invoices",
      );
    }
  });

  it("gives no name or step to an account that is gone", async () => {
    writeRoutingTable({ default: { models: ["fx-plan/alpha@fx-plan:old[harness=claude]", FOR_ARC] } });
    flushRouterCaches();
    const text = (await readAccountPart({ cfg, updatedOn: "28 Dec 2026" }))?.context;
    expect(text).toContain("`fx-plan/alpha` on **an account Arc doesn't have** for Claude Code.");
    expect(text).not.toContain("/model");
  });

  it("still names who paid before for a chat where the entry stands behind Arc's first", async () => {
    writeRoutingTable({
      default: { models: ["fx-plan/alpha@fx-plan:key", "fx-plan/alpha@fx-plan:work[harness=claude]"] },
    });
    flushRouterCaches();
    const text = await textFor({ authProfileOverrideSource: "auto" });
    expect(text).toContain("Before, **Company key**, the account your routing names, paid.");
    expect(text).toContain("no longer go on to it when a model ahead can't answer");
  });

  it("tells of an Auto pick's list and of a chat's own routing by the chat's name", async () => {
    writeRoutingTable({ default: { auto: true, models: [FOR_ARC, FOR_CLAUDE] } });
    flushRouterCaches();
    await setSessionRoute(CHAT, { models: [FOR_CLAUDE, FOR_ARC] }, "operator");
    const text = await textFor({ authProfileOverride: undefined });
    expect(text).toContain(
      "Since the update on 28 Dec 2026, Auto pick on Arc leaves it out, so another account may pay than before.",
    );
    expect(text).toContain(
      "Chat **Invoices**: its own routing has an entry set to run on a coding harness: `fx-plan/alpha` on **Company key** for Claude Code. Since the update on 28 Dec 2026, this chat leaves it out",
    );
  });

  it("names an agent whose chats can't be read, beside what could be", async () => {
    const storePath = resolveStorePath(undefined, { agentId: "nova" });
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, "{broken");
    const at = "2026-12-01T10:00:00.000Z";
    getPlayerOneDb()
      .prepare("INSERT INTO session_index (sessionKey, agentId, createdAt, updatedAt) VALUES (?, 'nova', ?, ?)")
      .run(CHAT, at, at);
    const entry = await readAccountPart({ cfg, updatedOn: "28 Dec 2026" });
    expect(entry?.question).toBe("An update changed who pays");
    expect(entry?.context).toContain(
      "Where your routing names an account for a channel (Company key), new chats there in that account's pool start on it.",
    );
    expect(entry?.context).toContain("- Agent **nova**: chat store couldn't be read.");
  });
});
