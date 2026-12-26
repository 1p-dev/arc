import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * `sessions.create` files the new chat under a project before its first
 * message, through the one path a new chat is filed by
 * (`assignInitialSessionProject`). A coding harness's `chat_start` uses it
 * (private-repo/1p/plans/easy-mcp/PLAN.md, Tools), so the chat appears in Player One under its
 * project and its first turn already runs in that project's context.
 *
 * Real session, catalogue and project stores; `chat.send` is doubled so the
 * case can see what the chat was filed under when its first message went.
 */

const sent = vi.hoisted(() => ({ calls: [] as Array<{ sessionKey: string; projectAtSend: string | undefined }> }));

vi.mock("./chat.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./chat.js")>();
  const { getSessionProjectId } = await import("../../projects/store.js");
  return {
    ...original,
    chatHandlers: {
      ...original.chatHandlers,
      "chat.send": async ({
        params,
        respond,
      }: {
        params: { sessionKey: string };
        respond: (ok: boolean, payload?: unknown) => void;
      }) => {
        sent.calls.push({ sessionKey: params.sessionKey, projectAtSend: getSessionProjectId(params.sessionKey) });
        respond(true, { status: "started", runId: "run-1" });
      },
    },
  };
});

const { sessionsHandlers } = await import("./sessions.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { closeChatCatalogDbForTests, getChat, setChatCatalogDbPathForTests } =
  await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { sessionIndexGetSessionId } = await import("../../chat-catalog/session-index.js");
const { createProject, getSessionProjectId } = await import("../../projects/store.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { trashHandlers } = await import("./trash.js");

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

async function create(params: Record<string, unknown>): Promise<Answer> {
  let answer: Answer | undefined;
  await sessionsHandlers["sessions.create"]({
    params,
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method: "sessions.create" },
    client: { connect: { role: "operator", scopes: ["operator.write"] } } as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  if (!answer) {
    throw new Error("sessions.create did not answer");
  }
  return answer;
}

beforeEach(() => {
  env = createA2aTestEnvironment("sessions-create-project-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "research" }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  sent.calls = [];
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("sessions.create with a project", () => {
  it("files the chat under the project before its first message", async () => {
    const project = createProject({ name: "Pricing" });
    const key = "agent:research:aa:harness-start";

    const answer = await create({ key, agentId: "research", message: "what did we decide?", projectId: project.id });

    expect(answer).toMatchObject({ ok: true, payload: { key } });
    expect(getSessionProjectId(key)).toBe(project.id);
    expect(sent.calls).toEqual([{ sessionKey: key, projectAtSend: project.id }]);
  });

  it("names the chat's session id in its catalogue row, so it can go to Trash by its key before any turn", async () => {
    const project = createProject({ name: "Pricing" });
    const key = "agent:research:aa:harness-unsent";

    const answer = await create({ key, agentId: "research", projectId: project.id });

    expect(answer.ok).toBe(true);
    const sessionId = loadSessionEntry(key).entry?.sessionId;
    expect(sessionId).toBeTruthy();
    expect(sessionIndexGetSessionId(key)).toBe(sessionId);

    let moved: { ok: boolean; payload?: unknown } | undefined;
    await trashHandlers["trash.move"]({
      params: { type: "chat", key },
      respond: (ok: boolean, payload?: unknown) => {
        moved = { ok, payload };
      },
    } as never);
    expect(moved).toMatchObject({ ok: true, payload: { moved: true, sessionKeys: [key] } });
  });

  it("refuses an unknown project before it makes anything", async () => {
    const key = "agent:research:aa:harness-nowhere";

    const answer = await create({ key, agentId: "research", message: "hello", projectId: "proj_nobody" });

    expect(answer.ok).toBe(false);
    expect(answer.error?.message).toContain("unknown project");
    expect(loadSessionEntry(key).entry).toBeUndefined();
    expect(getChat(key)).toBeNull();
    expect(sent.calls).toEqual([]);
  });

  it("files nothing when no project is named", async () => {
    const key = "agent:research:aa:harness-plain";
    const before = getSessionProjectId(key);

    const answer = await create({ key, agentId: "research" });

    expect(answer.ok).toBe(true);
    expect(getSessionProjectId(key)).toBe(before);
  });
});
