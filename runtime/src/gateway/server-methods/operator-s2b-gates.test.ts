import { createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionInputQueueStore } from "../../agents/session-input/store.js";
import { createAppCredentialStore, type AppConnectionMark } from "../../apps/app-credential.js";
import { APP_OUTSIDE_PROJECT_CODE, appProjectScope, type AppProjectLookup } from "../../apps/permissions/index.js";
import { resetOperatorConversationStateForTests } from "../../channels/operator/conversation-state.js";
import {
  askOperator,
  clearOperatorChannelAdapters,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  setOperatorPretendOrigin,
  stopOperatorDeadlineTimer,
} from "../../channels/operator/registry.js";
import {
  installOperatorChatBridge,
  type OperatorReplyTurnDeliveryParams,
} from "../../channels/operator/request-entries.js";
import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import {
  createProject,
  setProjectDefaultWorkspace,
  setProjectLink,
  setSessionProjectId,
} from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { resolvePrimaryOwnerOperatorId } from "../../sidebar/operator-participation.js";
import { listSidebarChats } from "../../sidebar/store.js";
import { signedFileLinkMessage } from "../../workspaces/signed-file-link.js";
import { appProjectLookup } from "../app-project-lookup.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { signWorkspaceFileUrlForClient, type WorkspaceSignUrlDeps } from "../workspace-sign-url.js";
import { operatorHandlers } from "./operator.js";
import type { GatewayClient } from "./types.js";

const pretendProjectIds = new Set<string>();
const testUiCards = new Map<string, Record<string, unknown>>();
vi.mock("../../arc-live/pretend.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../arc-live/pretend.js")>();
  return {
    ...actual,
    isPretendProject: (projectId: string | null | undefined) =>
      typeof projectId === "string" && pretendProjectIds.has(projectId),
  };
});
vi.mock("../../ui-cards/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../ui-cards/index.js")>();
  return {
    ...actual,
    getUiCardById: (uiId: string) => (testUiCards.get(uiId) as never) ?? actual.getUiCardById(uiId),
  };
});

const ALPHA_CHAT = "agent:alpha:aa:s2b-gate-alpha";
const BETA_CHAT = "agent:alpha:aa:s2b-gate-beta";
const PRETEND_CHAT = "agent:alpha:aa:s2b-gate-pretend";
const REAL_PROJECT = "aaaaaaaa-0000-4000-8000-00000000000a";
const PRETEND_PROJECT = "pppppppp-0000-4000-8000-00000000000p";

const LIVE_DEVICE_ID = "dev-operator-live";
const LIVE_DEVICE_TOKEN = "tok-operator-live-secret"; // secret-scan-ok -- test fixture token
const REVOKED_DEVICE_ID = "dev-operator-revoked";

let tempDir: string;
let deliveredReplies: OperatorReplyTurnDeliveryParams[];
let uninstallBridge: (() => void) | undefined;

function makeClient(overrides: Partial<GatewayClient> = {}): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.admin", "operator.write"],
      device: { id: LIVE_DEVICE_ID },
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
    device: { id: LIVE_DEVICE_ID },
    client: { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: "ui", version: "1.0.0", platform: "ios" },
  },
} as Partial<GatewayClient>);
const CLI_CLIENT = makeClient({
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    device: { id: LIVE_DEVICE_ID },
    client: { id: GATEWAY_CLIENT_IDS.CLI, mode: "cli", version: "1.0.0", platform: "linux" },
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
    localRuntimeCapability: { capabilityId: "cap-1", sessionKey: ALPHA_CHAT },
  },
} as Partial<GatewayClient>);
const MCP_API_KEY_CLIENT = makeClient({
  internal: {
    apiKeyCaller: {
      keyId: "key-1",
      contactId: "contact-harness",
      displayName: "Codex",
      scopes: ["operator.write"],
      allowedMethods: new Set(["operator.replyToRequest", "operator.inboxThread", "workspace.files.signUrl"]),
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
    client: { id: GATEWAY_CLIENT_IDS.NODE_HOST, mode: "node", version: "1.0.0", platform: "linux" },
  },
} as Partial<GatewayClient>);

function makeOwnAppClient(projectId: string, credential = `appcred_${"a".repeat(32)}`): GatewayClient {
  return makeClient({
    connect: {
      role: "operator",
      scopes: ["operator.write"],
      client: { id: GATEWAY_CLIENT_IDS.APP, mode: GATEWAY_CLIENT_MODES.APP, version: "1.0.0", platform: "web" },
    },
    internal: {
      app: {
        source: "arc",
        name: "arc-live",
        title: "Live arc",
        scopeProjectId: projectId,
        credential, // secret-scan-ok -- test mark
        mintedByOwner: true,
      },
    },
  } as Partial<GatewayClient>);
}

async function callOperatorRpc(
  method: "operator.replyToRequest" | "operator.inboxThread",
  params: Record<string, unknown>,
  client: GatewayClient | null = WEB_UI_CLIENT,
): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  let result: { ok: boolean; payload: Record<string, unknown> } = { ok: false, payload: {} };
  await operatorHandlers[method]({
    params,
    client,
    respond: (ok: boolean, payload: unknown) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
  } as never);
  return result;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "player-one-s2b-gates-"));
  setOrchestrationDbPathForTests(join(tempDir, "orchestration.db"));
  setPlayerOneDbPathForTests(join(tempDir, "player-one.db"));
  getOrchestrationDb();
  resetOperatorConversationStateForTests();

  deliveredReplies = [];
  pretendProjectIds.clear();
  testUiCards.clear();
  clearNotificationChannelsForTests();
  registerNotificationChannel(
    createWebUiNotificationChannel({
      emitAlert: () => undefined,
      hasConnectedBrowser: () => false,
    }),
  );
  setOperatorConfigReader(() => ({
    channels: {},
    routing: { default: ["in-app"], normal: ["in-app"], urgent: ["in-app"], low: ["in-app"] },
  }));
  setOperatorOutboundSender(async () => ({ ok: true }));
  setOperatorPretendOrigin((source) => source.kind === "agent" && source.sessionKey === PRETEND_CHAT);

  uninstallBridge = installOperatorChatBridge({
    appendPassive: async () => {},
    deliverTurn: async () => {},
    deliverReplyTurn: async (params) => {
      deliveredReplies.push(params);
      return {
        delivered: true,
        runId: `run-${deliveredReplies.length}`,
        sessionId: "sid-live",
        userMessageId: `msg-${deliveredReplies.length}`,
      };
    },
    resolveReplySession: async ({ preferredSessionKey }) => ({
      ok: true,
      sessionKey: preferredSessionKey ?? ALPHA_CHAT,
      sessionId: "sid-live",
      changed: false,
      createdFresh: false,
    }),
    inspectReplyTarget: ({ agentId }) => ({ agentId, agentName: "Alpha", live: true }),
    readThreadTurn: async (pointer) => [
      {
        id: pointer.userMessageId,
        role: "operator",
        at: pointer.at,
        runId: pointer.runId,
        parts: [{ type: "text", text: "Operator follow-up" }],
      },
    ],
    chatTitle: () => "Test Chat",
    canReplyToSession: () => true,
  });
});

afterEach(() => {
  uninstallBridge?.();
  uninstallBridge = undefined;
  stopOperatorDeadlineTimer();
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  setOperatorPretendOrigin(null);
  clearOperatorChannelAdapters();
  clearNotificationChannelsForTests();
  resetOperatorConversationStateForTests();
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

describe("step 2b operator-only gates & pretend fence: operator.replyToRequest and operator.inboxThread", () => {
  it("allows Web UI, mobile, CLI and owner-minted Arc app; refuses every non-operator and downloaded-app caller", async () => {
    const project = createProject({ name: "Alpha Project" });
    setSessionProjectId(ALPHA_CHAT, project.id);
    const asked = await askOperator({
      question: "Proceed with cutover?",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHAT },
      tags: [`project:${project.id}`],
    });

    const ownApp = makeOwnAppClient(project.id);
    for (const [label, client] of [
      ["web-ui", WEB_UI_CLIENT],
      ["mobile", MOBILE_CLIENT],
      ["cli", CLI_CLIENT],
      ["arc-own-app", ownApp],
    ] as const) {
      const threadRes = await callOperatorRpc("operator.inboxThread", { id: asked.requestId }, client);
      expect(threadRes.ok, `inboxThread ${label}`).toBe(true);

      const replyRes = await callOperatorRpc(
        "operator.replyToRequest",
        { requestId: asked.requestId, message: `Reply from ${label}` },
        client,
      );
      expect(replyRes.ok, `replyToRequest ${label}`).toBe(true);
    }

    // Refused callers
    for (const [label, client] of [
      ["non-owner-app", NON_OWNER_APP_CLIENT],
      ["downloaded-app", DOWNLOADED_APP_CLIENT],
      ["agent-tool", AGENT_TOOL_CLIENT],
      ["loopback-backend", LOOPBACK_BACKEND_CLIENT],
      ["local-capability", LOCAL_CAPABILITY_CLIENT],
      ["mcp-api-key", MCP_API_KEY_CLIENT],
      ["platform-caller", PLATFORM_CALLER_CLIENT],
      ["node-role", NODE_ROLE_CLIENT],
      ["null-client", null],
    ] as const) {
      const threadRes = await callOperatorRpc("operator.inboxThread", { id: asked.requestId }, client);
      expect(threadRes.ok, `inboxThread refused ${label}`).toBe(false);
      expect(threadRes.payload.error, `inboxThread error ${label}`).toBe("operator_only");

      const replyRes = await callOperatorRpc(
        "operator.replyToRequest",
        { requestId: asked.requestId, message: "Injected" },
        client,
      );
      expect(replyRes.ok, `replyToRequest refused ${label}`).toBe(false);
      expect(replyRes.payload.error, `replyToRequest error ${label}`).toBe("operator_only");
    }
  });

  it("enforces project scoping on operator.inboxThread and pretend fence + attachment scoping on operator.replyToRequest", async () => {
    const alphaProject = createProject({ name: "Alpha" });
    const betaProject = createProject({ name: "Beta" });
    const pretendProject = createProject({ name: "Pretend" });
    pretendProjectIds.add(pretendProject.id);
    setProjectLink({ projectId: alphaProject.id, entityType: "workspace", entityId: "ws-alpha", access: "manage" });
    setProjectDefaultWorkspace(alphaProject.id, "ws-alpha");
    setProjectLink({ projectId: betaProject.id, entityType: "workspace", entityId: "ws-beta", access: "manage" });
    setProjectDefaultWorkspace(betaProject.id, "ws-beta");
    setProjectLink({ projectId: pretendProject.id, entityType: "workspace", entityId: "ws-pretend", access: "manage" });
    setProjectDefaultWorkspace(pretendProject.id, "ws-pretend");

    setSessionProjectId(ALPHA_CHAT, alphaProject.id);
    setSessionProjectId(BETA_CHAT, betaProject.id);
    setSessionProjectId(PRETEND_CHAT, pretendProject.id);

    const alphaReq = await askOperator({
      question: "Alpha question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHAT },
      tags: [`project:${alphaProject.id}`],
    });
    const betaReq = await askOperator({
      question: "Beta question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: BETA_CHAT },
      tags: [`project:${betaProject.id}`],
    });
    const pretendReq = await askOperator({
      question: "Pretend question?",
      source: { kind: "agent", agentId: "alpha", sessionKey: PRETEND_CHAT },
      tags: [`project:${pretendProject.id}`],
    });
    const escapeReq = await askOperator({
      question: "Pretend question with escaping replyTo?",
      source: { kind: "agent", agentId: "alpha", sessionKey: PRETEND_CHAT },
      replyTo: ALPHA_CHAT,
      tags: [`project:${pretendProject.id}`],
    });
    const unplacedFlowReq = await askOperator({
      question: "Instance-wide flow question?",
      source: { kind: "flow", runId: "r1", dispatchId: "d1", stepName: "s1", ownerAgentId: "alpha" },
    });

    const alphaApp = makeOwnAppClient(alphaProject.id);
    const pretendApp = makeOwnAppClient(pretendProject.id);

    const lookup: AppProjectLookup = {
      ...appProjectLookup,
      isProject: (id) => id === alphaProject.id || id === betaProject.id || id === pretendProject.id,
      isPretendProject: (id) => id === pretendProject.id,
    };

    // 1. Project A app reads Project A thread, gets not_found on Project B / pretend / unplaced flow
    const alphaPin = appProjectScope("operator.inboxThread", { id: alphaReq.requestId }, alphaApp as never, lookup, {
      project: alphaProject.id,
    });
    expect(alphaPin).toMatchObject({ ok: true, project: alphaProject.id });
    const alphaThread = await callOperatorRpc(
      "operator.inboxThread",
      alphaPin.ok ? alphaPin.params! : { id: alphaReq.requestId },
      alphaApp,
    );
    expect(alphaThread.ok).toBe(true);
    expect(alphaThread.payload).toMatchObject({
      id: alphaReq.requestId,
      revision: 1,
      messages: [],
      replyTarget: { agentId: "alpha", agentName: "Alpha", live: true },
    });

    expect(await callOperatorRpc("operator.inboxThread", { id: betaReq.requestId }, alphaApp)).toMatchObject({
      ok: false,
      payload: { error: "not_found" },
    });
    expect(await callOperatorRpc("operator.inboxThread", { id: pretendReq.requestId }, alphaApp)).toMatchObject({
      ok: false,
      payload: { error: "not_found" },
    });
    expect(await callOperatorRpc("operator.inboxThread", { id: unplacedFlowReq.requestId }, alphaApp)).toMatchObject({
      ok: false,
      payload: { error: "not_found" },
    });

    // 2. Pretend app reads pretend thread, refused switching project, gets not_found on real & unplaced flow
    const pretendPin = appProjectScope(
      "operator.inboxThread",
      { id: pretendReq.requestId },
      pretendApp as never,
      lookup,
      { project: pretendProject.id },
    );
    expect(pretendPin).toMatchObject({ ok: true, project: pretendProject.id });
    expect(
      await callOperatorRpc("operator.inboxThread", pretendPin.ok ? pretendPin.params! : {}, pretendApp),
    ).toMatchObject({ ok: true, payload: { id: pretendReq.requestId } });

    const pretendSwitch = appProjectScope(
      "operator.inboxThread",
      { id: alphaReq.requestId, projectId: alphaProject.id },
      pretendApp as never,
      lookup,
      { project: pretendProject.id },
    );
    expect(pretendSwitch).toMatchObject({ ok: false, error: { details: { code: APP_OUTSIDE_PROJECT_CODE } } });
    expect(await callOperatorRpc("operator.inboxThread", { id: alphaReq.requestId }, pretendApp)).toMatchObject({
      ok: false,
      payload: { error: "not_found" },
    });
    expect(await callOperatorRpc("operator.inboxThread", { id: unplacedFlowReq.requestId }, pretendApp)).toMatchObject({
      ok: false,
      payload: { error: "not_found" },
    });

    // 3. Pretend fence on operator.replyToRequest: allows pretend entry, refuses real entry & escaping replyTo
    expect(
      appProjectScope(
        "operator.replyToRequest",
        { requestId: pretendReq.requestId, message: "Pretend reply" },
        pretendApp as never,
        lookup,
        { project: pretendProject.id },
      ),
    ).toMatchObject({ ok: true, project: pretendProject.id });

    expect(
      appProjectScope(
        "operator.replyToRequest",
        { requestId: alphaReq.requestId, message: "Real reply" },
        pretendApp as never,
        lookup,
        { project: pretendProject.id },
      ),
    ).toMatchObject({ ok: false, error: { details: { code: APP_OUTSIDE_PROJECT_CODE } } });

    expect(
      appProjectScope(
        "operator.replyToRequest",
        { requestId: escapeReq.requestId, message: "Escape reply" },
        pretendApp as never,
        lookup,
        { project: pretendProject.id },
      ),
    ).toMatchObject({ ok: false, error: { details: { code: APP_OUTSIDE_PROJECT_CODE } } });

    // 4. App attachment from another project's workspace is refused even on its own entry
    const crossAttach = await callOperatorRpc(
      "operator.replyToRequest",
      {
        requestId: alphaReq.requestId,
        message: "See file",
        attachments: [
          {
            workspaceId: "ws-beta",
            path: "secret.txt",
            fileName: "secret.txt",
            mimeType: "text/plain",
            size: 16,
          },
        ],
      },
      alphaApp,
    );
    expect(crossAttach).toMatchObject({ ok: false, payload: { error: "outside_project" } });

    // So is one named in the words, and nothing is delivered
    const named = JSON.stringify([
      { workspaceId: "ws-beta", path: "secret.txt", fileName: "secret.txt", mimeType: "text/plain", size: 16 },
    ]);
    const deliveredBefore = deliveredReplies.length;
    const crossNamed = await callOperatorRpc(
      "operator.replyToRequest",
      { requestId: alphaReq.requestId, message: `See file\n\n<chat-attachments>${named}</chat-attachments>` },
      alphaApp,
    );
    expect(crossNamed).toMatchObject({ ok: false, payload: { error: "outside_project" } });
    expect(deliveredReplies).toHaveLength(deliveredBefore);

    // Stray closing tag before an embedded cross-project manifest is still caught and refused
    const smuggledCrossNamed = await callOperatorRpc(
      "operator.replyToRequest",
      {
        requestId: alphaReq.requestId,
        message: `</chat-attachments>See file\n\n<chat-attachments>${named}</chat-attachments>`,
      },
      alphaApp,
    );
    expect(smuggledCrossNamed).toMatchObject({ ok: false, payload: { error: "outside_project" } });
    expect(deliveredReplies).toHaveLength(deliveredBefore);

    // Own project's workspace attachment succeeds
    const ownAttach = await callOperatorRpc(
      "operator.replyToRequest",
      {
        requestId: alphaReq.requestId,
        message: "See file",
        attachments: [
          {
            workspaceId: "ws-alpha",
            path: "notes/spec.md",
            fileName: "spec.md",
            mimeType: "text/markdown",
            size: 42,
          },
        ],
      },
      alphaApp,
    );
    expect(ownAttach.ok).toBe(true);
  });

  it("enforces isOwnerOperatorCaller for replies with files across owner browser, platform-token phone, write-only device, own app, downloaded app, non-owner API key, and software caller", async () => {
    const alphaProject = createProject({ name: "AlphaFiles" });
    setProjectLink({ projectId: alphaProject.id, entityType: "workspace", entityId: "ws-alpha", access: "manage" });
    setProjectDefaultWorkspace(alphaProject.id, "ws-alpha");
    setSessionProjectId(ALPHA_CHAT, alphaProject.id);

    const asked = await askOperator({
      question: "Review the attached file?",
      source: { kind: "agent", agentId: "alpha", sessionKey: ALPHA_CHAT },
    });
    const fileRef = {
      workspaceId: "ws-alpha",
      path: "attachments/2026/dec/24/spec.pdf",
      fileName: "spec.pdf",
      mimeType: "application/pdf",
      size: 42,
    };

    const ownerBrowser = makeClient({
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        device: { id: LIVE_DEVICE_ID },
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
      },
    } as Partial<GatewayClient>);
    const phoneOnPlatformToken = makeClient({
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write", "operator.approvals", "operator.pairing"],
        device: { id: LIVE_DEVICE_ID },
        client: { id: GATEWAY_CLIENT_IDS.IOS_APP, mode: "ui", version: "1.0.0", platform: "ios" },
      },
      internal: {
        platformToken: {
          subject: "user-operator",
          deviceId: LIVE_DEVICE_ID,
          expiresAtMs: () => Date.now() + 60_000,
          renew: () => {},
          end: () => {},
        },
      },
    } as unknown as Partial<GatewayClient>);
    const ownApp = makeOwnAppClient(alphaProject.id);

    // Allowed callers for replies with files: owner browser, phone on platform token, person's own app (own project).
    for (const [label, client] of [
      ["owner browser", ownerBrowser],
      ["phone on platform token", phoneOnPlatformToken],
      ["person's own app", ownApp],
    ] as const) {
      const res = await callOperatorRpc(
        "operator.replyToRequest",
        { requestId: asked.requestId, message: `From ${label}`, attachments: [fileRef] },
        client,
      );
      expect(res.ok, label).toBe(true);
    }

    const writeOnlyDevice = makeClient({
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        device: { id: LIVE_DEVICE_ID },
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", version: "1.0.0", platform: "web" },
      },
    } as Partial<GatewayClient>);

    // Write-only paired device: refused across plain-word replies and replies with files (beside or in text).
    const deliveredBefore = deliveredReplies.length;
    const writeOnlyWords = await callOperatorRpc(
      "operator.replyToRequest",
      { requestId: asked.requestId, message: "Plain words from write-only device" },
      writeOnlyDevice,
    );
    expect(writeOnlyWords).toMatchObject({ ok: false, payload: { error: "operator_only" } });

    const writeOnlyWithAttachment = await callOperatorRpc(
      "operator.replyToRequest",
      { requestId: asked.requestId, message: "See file", attachments: [fileRef] },
      writeOnlyDevice,
    );
    expect(writeOnlyWithAttachment).toMatchObject({ ok: false, payload: { error: "operator_only" } });

    const writeOnlyWithManifest = await callOperatorRpc(
      "operator.replyToRequest",
      {
        requestId: asked.requestId,
        message: `</chat-attachments>See file\n\n<chat-attachments>${JSON.stringify([fileRef])}</chat-attachments>`,
      },
      writeOnlyDevice,
    );
    expect(writeOnlyWithManifest).toMatchObject({ ok: false, payload: { error: "operator_only" } });

    // Refused callers for replies with files: downloaded app, API key without mcp.owner, software caller.
    for (const [label, client] of [
      ["downloaded app", DOWNLOADED_APP_CLIENT],
      ["API key without owner scope", MCP_API_KEY_CLIENT],
      ["software caller", PLATFORM_CALLER_CLIENT],
    ] as const) {
      const res = await callOperatorRpc(
        "operator.replyToRequest",
        { requestId: asked.requestId, message: `From ${label}`, attachments: [fileRef] },
        client,
      );
      expect(res, label).toMatchObject({ ok: false, payload: { error: "operator_only" } });
    }
    expect(deliveredReplies).toHaveLength(deliveredBefore);
  });
});

describe("step 2b workspace.files.signUrl: operator gate, project scoping, HMAC signing & fail-closed on revoked device", () => {
  it("signs relative /__jobs__/workspace-file URLs for own project default & linked workspaces, refuses other projects, path escapes, revoked devices and non-operators", async () => {
    const wsAlphaDir = join(tempDir, "ws-alpha");
    const wsLinkedDir = join(tempDir, "ws-linked");
    const wsBetaDir = join(tempDir, "ws-beta");
    const outsideDir = join(tempDir, "outside-secret");
    mkdirSync(join(wsAlphaDir, "images"), { recursive: true });
    mkdirSync(join(wsLinkedDir, "audio"), { recursive: true });
    mkdirSync(wsBetaDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(wsAlphaDir, "images", "shot.png"), "png-bytes");
    writeFileSync(join(wsLinkedDir, "audio", "clip.mp3"), "mp3-bytes");
    writeFileSync(join(wsBetaDir, "private.txt"), "beta-secret");
    writeFileSync(join(outsideDir, "host-secret.txt"), "do-not-leak");
    symlinkSync(join(outsideDir, "host-secret.txt"), join(wsAlphaDir, "images", "escape.txt"));

    const alphaProject = createProject({ name: "Alpha" });
    const betaProject = createProject({ name: "Beta" });
    setProjectLink({ projectId: alphaProject.id, entityType: "workspace", entityId: "ws-alpha", access: "manage" });
    setProjectDefaultWorkspace(alphaProject.id, "ws-alpha");
    setProjectLink({ projectId: alphaProject.id, entityType: "workspace", entityId: "ws-linked", access: "use" });
    setProjectLink({ projectId: betaProject.id, entityType: "workspace", entityId: "ws-beta", access: "manage" });
    setProjectDefaultWorkspace(betaProject.id, "ws-beta");

    const workspaces: Record<string, { id: string; localPath: string }> = {
      "ws-alpha": { id: "ws-alpha", localPath: wsAlphaDir },
      "ws-linked": { id: "ws-linked", localPath: wsLinkedDir },
      "ws-beta": { id: "ws-beta", localPath: wsBetaDir },
    };

    const credStore = createAppCredentialStore();
    const liveCred = credStore.mint({
      ref: { source: "arc", name: "arc-live" },
      title: "Live arc",
      scopeProjectId: alphaProject.id,
      scopes: ["operator.read", "operator.write"],
      mintedByOwner: true,
      mintedByDeviceId: LIVE_DEVICE_ID,
    });
    const revokedCred = credStore.mint({
      ref: { source: "arc", name: "arc-live" },
      title: "Live arc",
      scopeProjectId: alphaProject.id,
      scopes: ["operator.read", "operator.write"],
      mintedByOwner: true,
      mintedByDeviceId: REVOKED_DEVICE_ID,
    });

    const alphaApp = makeOwnAppClient(alphaProject.id, liveCred.credential);
    const revokedDeviceApp = makeOwnAppClient(alphaProject.id, revokedCred.credential);
    const endedCredApp = makeOwnAppClient(alphaProject.id, `appcred_${"z".repeat(32)}`);

    const deps = {
      appCredentials: () => credStore,
      getWorkspace: async (id: string) => workspaces[id] ?? null,
      getDeviceOperatorToken: async (deviceId: string) =>
        deviceId === LIVE_DEVICE_ID ? { deviceId, token: LIVE_DEVICE_TOKEN } : null,
      nowSeconds: () => 1_765_800_000,
    };

    // 1. Owner-minted app signs file in its project's default workspace -> valid relative URL with matching HMAC
    const signedDefault = await signWorkspaceFileUrlForClient({
      rawParams: { workspaceId: "ws-alpha", path: "images/shot.png", projectId: alphaProject.id },
      client: alphaApp,
      deps,
    });
    expect(signedDefault.ok).toBe(true);
    if (!signedDefault.ok) {
      return;
    }
    expect(signedDefault.url.startsWith("/__jobs__/workspace-file?")).toBe(true);
    const query = new URLSearchParams(signedDefault.url.slice("/__jobs__/workspace-file?".length));
    expect(query.get("workspaceId")).toBe("ws-alpha");
    expect(query.get("path")).toBe("images/shot.png");
    expect(query.get("deviceId")).toBe(LIVE_DEVICE_ID);
    const expectedSig = createHmac("sha256", LIVE_DEVICE_TOKEN)
      .update(
        signedFileLinkMessage({
          expires: Number(query.get("expires")),
          workspaceId: "ws-alpha",
          path: "images/shot.png",
        }),
      )
      .digest("hex");
    expect(query.get("sig")).toBe(expectedSig);

    // 2. Owner-minted app signs file in an explicitly linked workspace of its project -> allowed
    const signedLinked = await signWorkspaceFileUrlForClient({
      rawParams: { workspaceId: "ws-linked", path: "audio/clip.mp3", projectId: alphaProject.id },
      client: alphaApp,
      deps,
    });
    expect(signedLinked.ok).toBe(true);

    // 3. Direct operator connection with paired device -> allowed
    const signedDirect = await signWorkspaceFileUrlForClient({
      rawParams: { workspaceId: "ws-beta", path: "private.txt" },
      client: WEB_UI_CLIENT,
      deps,
    });
    expect(signedDirect.ok).toBe(true);

    // 4. App trying to sign a file in another project's workspace -> refused (outside_project)
    const crossProject = await signWorkspaceFileUrlForClient({
      rawParams: { workspaceId: "ws-beta", path: "private.txt", projectId: alphaProject.id },
      client: alphaApp,
      deps,
    });
    expect(crossProject).toMatchObject({ ok: false, error: "outside_project" });

    // 5. Pretend-project app cannot switch projectId via appProjectScope
    const pretendApp = makeOwnAppClient(PRETEND_PROJECT, liveCred.credential);
    const pretendLookup: AppProjectLookup = {
      ...appProjectLookup,
      isProject: (id) => id === alphaProject.id || id === betaProject.id || id === PRETEND_PROJECT,
      isPretendProject: (id) => id === PRETEND_PROJECT,
    };
    expect(
      appProjectScope(
        "workspace.files.signUrl",
        { workspaceId: "ws-alpha", path: "images/shot.png", projectId: alphaProject.id },
        pretendApp as never,
        pretendLookup,
        { project: PRETEND_PROJECT },
      ),
    ).toMatchObject({ ok: false, error: { details: { code: APP_OUTSIDE_PROJECT_CODE } } });

    // 6. FAIL CLOSED on revoked minting device!
    const revokedResult = await signWorkspaceFileUrlForClient({
      rawParams: { workspaceId: "ws-alpha", path: "images/shot.png", projectId: alphaProject.id },
      client: revokedDeviceApp,
      deps,
    });
    expect(revokedResult).toMatchObject({ ok: false, error: "device_revoked" });

    // 7. FAIL CLOSED on ended app credential!
    const endedResult = await signWorkspaceFileUrlForClient({
      rawParams: { workspaceId: "ws-alpha", path: "images/shot.png", projectId: alphaProject.id },
      client: endedCredApp,
      deps,
    });
    expect(endedResult).toMatchObject({ ok: false, error: "credential_ended" });

    // 8. Path traversal, absolute paths, and symlink escape outside workspace root -> refused
    for (const badPath of [
      "../outside-secret/host-secret.txt",
      "/etc/passwd",
      "images\\shot.png",
      "images/escape.txt",
    ]) {
      const badRes = await signWorkspaceFileUrlForClient({
        rawParams: { workspaceId: "ws-alpha", path: badPath, projectId: alphaProject.id },
        client: alphaApp,
        deps,
      });
      expect(badRes, badPath).toMatchObject({ ok: false, error: "invalid_path" });
    }

    // 9. Non-operator / downloaded-app callers -> refused (operator_only)
    for (const [label, client] of [
      ["non-owner-app", NON_OWNER_APP_CLIENT],
      ["downloaded-app", DOWNLOADED_APP_CLIENT],
      ["agent-tool", AGENT_TOOL_CLIENT],
      ["loopback-backend", LOOPBACK_BACKEND_CLIENT],
      ["local-capability", LOCAL_CAPABILITY_CLIENT],
      ["mcp-api-key", MCP_API_KEY_CLIENT],
      ["platform-caller", PLATFORM_CALLER_CLIENT],
      ["node-role", NODE_ROLE_CLIENT],
      ["null-client", null],
    ] as const) {
      const res = await signWorkspaceFileUrlForClient({
        rawParams: { workspaceId: "ws-alpha", path: "images/shot.png" },
        client,
        deps,
      });
      expect(res, `signUrl refused ${label}`).toMatchObject({ ok: false, error: "operator_only" });
    }
  });

  it("enforces All-projects twins (inboxThreadAll, signUrlAll) against pretend & downloaded apps", async () => {
    const alphaProject = createProject({ name: "Alpha" });
    const betaProject = createProject({ name: "Beta" });
    const pretendProject = createProject({ name: "Pretend" });
    setSessionProjectId(ALPHA_CHAT, alphaProject.id);
    setSessionProjectId(BETA_CHAT, betaProject.id);
    setSessionProjectId(PRETEND_CHAT, pretendProject.id);
    pretendProjectIds.add(pretendProject.id);
    setOperatorPretendOrigin((source) => source.kind === "agent" && source.sessionKey === PRETEND_CHAT);

    const betaReq = await askOperator({
      question: "Cross-project question in Beta?",
      context: "Body text in project Beta.",
      body: { markdown: "Body markdown in project Beta." },
      options: ["Approve", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: BETA_CHAT },
      tags: [`project:${betaProject.id}`],
      channels: [],
    });
    const pretendReq = await askOperator({
      question: "Pretend entry?",
      source: { kind: "agent", agentId: "main", sessionKey: PRETEND_CHAT },
      tags: [`project:${pretendProject.id}`],
      channels: [],
    });

    const alphaApp = makeOwnAppClient(alphaProject.id);
    const pretendApp = makeOwnAppClient(pretendProject.id);

    // 1. Arc's own non-pretend app may read another real project's entry via operator.inboxThreadAll,
    //    getting back `request` decorated with projectId & projectName.
    const allRes = await callOperatorRpc("operator.inboxThreadAll" as never, { id: betaReq.requestId }, alphaApp);
    expect(allRes.ok).toBe(true);
    expect(allRes.payload).toMatchObject({
      id: betaReq.requestId,
      body: { markdown: "Body markdown in project Beta." },
      request: {
        id: betaReq.requestId,
        projectId: betaProject.id,
        projectName: "Beta",
      },
    });

    // 2. operator.inboxThreadAll NEVER returns pretend rows (even to a real non-pretend app or operator).
    const pretendReadByAlpha = await callOperatorRpc(
      "operator.inboxThreadAll" as never,
      { id: pretendReq.requestId },
      alphaApp,
    );
    expect(pretendReadByAlpha).toMatchObject({ ok: false, payload: { error: "not_found" } });
    const pretendReadByUi = await callOperatorRpc(
      "operator.inboxThreadAll" as never,
      { id: pretendReq.requestId },
      WEB_UI_CLIENT,
    );
    expect(pretendReadByUi).toMatchObject({ ok: false, payload: { error: "not_found" } });

    // 3. Pretend-project app is REFUSED both operator.inboxThreadAll and workspace.files.signUrlAll at pretend-fence.
    const pretendLookup: AppProjectLookup = {
      ...appProjectLookup,
      isProject: (id) => id === alphaProject.id || id === betaProject.id || id === pretendProject.id,
      isPretendProject: (id) => id === pretendProject.id,
    };
    expect(
      appProjectScope("operator.inboxThreadAll", { id: betaReq.requestId }, pretendApp as never, pretendLookup, {
        project: pretendProject.id,
      }),
    ).toMatchObject({ ok: false, error: { details: { code: APP_OUTSIDE_PROJECT_CODE } } });
    expect(
      appProjectScope(
        "workspace.files.signUrlAll",
        { requestId: betaReq.requestId, workspaceId: "ws-beta", path: "img.png" },
        pretendApp as never,
        pretendLookup,
        { project: pretendProject.id },
      ),
    ).toMatchObject({ ok: false, error: { details: { code: APP_OUTSIDE_PROJECT_CODE } } });

    // 4. Downloaded app is REFUSED both twins at the operator gate (method-fence refusal under
    //    appIsThisInstallations=false is pinned in method-fence.downloaded.test.ts).
    const dlThreadRes = await callOperatorRpc(
      "operator.inboxThreadAll" as never,
      { id: betaReq.requestId },
      DOWNLOADED_APP_CLIENT,
    );
    expect(dlThreadRes).toMatchObject({ ok: false, payload: { error: "operator_only" } });

    // 5. workspace.files.signUrlAll signs a workspace belonging to the entry's own project (Beta),
    //    ignoring any client-supplied projectId, and refuses workspaces outside Beta, pretend entries,
    //    and downloaded apps.
    const credStore = createAppCredentialStore();
    const liveCred = credStore.mint({
      ref: { source: "arc", name: "arc-live" },
      title: "Live arc",
      scopeProjectId: alphaProject.id,
      scopes: ["operator.read", "operator.write"],
      mintedByOwner: true,
      mintedByDeviceId: LIVE_DEVICE_ID,
    });
    const alphaSigningApp = makeOwnAppClient(alphaProject.id, liveCred.credential);
    const wsBetaRoot = join(tempDir, "ws-beta-all");
    mkdirSync(wsBetaRoot, { recursive: true });
    writeFileSync(join(wsBetaRoot, "preview.png"), "png");
    const signDeps: WorkspaceSignUrlDeps = {
      appCredentials: () => credStore,
      getWorkspace: async (id: string) => (id === "ws-beta" ? { id: "ws-beta", localPath: wsBetaRoot } : null),
      workspaceBelongsToProject: (wsId: string, projId: string) => wsId === "ws-beta" && projId === betaProject.id,
      getDeviceOperatorToken: async (deviceId: string) =>
        deviceId === LIVE_DEVICE_ID ? { deviceId, token: LIVE_DEVICE_TOKEN } : null,
      nowSeconds: () => 1_765_760_000,
    };

    const okCross = await signWorkspaceFileUrlForClient({
      rawParams: {
        requestId: betaReq.requestId,
        workspaceId: "ws-beta",
        path: "preview.png",
        projectId: alphaProject.id,
      },
      client: alphaSigningApp,
      scope: "all",
      deps: signDeps,
    });
    expect(okCross.ok).toBe(true);
    if (okCross.ok) {
      expect(okCross.url).toMatch(/^\/__jobs__\/workspace-file\?/);
    }

    // Missing requestId -> refused
    expect(
      await signWorkspaceFileUrlForClient({
        rawParams: { workspaceId: "ws-beta", path: "preview.png" },
        client: alphaSigningApp,
        scope: "all",
        deps: signDeps,
      }),
    ).toMatchObject({ ok: false, error: "missing_param" });

    // Workspace not in the entry's own project -> refused
    expect(
      await signWorkspaceFileUrlForClient({
        rawParams: { requestId: betaReq.requestId, workspaceId: "ws-alpha", path: "preview.png" },
        client: alphaSigningApp,
        scope: "all",
        deps: signDeps,
      }),
    ).toMatchObject({ ok: false, error: "outside_project" });

    // Pretend entry -> refused (not_found)
    expect(
      await signWorkspaceFileUrlForClient({
        rawParams: { requestId: pretendReq.requestId, workspaceId: "ws-beta", path: "preview.png" },
        client: alphaSigningApp,
        scope: "all",
        deps: signDeps,
      }),
    ).toMatchObject({ ok: false, error: "not_found" });

    // Downloaded app -> refused (operator_only)
    expect(
      await signWorkspaceFileUrlForClient({
        rawParams: { requestId: betaReq.requestId, workspaceId: "ws-beta", path: "preview.png" },
        client: DOWNLOADED_APP_CLIENT,
        scope: "all",
        deps: signDeps,
      }),
    ).toMatchObject({ ok: false, error: "operator_only" });
  });

  it("never leaks a real project's ui_show card when a pretend entry's transcript names its uiId", async () => {
    const alphaProject = createProject({ name: "Alpha Cards" });
    const pretendProject = createProject({ name: "Pretend Cards" });
    setSessionProjectId(ALPHA_CHAT, alphaProject.id);
    setSessionProjectId(PRETEND_CHAT, pretendProject.id);
    pretendProjectIds.add(pretendProject.id);
    setOperatorPretendOrigin((source) => source.kind === "agent" && source.sessionKey === PRETEND_CHAT);

    const realCardId = "ui_real_alpha_card_01";
    const pretendCardId = "ui_pretend_own_card_01";
    testUiCards.set(realCardId, {
      version: "0.9.1",
      catalogue: "player-one:standard@1",
      uiId: realCardId,
      sessionKey: ALPHA_CHAT,
      projectId: alphaProject.id,
      title: "Secret Real Card",
      spec: { root: "root", components: [{ id: "root", component: "Column", children: [] }] },
      data: {},
      finalActions: [],
      wait: false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: "alpha",
      notes: null,
      createdAt: "2026-12-15T00:00:00Z",
      updatedAt: "2026-12-15T00:00:00Z",
      answeredEntryId: null,
    });
    testUiCards.set(pretendCardId, {
      version: "0.9.1",
      catalogue: "player-one:standard@1",
      uiId: pretendCardId,
      sessionKey: PRETEND_CHAT,
      projectId: pretendProject.id,
      title: "Pretend Own Card",
      spec: { root: "root", components: [{ id: "root", component: "Column", children: [] }] },
      data: {},
      finalActions: [],
      wait: false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: "alpha",
      notes: null,
      createdAt: "2026-12-15T00:00:00Z",
      updatedAt: "2026-12-15T00:00:00Z",
      answeredEntryId: null,
    });

    uninstallBridge?.();
    uninstallBridge = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async () => {},
      deliverReplyTurn: async (params) => {
        deliveredReplies.push(params);
        return {
          delivered: true,
          runId: `run-${deliveredReplies.length}`,
          sessionId: "sid-pretend",
          userMessageId: `msg-${deliveredReplies.length}`,
        };
      },
      resolveReplySession: async ({ preferredSessionKey }) => ({
        ok: true,
        sessionKey: preferredSessionKey ?? PRETEND_CHAT,
        sessionId: "sid-pretend",
        changed: false,
        createdFresh: false,
      }),
      inspectReplyTarget: ({ agentId }) => ({ agentId, agentName: "Alpha", live: true }),
      readThreadTurn: async (pointer) => [
        {
          id: pointer.userMessageId,
          role: "agent",
          at: pointer.at,
          runId: pointer.runId,
          parts: [
            { type: "toolCall", id: "tc-arg", name: "ui_show", arguments: { uiId: realCardId } },
            { type: "toolCall", id: "tc-real", name: "ui_show", arguments: {} },
            { type: "toolCall", id: "tc-own", name: "ui_show", arguments: {} },
            {
              type: "tool_result",
              tool_use_id: "tc-real",
              content: JSON.stringify({ uiId: realCardId }),
            },
            {
              type: "tool_result",
              tool_use_id: "tc-own",
              content: JSON.stringify({ uiId: pretendCardId }),
            },
          ],
        },
      ],
      chatTitle: () => "Pretend Chat",
      canReplyToSession: () => true,
    });

    const pretendReq = await askOperator({
      question: "Pretend card isolation?",
      source: { kind: "agent", agentId: "alpha", sessionKey: PRETEND_CHAT },
      tags: [`project:${pretendProject.id}`],
      channels: [],
    });
    const pretendApp = makeOwnAppClient(pretendProject.id);

    const replyRes = await callOperatorRpc(
      "operator.replyToRequest",
      { requestId: pretendReq.requestId, message: "Check cards" },
      pretendApp,
    );
    expect(replyRes.ok).toBe(true);

    const threadRes = await callOperatorRpc(
      "operator.inboxThread",
      { id: pretendReq.requestId, projectId: pretendProject.id },
      pretendApp,
    );
    expect(threadRes.ok).toBe(true);
    const cardsById = (threadRes.payload as { cardsById?: Record<string, unknown> }).cardsById ?? {};
    expect(cardsById[pretendCardId]).toBeDefined();
    expect(cardsById[realCardId]).toBeUndefined();
  });

  it("binds session_index and lists a fresh project-less Inbox reply chat without writing session_operator_last", async () => {
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    const freshKey = "agent:alpha:aa:fresh-projectless-inbox";
    try {
      uninstallBridge?.();
      uninstallBridge = installOperatorChatBridge({
        appendPassive: async () => {},
        deliverTurn: async () => {},
        deliverReplyTurn: async (params) => {
          createSessionInputQueueStore(getPlayerOneDb()).enqueue({
            sessionKey: params.sessionKey,
            idempotencyKey: params.idempotencyKey,
            steerMode: "defer",
            input: {
              kind: "system",
              type: "operator-request",
              text: params.operatorText,
              ...(params.threadSection ? { inboxThread: params.threadSection } : {}),
            },
          });
          return {
            delivered: true,
            runId: "run-fresh-1",
            sessionId: "sid-fresh",
            userMessageId: params.idempotencyKey,
          };
        },
        resolveReplySession: async () => {
          const created = await ensureAppendableSession(freshKey);
          return {
            ok: true,
            sessionKey: freshKey,
            sessionId: created.sessionId,
            changed: true,
            createdFresh: true,
          };
        },
        inspectReplyTarget: ({ agentId }) => ({ agentId, agentName: "Alpha", live: true }),
        chatTitle: () => undefined,
        canReplyToSession: () => true,
      });

      const req = await askOperator({
        question: "Project-less fresh reply?",
        source: { kind: "agent", agentId: "alpha" },
        channels: [],
      });
      expect(sessionIndexGet(freshKey)).toBeNull();

      const replyRes = await callOperatorRpc(
        "operator.replyToRequest",
        { requestId: req.requestId, message: "Waiting reply" },
        WEB_UI_CLIENT,
      );
      expect(replyRes.ok).toBe(true);
      expect(sessionIndexGet(freshKey)?.messageCount).toBe(0);
      expect(
        getPlayerOneDb().prepare("SELECT 1 FROM session_operator_last WHERE session_key = ?").get(freshKey),
      ).toBeUndefined();
      expect(
        listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folder: null }).sessions.map((row) => row.sessionKey),
      ).toContain(freshKey);
      expect(
        listSidebarChats({
          projectId: DEFAULT_PROJECT_ID,
          folder: null,
          participatedByOperatorId: resolvePrimaryOwnerOperatorId(),
        }).sessions.map((row) => row.sessionKey),
      ).not.toContain(freshKey);
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
      }
    }
  });
});
