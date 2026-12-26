/**
 * The memory file's name is paid from the pool the chat itself pays from, or isn't asked for.
 *
 * The pool rule, the projects, the pools and the router are real; only the model run is a double that records what it
 * was asked to pay from.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../test/helpers/models.js";

const runEmbeddedPiAgent = vi.hoisted(() => vi.fn());
vi.mock("../agents/pi-embedded.js", () => ({ runEmbeddedPiAgent }));

/** The config the session lookup reads, when a test sets one. */
const lookup = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return { ...actual, loadConfig: () => (lookup.config as PlayerOneConfig | undefined) ?? actual.loadConfig() };
});

import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import {
  type InheritedOperatorPoolProof,
  setInheritedOperatorPoolProver,
} from "../agents/routing/session-pool-rule.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { generateSlugViaLLM } from "./llm-slug-generator.js";

useFixtureCatalogue();

const PARENT = "agent:main:aa:parent";
const CHILD = "agent:main:subagent:child";
/** The pool the child inherited. Its project allows only `PROJECT_POOL`. */
const CHAT_POOL = { id: "client-b", provider: "player-one-fixture-plan", model: "plan-default" };
const PROJECT_POOL = { id: "studio", provider: "fx-studio", model: "alpha" };
const POOLS = [CHAT_POOL, PROJECT_POOL];

const cfg = {
  models: {
    providers: Object.fromEntries(
      POOLS.map(({ provider, model }) => [
        provider,
        {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          models: [
            {
              id: model,
              name: model,
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4096,
            },
          ],
        },
      ]),
    ),
  },
} as unknown as PlayerOneConfig;

/** The child's row as stored, naming the chat that started it. */
const row = {
  sessionId: "s-child",
  updatedAt: 1,
  spawnedBy: PARENT,
  poolId: CHAT_POOL.id,
  poolAssignedBy: "inherited",
} as SessionEntry;

/** What reading the parent says about the child's pool; a row that names no parent proves nothing. */
function parentReads(proof: InheritedOperatorPoolProof): void {
  setInheritedOperatorPoolProver({
    prove: (child) => (child.spawnedBy === PARENT ? proof : { kind: "unproven", cause: "no_parent" }),
  });
}

const nameMemoryFile = () =>
  generateSlugViaLLM({ sessionContent: "user: hello", cfg, agentId: "main", sessionKey: CHILD, sessionRow: row });

describe("the memory file name's pool", () => {
  let root = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "slug-pool-"));
    vi.stubEnv("PLAYER_ONE_STATE_DIR", root);
    vi.stubEnv("PLAYER_ONE_AGENT_DIR", path.join(root, "agent"));
    fs.mkdirSync(path.join(root, "agent"), { recursive: true });
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    for (const { id, provider } of POOLS) {
      upsertProvider({ id: provider, type: "openai-compatible", enabled: true, discovery: false }, "operator");
      writeAccountPool({
        id,
        name: id,
        isDefault: false,
        accountOrder: [`${provider}:acct`],
        strategy: { kind: "inherit" },
      });
    }
    saveAuthProfileStore(
      {
        version: 1,
        profiles: Object.fromEntries(
          POOLS.map(({ provider }) => [`${provider}:acct`, { type: "api_key" as const, provider, key: "test-key" }]), // secret-scan-ok: inert fixture
        ),
      },
      path.join(root, "agent"),
    );
    clearRuntimeAuthProfileStoreSnapshots();
    writeRoutingTable({ default: { models: POOLS.map(({ provider, model }) => `${provider}/${model}`) }, rules: [] });
    const project = createProject({
      name: "Studio",
      defaultPoolId: PROJECT_POOL.id,
      allowedPools: [PROJECT_POOL.id],
    });
    setSessionProjectId(CHILD, project.id);
    flushRouterCaches();
    runEmbeddedPiAgent.mockReset().mockResolvedValue({ payloads: [{ text: "vendor-pitch" }] });
  });

  afterEach(() => {
    setInheritedOperatorPoolProver(undefined);
    lookup.config = undefined;
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    vi.unstubAllEnvs();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("asks no model, and no other pool pays, when the chat that started this one can't be read", async () => {
    parentReads({ kind: "unreadable" });

    await expect(nameMemoryFile()).resolves.toBeNull();

    expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
  });

  it("pays from the inherited pool when the operator picked it, and from the project's when nobody did", async () => {
    parentReads({ kind: "proven" });
    await expect(nameMemoryFile()).resolves.toBe("vendor-pitch");
    expect(runEmbeddedPiAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({ poolId: CHAT_POOL.id, provider: CHAT_POOL.provider }),
    );

    parentReads({ kind: "not_operator" });
    await expect(nameMemoryFile()).resolves.toBe("vendor-pitch");
    expect(runEmbeddedPiAgent).toHaveBeenLastCalledWith(
      expect.objectContaining({ poolId: PROJECT_POOL.id, provider: PROJECT_POOL.provider }),
    );
  });

  describe("with an older row under another spelling of the chat's key", () => {
    /** The main chat's key is `work`; `main` is the older spelling the lookup also accepts. */
    const CHAT = "agent:main:work";
    const OLDER = "agent:main:main";
    let store = "";
    let chatCfg: PlayerOneConfig;

    beforeEach(() => {
      const dir = path.join(root, "agents", "main", "sessions");
      fs.mkdirSync(dir, { recursive: true });
      store = path.join(dir, "sessions.json");
      chatCfg = { ...cfg, session: { store, mainKey: "work" } } as PlayerOneConfig;
      lookup.config = chatCfg;
      setSessionProjectId(CHAT, createProject({ name: "Work", defaultPoolId: PROJECT_POOL.id }).id);
    });

    const saveRow = (key: string, sessionId: string, pool: Partial<SessionEntry> = {}) =>
      SessionStore.upsert(store, key, { sessionId, updatedAt: 1, ...pool } as SessionEntry);

    const damageChatRow = () => {
      closeSessionsDb();
      const { DatabaseSync } = requireNodeSqlite();
      const database = new DatabaseSync(path.join(root, "sessions.db"));
      const { changes } = database.prepare("UPDATE sessions SET data_json = ? WHERE session_key = ?").run("[]", CHAT);
      database.close();
      expect(Number(changes)).toBe(1);
    };

    const nameFrom = (sessionRow: SessionEntry | undefined) =>
      generateSlugViaLLM({
        sessionContent: "user: hello",
        cfg: chatCfg,
        agentId: "main",
        sessionKey: CHAT,
        sessionRow,
      });

    const pickedPool = { poolId: CHAT_POOL.id, poolAssignedBy: "operator" as const };

    it.each([
      { older: "names no pool", pool: {} },
      { older: "names a pool", pool: pickedPool },
    ])("asks no model when the chat's row is damaged and the older row $older", async ({ pool }) => {
      await saveRow(OLDER, "s-older", pool);
      await saveRow(CHAT, "s-chat");
      damageChatRow();
      const { entry } = loadSessionEntry(CHAT);
      expect(entry?.sessionId).toBe("s-older");

      await expect(nameFrom(entry)).resolves.toBeNull();

      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
    });

    it("asks no model when the chat's row names another pool than the row handed on", async () => {
      await saveRow(CHAT, "s-chat", { poolId: PROJECT_POOL.id, poolAssignedBy: "operator" });

      await expect(nameFrom({ sessionId: "s-older", updatedAt: 1, ...pickedPool } as SessionEntry)).resolves.toBeNull();

      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
    });

    it("pays from the chat's own pool while its row reads, however the pool id is cased", async () => {
      await saveRow(OLDER, "s-older");
      await saveRow(CHAT, "s-chat", pickedPool);
      const { entry } = loadSessionEntry(CHAT);
      expect(entry?.sessionId).toBe("s-chat");

      await expect(nameFrom({ ...entry, poolId: "Client-B" } as SessionEntry)).resolves.toBe("vendor-pitch");

      expect(runEmbeddedPiAgent).toHaveBeenLastCalledWith(expect.objectContaining({ poolId: CHAT_POOL.id }));
    });

    it("pays from the older row's pool when it is the chat's only row", async () => {
      await saveRow(OLDER, "s-older", pickedPool);
      const { entry } = loadSessionEntry(CHAT);
      expect(entry?.sessionId).toBe("s-older");

      await expect(nameFrom(entry)).resolves.toBe("vendor-pitch");

      expect(runEmbeddedPiAgent).toHaveBeenLastCalledWith(expect.objectContaining({ poolId: CHAT_POOL.id }));
    });
  });
});
