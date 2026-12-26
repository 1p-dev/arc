import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * `sessions.create` on a key that already has a row, at the method's own
 * scope: it may not place that session under another lead (a parent is named
 * when a session is made), nor rename it or move it to another model, which is
 * `sessions.patch`'s at its scope; and its answer carries the row without the
 * record of its last turn, which is the runtime's own.
 */

const { sessionsHandlers } = await import("./sessions.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } = await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { SessionStore } = await import("../../config/sessions/session-store.js");
const { loadSessionEntry } = await import("../session-utils.js");

let env: ReturnType<typeof createA2aTestEnvironment>;

function createContext(): GatewayRequestContext {
  return {
    broadcastToConnIds: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string } };

async function create(params: Record<string, unknown>, scopes: string[] = ["operator.write"]): Promise<Answer> {
  let answer: Answer | undefined;
  await sessionsHandlers["sessions.create"]({
    params,
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method: "sessions.create" },
    client: { connect: { role: "operator", scopes } } as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  if (!answer) {
    throw new Error("sessions.create did not answer");
  }
  return answer;
}

const LEAD = "agent:main:aa:lead";
const OTHER_LEAD = "agent:main:aa:other-lead";
const CHAT = "agent:main:aa:chat";

beforeEach(() => {
  env = createA2aTestEnvironment("sessions-create-existing-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("sessions.create on a key that already has a row", () => {
  it("refuses to name a parent for it, and leaves it as it was", async () => {
    expect((await create({ key: LEAD, agentId: "main" })).ok).toBe(true);
    expect((await create({ key: OTHER_LEAD, agentId: "main" })).ok).toBe(true);
    expect((await create({ key: CHAT, agentId: "main", parentSessionKey: LEAD })).ok).toBe(true);
    const before = loadSessionEntry(CHAT).entry;

    const answer = await create({ key: CHAT, agentId: "main", parentSessionKey: OTHER_LEAD });

    expect(answer.ok).toBe(false);
    expect(answer.error?.message).toContain("parentSessionKey is only for a new session");
    expect(loadSessionEntry(CHAT).entry).toEqual(before);
    expect(loadSessionEntry(CHAT).entry?.parentSessionKey).toBe(LEAD);
  });

  it.each([
    ["a label", { label: "Renamed" }, "label is only for a new session"],
    ["a model", { model: "anthropic/claude-x" }, "model is only for a new session"],
    ["both", { label: "Renamed", model: "anthropic/claude-x" }, "label and model are only for a new session"],
  ])("refuses %s for it at its own scope, and leaves it as it was", async (_what, fields, message) => {
    expect((await create({ key: CHAT, agentId: "main", label: "First" })).ok).toBe(true);
    const before = loadSessionEntry(CHAT).entry;

    const answer = await create({ key: CHAT, agentId: "main", ...fields });

    expect(answer.ok).toBe(false);
    expect(answer.error?.message).toContain(message);
    expect(answer.error?.message).toContain("sessions.patch");
    expect(loadSessionEntry(CHAT).entry).toEqual(before);
    expect(loadSessionEntry(CHAT).entry?.label).toBe("First");
  });

  it("lets a caller holding sessions.patch's scope rename it here too", async () => {
    expect((await create({ key: CHAT, agentId: "main", label: "First" })).ok).toBe(true);

    const answer = await create({ key: CHAT, agentId: "main", label: "Renamed" }, ["operator.admin"]);

    expect(answer.ok).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.label).toBe("Renamed");
  });

  it("still names a session it makes, and still answers a create of one that exists with neither field", async () => {
    const made = await create({ key: CHAT, agentId: "main", label: "First" });
    expect(made.ok).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.label).toBe("First");

    // As the storage-cleanup panel does: an idempotent create before it sends.
    expect((await create({ key: CHAT, agentId: "main" })).ok).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.label).toBe("First");
  });

  it("still names the parent of a session it makes", async () => {
    expect((await create({ key: LEAD, agentId: "main" })).ok).toBe(true);

    const answer = await create({ key: CHAT, agentId: "main", parentSessionKey: LEAD });

    expect(answer.ok).toBe(true);
    expect(loadSessionEntry(CHAT).entry?.parentSessionKey).toBe(LEAD);
  });

  it("answers with the row less the record of its last turn", async () => {
    expect((await create({ key: CHAT, agentId: "main" })).ok).toBe(true);
    const { storePath, entry } = loadSessionEntry(CHAT);
    const sessionId = entry?.sessionId ?? "";
    await SessionStore.update(storePath, CHAT, async () => ({
      lastTurn: {
        sessionId,
        turn: { extraSystemPrompt: "the run's own" },
        request: { startedAt: 1, provider: "anthropic", model: "claude-x", promptTokens: 10 },
      },
    }));
    expect(loadSessionEntry(CHAT).entry?.lastTurn).toBeDefined();

    const answer = await create({ key: CHAT, agentId: "main" });

    expect(answer.ok).toBe(true);
    expect(answer.payload?.entry).toMatchObject({ sessionId });
    expect(answer.payload?.entry).not.toHaveProperty("lastTurn");
  });

  it("stamps messageOrigin=api on a new dashboard chat created by a non-owner app, leaving operator chats unstamped", async () => {
    const appKey = "agent:main:dashboard:non-owner-app-chat";
    let appAnswer: Answer | undefined;
    await sessionsHandlers["sessions.create"]({
      params: { key: appKey, agentId: "main" },
      respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
        appAnswer = { ok, payload, error };
      }) as never,
      req: { type: "req", id: "2", method: "sessions.create" },
      client: {
        connect: { role: "operator", scopes: ["operator.write"] },
        internal: { app: { source: "workspace", name: "app-non-owner", mintedByOwner: false } },
      } as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(appAnswer?.ok).toBe(true);
    expect(loadSessionEntry(appKey).entry?.messageOrigin).toBe("api");

    const opKey = "agent:main:dashboard:operator-own-chat";
    expect((await create({ key: opKey, agentId: "main" }, ["operator.admin", "operator.write"])).ok).toBe(true);
    expect(loadSessionEntry(opKey).entry?.messageOrigin).toBeUndefined();

    const writeOnlyKey = "agent:main:dashboard:write-only-device-chat";
    let writeOnlyAnswer: Answer | undefined;
    await sessionsHandlers["sessions.create"]({
      params: { key: writeOnlyKey, agentId: "main" },
      respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
        writeOnlyAnswer = { ok, payload, error };
      }) as never,
      req: { type: "req", id: "3", method: "sessions.create" },
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.read", "operator.write"],
          client: { id: "player-one-control-ui", mode: "webchat", version: "1", platform: "web" },
        },
      } as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    expect(writeOnlyAnswer?.ok).toBe(true);
    expect(loadSessionEntry(writeOnlyKey).entry?.messageOrigin).toBe("api");
  });
});
