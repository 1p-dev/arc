import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOwnAgentName } from "../../agents/agent-name.js";
import type { AppConnectionMark } from "../../apps/app-credential.js";
import {
  APP_ANSWER_METHODS,
  APP_OPERATOR_PROJECT_METHODS,
  appMethodRefusal,
  appProjectScope,
  type AppProjectLookup,
} from "../../apps/permissions/index.js";
import { updateOwnQuestion } from "../../channels/operator/own-questions.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  dismissOperatorRequest,
  getOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../channels/operator/registry.js";
import { installOperatorChatBridge, type OperatorChatBridge } from "../../channels/operator/request-entries.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { appProjectLookup } from "../app-project-lookup.js";
import { projectScopeOf } from "../method-project-scope.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { operatorHandlers } from "./operator.js";
import type { GatewayClient } from "./types.js";

const CREATOR_CHAT = "agent:main:aa:s2-gate-creator";
const REPLY_TARGET_CHAT = "agent:main:aa:s2-gate-reply";
const PRETEND_CHAT = "agent:main:aa:s2-gate-pretend";
const REAL_PROJECT = "aaaaaaaa-0000-4000-8000-00000000000a";
const OTHER_PROJECT = "bbbbbbbb-0000-4000-8000-00000000000b";
const PRETEND_PROJECT = "pppppppp-0000-4000-8000-00000000000p";

type DeliveredTurn = Parameters<OperatorChatBridge["deliverTurn"]>[0];

let deliveredTurns: DeliveredTurn[];
let uninstallBridge: (() => void) | undefined;

function makeClient(overrides: Partial<GatewayClient> = {}): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        mode: "webchat",
        version: "1.0.0",
        platform: "web",
      },
    },
    ...overrides,
  } as GatewayClient;
}

const WEB_UI_CLIENT = makeClient();
const MOBILE_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: "ui", version: "1.0.0", platform: "ios" },
  },
} as Partial<GatewayClient>);
const CLI_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CLI, mode: "cli", version: "1.0.0", platform: "linux" },
  },
} as Partial<GatewayClient>);
const ARC_OWN_APP_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc",
      name: "arc-live",
      title: "Live arc",
      scopeProjectId: REAL_PROJECT,
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- test mark
      mintedByOwner: true,
    },
  },
} as Partial<GatewayClient>);
const NON_OWNER_APP_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
  },
  internal: {
    app: {
      source: "arc",
      name: "arc-live",
      title: "Live arc",
      scopeProjectId: REAL_PROJECT,
      credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- test mark
    },
  },
} as Partial<GatewayClient>);
const DOWNLOADED_APP_MARK = {
  source: "downloaded",
  name: "third-party-inbox",
  title: "Third party",
  scopeProjectId: REAL_PROJECT,
  credential: `appcred_${"d".repeat(32)}`, // secret-scan-ok -- test mark
} as unknown as AppConnectionMark;
const DOWNLOADED_APP_CLIENT = makeClient({
  internal: { app: DOWNLOADED_APP_MARK },
} as Partial<GatewayClient>);
const AGENT_TOOL_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
      mode: "backend",
      version: "1.0.0",
      platform: "linux",
    },
  },
} as Partial<GatewayClient>);
const LOOPBACK_BACKEND_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", version: "1.0.0", platform: "linux" },
  },
} as Partial<GatewayClient>);
const LOCAL_CAPABILITY_CLIENT = makeClient({
  internal: {
    localRuntimeCapability: { capabilityId: "cap-1", sessionKey: CREATOR_CHAT },
  },
} as Partial<GatewayClient>);
const MCP_API_KEY_CLIENT = makeClient({
  internal: {
    apiKeyCaller: {
      keyId: "key-1",
      contactId: "contact-harness",
      displayName: "Codex",
      scopes: ["operator.write"],
      allowedMethods: new Set([
        "operator.undoDismiss",
        "operator.markNoticesRead",
        "operator.inboxList",
        "operator.inboxListAll",
      ]),
    },
  },
} as unknown as Partial<GatewayClient>);
const PLATFORM_CALLER_CLIENT = makeClient({
  internal: {
    platformCaller: {
      actor: "control-plane",
      expiresAtMs: Date.now() + 60_000,
      checkMethod: () => true,
      end: () => {},
    },
  },
} as unknown as Partial<GatewayClient>);
const NODE_ROLE_CLIENT = makeClient({
  connect: {
    role: "node",
    scopes: ["operator.write"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
  },
} as Partial<GatewayClient>);

const ALLOWED_CLIENTS: Array<[string, GatewayClient]> = [
  ["Web UI", WEB_UI_CLIENT],
  ["Mobile operator client", MOBILE_CLIENT],
  ["Operator CLI", CLI_CLIENT],
  ["Arc's own app minted by owner", ARC_OWN_APP_CLIENT],
];

const REFUSED_WRITE_CLIENTS: Array<[string, GatewayClient | null | undefined]> = [
  ["agent tool", AGENT_TOOL_CLIENT],
  ["loopback gateway-client", LOOPBACK_BACKEND_CLIENT],
  ["local runtime capability", LOCAL_CAPABILITY_CLIENT],
  ["MCP API key", MCP_API_KEY_CLIENT],
  ["platform caller", PLATFORM_CALLER_CLIENT],
  ["non-owner app", NON_OWNER_APP_CLIENT],
  ["downloaded app", DOWNLOADED_APP_CLIENT],
  ["non-operator role", NODE_ROLE_CLIENT],
  ["missing client (null)", null],
  ["missing client (undefined)", undefined],
];

async function callRpc(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null | undefined,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let out = { ok: false, payload: {} as Record<string, unknown> };
  const handler = (operatorHandlers as Record<string, (...args: unknown[]) => Promise<void> | void>)[method];
  if (!handler) {
    return { ok: false, payload: { error: "method_not_found" } };
  }
  await handler({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      out = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  });
  return out;
}

function tagProject(requestId: string, projectId: string, pretend?: boolean) {
  const db = getOrchestrationDb();
  const row = getOperatorRequest(requestId)!;
  const tags = [...(row.tags ?? []), `project:${projectId}`];
  db.prepare("UPDATE operator_requests SET tags = ?, pretend = ? WHERE id = ?").run(
    JSON.stringify(tags),
    pretend ? 1 : null,
    requestId,
  );
  const ins = db.prepare("INSERT OR IGNORE INTO operator_request_tags (requestId, tag) VALUES (?, ?)");
  for (const tag of tags) {
    ins.run(requestId, tag);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-15T01:15:00.000Z"));
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(":memory:");
  closePlayerOneDb();
  setPlayerOneDbPathForTests(":memory:");
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  deliveredTurns = [];
  registerNotificationChannel(
    createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async (turn) => {
      deliveredTurns.push(turn);
      return { deliveryId: `del-${deliveredTurns.length}`, status: "queued" };
    },
    chatTitle: () => "Gate Test Chat",
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
});

describe("operator.undoDismiss caller gate", () => {
  it.each(ALLOWED_CLIENTS)("allows %s to undo a pending dismissal", async (_label, client) => {
    const asked = await askOperator({
      question: "Undo gate check?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    await dismissOperatorRequest({ requestId: asked.requestId, via: "in-app", undoWindowMs: 10_000 });
    const res = await callRpc("operator.undoDismiss", { requestId: asked.requestId }, client);
    expect(res.ok).toBe(true);
    expect(getOperatorRequest(asked.requestId)?.status).toBe("pending");
  });

  it.each(REFUSED_WRITE_CLIENTS)("refuses %s and leaves dismissal pending", async (_label, client) => {
    const asked = await askOperator({
      question: "Protected undo?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    await dismissOperatorRequest({ requestId: asked.requestId, via: "in-app", undoWindowMs: 10_000 });
    const res = await callRpc("operator.undoDismiss", { requestId: asked.requestId }, client);
    expect(res.ok).toBe(false);
    expect(res.payload.error).toBe("operator_only");
    expect(getOperatorRequest(asked.requestId)?.status).toBe("dismissed");
  });
});

describe("operator.markNoticesRead caller gate (extended to clear updatedMark)", () => {
  it.each(ALLOWED_CLIENTS)("allows %s to clear updatedMark on a revised entry", async (_label, client) => {
    const asked = await askOperator({
      question: "Updated entry?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    updateOwnQuestion({ requestId: asked.requestId, sessionKey: CREATOR_CHAT, question: "Revised?" });
    expect(getOperatorRequest(asked.requestId)?.updated).toBe(true);

    const res = await callRpc("operator.markNoticesRead", { requestIds: [asked.requestId] }, client);
    expect(res.ok).toBe(true);
    expect(res.payload).toEqual({ marked: 1 });
    expect(getOperatorRequest(asked.requestId)?.updated).toBeUndefined();
  });

  it.each(REFUSED_WRITE_CLIENTS)("refuses %s and leaves updatedMark intact", async (_label, client) => {
    const asked = await askOperator({
      question: "Keep updated mark?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    updateOwnQuestion({ requestId: asked.requestId, sessionKey: CREATOR_CHAT, question: "Revised?" });

    const res = await callRpc("operator.markNoticesRead", { requestIds: [asked.requestId] }, client);
    expect(res.ok).toBe(false);
    expect(res.payload.error).toBe("operator_only");
    expect(getOperatorRequest(asked.requestId)?.updated).toBe(true);
  });
});

describe("operator.inboxList & operator.inboxListAll scoping, pretend isolation, and downloaded-app refusal", () => {
  const lookup: AppProjectLookup = {
    projectOfSession: (key) => (key === PRETEND_CHAT ? PRETEND_PROJECT : REAL_PROJECT),
    canonicalSessionKey: (key) => key.trim().toLowerCase(),
    jobInProject: () => false,
    isProject: (id) => id === REAL_PROJECT || id === OTHER_PROJECT || id === PRETEND_PROJECT,
    isPretendProject: (id) => id === PRETEND_PROJECT,
    sessionOfRequest: appProjectLookup.sessionOfRequest,
  };

  it("operator.inboxList pins Live arc to its own project, excludes other projects & pretend rows, and operator.inboxListAll returns all non-pretend projects with projectId and projectName", async () => {
    const alphaProject = createProject({ name: "Alpha Ops" });
    const betaProject = createProject({ name: "Beta Lab" });
    const alphaChat = "agent:main:aa:s2-alpha-chat";
    const betaChat = "agent:main:aa:s2-beta-chat";
    setSessionProjectId(alphaChat, alphaProject.id);
    setSessionProjectId(betaChat, betaProject.id);

    const alphaLookup: AppProjectLookup = {
      ...lookup,
      projectOfSession: (key) =>
        key === PRETEND_CHAT ? PRETEND_PROJECT : key === betaChat ? betaProject.id : alphaProject.id,
      isProject: (id) => id === alphaProject.id || id === betaProject.id || id === PRETEND_PROJECT,
    };
    const alphaAppClient = makeClient({
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", version: "1.0.0", platform: "web" },
      },
      internal: {
        app: {
          source: "arc",
          name: "arc-live",
          title: "Live arc",
          scopeProjectId: alphaProject.id,
          credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- test mark
          mintedByOwner: true,
        },
      },
    } as Partial<GatewayClient>);

    const ownWaiting = await askOperator({
      question: "Real project waiting?",
      tagline: "Real tagline",
      priority: "high",
      source: { kind: "agent", agentId: "main", sessionKey: alphaChat },
    });

    const otherWaiting = await askOperator({
      question: "Other project waiting?",
      source: { kind: "agent", agentId: "main", sessionKey: betaChat },
    });

    const pretendInRealTag = await askOperator({
      question: "Pretend row must stay out of real lists!",
      source: { kind: "agent", agentId: "main", sessionKey: PRETEND_CHAT },
    });
    tagProject(pretendInRealTag.requestId, alphaProject.id, true);

    // 1. Project-scoped operator.inboxList pins projectId to Live arc's project
    const pinned = appProjectScope("operator.inboxList", { view: "waiting" }, alphaAppClient as never, alphaLookup, {
      project: alphaProject.id,
    });
    expect(pinned).toEqual({
      ok: true,
      project: alphaProject.id,
      params: { view: "waiting", projectId: alphaProject.id },
    });

    const listRes = await callRpc("operator.inboxList", pinned.ok ? pinned.params! : {}, alphaAppClient);
    expect(listRes.ok).toBe(true);
    const items = listRes.payload.requests as Array<Record<string, unknown>>;
    expect(items.map((r) => r.id)).toEqual([ownWaiting.requestId]);
    expect(items[0]).toMatchObject({
      tagline: "Real tagline",
      priority: "high",
      revision: 1,
      projectId: alphaProject.id,
      projectName: "Alpha Ops",
    });

    // 2. Instance-wide operator.inboxListAll is allowed for Live arc outside a pretend project
    expect(
      appProjectScope("operator.inboxListAll", { view: "waiting" }, alphaAppClient as never, alphaLookup, {
        project: alphaProject.id,
      }).ok,
    ).toBe(true);

    const allRes = await callRpc("operator.inboxListAll", { view: "waiting" }, alphaAppClient);
    expect(allRes.ok).toBe(true);
    const allItems = allRes.payload.requests as Array<Record<string, unknown>>;
    // Both real projects returned with projectId + projectName; pretend row NEVER returned
    expect(new Set(allItems.map((r) => r.id))).toEqual(new Set([ownWaiting.requestId, otherWaiting.requestId]));
    expect(allItems.find((r) => r.id === ownWaiting.requestId)).toMatchObject({
      projectId: alphaProject.id,
      projectName: "Alpha Ops",
    });
    expect(allItems.find((r) => r.id === otherWaiting.requestId)).toMatchObject({
      projectId: betaProject.id,
      projectName: "Beta Lab",
    });

    // 3. Pretend-project app is REFUSED operator.inboxListAll AND refused switching project on operator.inboxList
    const pretendApp = {
      internal: {
        app: {
          source: "arc",
          name: "arc-live",
          scopeProjectId: PRETEND_PROJECT,
          credential: `appcred_${"p".repeat(32)}`, // secret-scan-ok -- test mark
        } as AppConnectionMark,
      },
    };
    expect(
      appProjectScope("operator.inboxListAll", { view: "waiting" }, pretendApp, alphaLookup, {
        project: PRETEND_PROJECT,
      }).ok,
    ).toBe(false);
    expect(
      appProjectScope("operator.inboxList", { projectId: alphaProject.id }, pretendApp, alphaLookup, {
        project: PRETEND_PROJECT,
      }).ok,
    ).toBe(false);
    // Pretend-project app IS allowed operator.inboxList for its own pretend project
    expect(
      appProjectScope("operator.inboxList", { view: "waiting" }, pretendApp, alphaLookup, {
        project: PRETEND_PROJECT,
      }),
    ).toEqual({
      ok: true,
      project: PRETEND_PROJECT,
      params: { view: "waiting", projectId: PRETEND_PROJECT },
    });
    // Widening operator.inboxList with allProjects is refused
    expect(
      appProjectScope(
        "operator.inboxList",
        { projectId: alphaProject.id, allProjects: true },
        alphaAppClient as never,
        alphaLookup,
        { project: alphaProject.id },
      ).ok,
    ).toBe(false);
  });

  it("allows own apps at appMethodRefusal, registers downloaded-app refusals through the permissions index, and refuses unauthorized callers on both inboxList and inboxListAll", async () => {
    // Set-membership assertions via the public permissions index (behavioural
    // downloaded-app `appMethodRefusal` and `handleGatewayRequest` assertions
    // live in `apps/permissions/operator-inbox.downloaded.test.ts`,
    // `method-fence.downloaded.test.ts`, and `gate.downloaded.test.ts` because
    // `permissions.guard.test.ts` forbids mocking `apps/permissions/installation.js`
    // from outside `apps/permissions/`).
    expect(APP_OPERATOR_PROJECT_METHODS.has("operator.inboxList")).toBe(true);
    expect(projectScopeOf("operator.inboxListAll")?.scope).toBe("instance");
    expect(APP_ANSWER_METHODS.has("operator.undoDismiss")).toBe(true);
    expect(APP_ANSWER_METHODS.has("operator.markNoticesRead")).toBe(true);

    const ownAppMark = ARC_OWN_APP_CLIENT.internal!.app!;
    const live = { isLive: () => true };
    for (const method of [
      "operator.inboxList",
      "operator.inboxListAll",
      "operator.undoDismiss",
      "operator.markNoticesRead",
    ]) {
      expect(appMethodRefusal(method, ownAppMark, live), method).toBeNull();
    }

    for (const client of [
      NON_OWNER_APP_CLIENT,
      DOWNLOADED_APP_CLIENT,
      AGENT_TOOL_CLIENT,
      LOOPBACK_BACKEND_CLIENT,
      LOCAL_CAPABILITY_CLIENT,
      MCP_API_KEY_CLIENT,
      PLATFORM_CALLER_CLIENT,
      NODE_ROLE_CLIENT,
      null,
      undefined,
    ]) {
      const resSingle = await callRpc("operator.inboxList", { projectId: REAL_PROJECT, view: "waiting" }, client);
      expect(resSingle.ok).toBe(false);
      expect(resSingle.payload.error).toBe("operator_only");

      const resAll = await callRpc("operator.inboxListAll", { view: "waiting" }, client);
      expect(resAll.ok).toBe(false);
      expect(resAll.payload.error).toBe("operator_only");
    }
  });

  it("pretend fence blocks undoDismiss and markNoticesRead when any request reaches outside the pretend project", async () => {
    const pretendRowWithRealReplyTo = await askOperator({
      question: "Cross-project pretend trap",
      source: { kind: "agent", agentId: "main", sessionKey: PRETEND_CHAT },
      replyTo: REPLY_TARGET_CHAT,
    });
    const purePretendRow = await askOperator({
      question: "Pure pretend",
      source: { kind: "agent", agentId: "main", sessionKey: PRETEND_CHAT },
    });
    const pretendApp = {
      internal: {
        app: {
          source: "arc",
          name: "arc-live",
          scopeProjectId: PRETEND_PROJECT,
          credential: `appcred_${"c".repeat(32)}`, // secret-scan-ok -- test mark
        } as AppConnectionMark,
      },
    };
    expect(
      appProjectScope("operator.undoDismiss", { requestId: pretendRowWithRealReplyTo.requestId }, pretendApp, lookup, {
        project: PRETEND_PROJECT,
      }).ok,
    ).toBe(false);
    expect(
      appProjectScope("operator.undoDismiss", { requestId: purePretendRow.requestId }, pretendApp, lookup, {
        project: PRETEND_PROJECT,
      }).ok,
    ).toBe(true);
    // markNoticesRead with a mixed array containing one cross-project entry fails closed
    expect(
      appProjectScope(
        "operator.markNoticesRead",
        { requestIds: [purePretendRow.requestId, pretendRowWithRealReplyTo.requestId] },
        pretendApp,
        lookup,
        { project: PRETEND_PROJECT },
      ).ok,
    ).toBe(false);
    // markNoticesRead with only pure pretend entries succeeds
    expect(
      appProjectScope("operator.markNoticesRead", { requestIds: [purePretendRow.requestId] }, pretendApp, lookup, {
        project: PRETEND_PROJECT,
      }).ok,
    ).toBe(true);
  });
});

describe("inbox rows name the asking agent, as the entry's header does", () => {
  it("puts the agent's own name on an agent row's source in the list and the thread, never the chat's title", async () => {
    const asked = await askOperator({
      question: "Which agent asked?",
      source: { kind: "agent", agentId: "main", sessionKey: CREATOR_CHAT },
    });
    const unnamed = await askOperator({
      question: "An agent with no name?",
      source: { kind: "agent", agentId: "helper-zz", sessionKey: "agent:helper-zz:aa:s2-gate-helper" },
    });
    const expected = resolveOwnAgentName({}, "main") ?? "main";

    const list = await callRpc("operator.inboxListAll", { view: "waiting" }, WEB_UI_CLIENT);
    expect(list.ok).toBe(true);
    const rows = list.payload.requests as Array<{ id: string; source: Record<string, unknown> }>;
    const row = rows.find((r) => r.id === asked.requestId);
    expect(row?.source).toMatchObject({ kind: "agent", agentId: "main", agentName: expected });
    expect(row?.source.agentName).not.toBe("Gate Test Chat");
    expect(rows.find((r) => r.id === unnamed.requestId)?.source.agentName).toBe(
      resolveOwnAgentName({}, "helper-zz") ?? "helper-zz",
    );

    const thread = await callRpc("operator.inboxThreadAll", { id: asked.requestId }, WEB_UI_CLIENT);
    expect(thread.ok).toBe(true);
    expect((thread.payload.request as { source: Record<string, unknown> }).source.agentName).toBe(expected);
    // The stored row is unchanged: the name is read, never written.
    const stored = getOperatorRequest(asked.requestId);
    expect(stored).toBeDefined();
    expect((stored!.source as Record<string, unknown>).agentName).toBeUndefined();
  });
});
