/**
 * A take-on card asks with its whole command open (`openCommand`). The field
 * comes from the request alone: the broadcast, the list and the transcript
 * entry the card reads after a reload all carry it when the request said true,
 * and none of them has it otherwise.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE } from "../../infra/exec-approval-reply.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { ADMIN_SCOPE, APPROVALS_SCOPE } from "../method-scopes.js";
import { DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME } from "../operator-approvals-client.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { createExecApprovalHandlers } from "./exec-approval.js";
import { clearDirectOperatorApprovalGrantsForTest, grantDirectOperatorApproval } from "./operator-exec-approval.js";

type Entry = { text: string; data?: Record<string, unknown> };
type Published = { request?: Record<string, unknown> };

async function openApproval(request: Record<string, unknown>) {
  const manager = new ExecApprovalManager();
  const entries: Entry[] = [];
  const broadcasts: Published[] = [];
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async (params: unknown) => {
      entries.push(params as Entry);
      return { ok: true };
    }) as never,
  });
  const context = {
    broadcast: (event: string, payload: unknown) => {
      if (event === "exec.approval.requested") {
        broadcasts.push(payload as Published);
      }
    },
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  const responses: Array<{ ok: boolean; error?: unknown }> = [];

  const requested = handlers["exec.approval.request"]({
    params: {
      command: "Reply to Ada's message in the team chat.\nSay the report is ready.",
      host: "gateway",
      sessionKey: "agent:main:main",
      agentId: "main",
      cwd: "/work",
      alwaysAllowPersists: false,
      twoPhase: true,
      timeoutMs: 5_000,
      ...request,
    },
    respond: (ok: boolean, _payload: unknown, error?: unknown) => responses.push({ ok, error }),
    context,
    client,
  } as never) as Promise<void>;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(responses[0]?.error).toBeUndefined();

  const listed: Array<{ approvals: Published[] }> = [];
  await (handlers["exec.approval.list"]({
    params: {},
    respond: (_ok: boolean, payload: unknown) => listed.push(payload as { approvals: Published[] }),
    context,
    client,
  } as never) as Promise<void>);

  const approvalId = manager.listPending()[0]?.id;
  await (handlers["exec.approval.resolve"]({
    params: { id: approvalId, decision: "deny" },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>);
  await requested;

  return {
    broadcast: broadcasts[0]?.request ?? {},
    listed: listed[0]?.approvals[0]?.request ?? {},
    requestedEntry: entries.find((entry) => entry.data?.event === "requested")?.data ?? {},
  };
}

describe("openCommand on the approval card", () => {
  it("travels from the request to the broadcast, the list and the transcript entry", async () => {
    const { broadcast, listed, requestedEntry } = await openApproval({ openCommand: true });

    expect(broadcast.openCommand).toBe(true);
    expect(listed.openCommand).toBe(true);
    expect(requestedEntry.openCommand).toBe(true);
  });

  it("is absent when the request does not give it", async () => {
    const { broadcast, listed, requestedEntry } = await openApproval({});

    expect(broadcast).not.toHaveProperty("openCommand");
    expect(listed).not.toHaveProperty("openCommand");
    expect(requestedEntry).not.toHaveProperty("openCommand");
  });

  it("is absent when the request says false", async () => {
    const { broadcast, requestedEntry } = await openApproval({ openCommand: false });

    expect(broadcast).not.toHaveProperty("openCommand");
    expect(requestedEntry).not.toHaveProperty("openCommand");
  });

  it("shows a take-on card's text as written, nothing masked and no command reference, and masks a command's", async () => {
    const text = "Mai asks to send this work:\nRun with OPENAI_API_KEY=sk-1234567890abcdef set."; // secret-scan-ok: test fixture
    const open = await openApproval({ openCommand: true, command: text });
    expect(open.broadcast.command).toBe(text);
    expect(open.listed.command).toBe(text);
    expect(open.requestedEntry.command ?? text).toBe(text);

    const plain = await openApproval({ command: text });
    expect(plain.broadcast.command).not.toContain("sk-1234567890abcdef");
    expect(String(plain.broadcast.command)).toMatch(/ \[#[0-9a-f]+\]$/u);
  });
});

describe("limitReset on a take-on card", () => {
  const limitReset = {
    provider: "example",
    account: "Sam (Example)",
    left: 1,
    count: 2,
    behindRouter: true,
    windows: [{ label: "Week", usedPercent: 100, resetAt: 1, blocked: true }],
    reason: "The release build waits",
  };

  it("reaches the broadcast, the list and the transcript entry", async () => {
    const { broadcast, listed, requestedEntry } = await openApproval({ openCommand: true, limitReset });
    expect(broadcast.limitReset).toEqual(limitReset);
    expect(listed.limitReset).toEqual(limitReset);
    expect(requestedEntry.limitReset).toEqual(limitReset);
  });

  it("is dropped from any other approval", async () => {
    const { broadcast, requestedEntry } = await openApproval({ limitReset });
    expect(broadcast).not.toHaveProperty("limitReset");
    expect(requestedEntry).not.toHaveProperty("limitReset");
  });
});

describe("turnOn on a take-on card", () => {
  const turnOn = {
    target: "provider",
    provider: "example",
    providerName: "Example",
    account: "Shop",
    saved: "key",
    body: "The new key was saved.",
    bills: [{ account: "Shop", how: "only when you pick it" }],
  };

  it("reaches the broadcast, the list and the transcript entry", async () => {
    const { broadcast, listed, requestedEntry } = await openApproval({ openCommand: true, turnOn });
    expect(broadcast.turnOn).toEqual(turnOn);
    expect(listed.turnOn).toEqual(turnOn);
    expect(requestedEntry.turnOn).toEqual(turnOn);
  });

  it("is dropped from any other approval", async () => {
    const { broadcast, requestedEntry } = await openApproval({ turnOn });
    expect(broadcast).not.toHaveProperty("turnOn");
    expect(requestedEntry).not.toHaveProperty("turnOn");
  });
});

describe("an app answering a card that asks to use a limit reset", () => {
  async function answerAsApp(decision: string, request: Record<string, unknown>, typedInChat = false) {
    const manager = new ExecApprovalManager();
    const handlers = createExecApprovalHandlers(manager, { appendSystemEntry: (async () => ({ ok: true })) as never });
    const record = manager.create({ command: "Use a limit reset?", openCommand: true, ...request }, 5_000, "card-1");
    const answered = manager.register(record, 5_000);
    const respond = vi.fn();
    await (handlers["exec.approval.resolve"]({
      params: { id: "card-1", decision, ...(typedInChat ? { viaApp: true } : {}) },
      respond,
      context: { broadcast: () => {}, logGateway: { warn: () => {}, error: () => {} } },
      client: {
        connId: "app",
        connect: { client: { id: "some-app" } },
        ...(typedInChat ? {} : { internal: { app: { mintedByOwner: true } } }),
      },
    } as never) as Promise<void>);
    const taken = respond.mock.calls[0]?.[0] as boolean;
    if (!taken) {
      expect(manager.lookupPendingId("card-1").kind).not.toBe("none");
      manager.resolve("card-1", "deny", null);
    }
    await answered;
    return taken;
  }
  const limitReset = {
    provider: "example",
    account: "Sam (Example)",
    left: 1,
    count: 1,
    behindRouter: false,
    windows: [],
    reason: "The release build waits",
  };

  it("can say no but never yes, and any other card is as before", async () => {
    expect(await answerAsApp("allow-once", { limitReset })).toBe(false);
    expect(await answerAsApp("allow-always", { limitReset })).toBe(false);
    expect(await answerAsApp("allow-once", { limitReset }, true)).toBe(false);
    expect(await answerAsApp("deny", { limitReset })).toBe(true);
    expect(await answerAsApp("allow-once", {})).toBe(true);
  });

  it("refuses app yes on an operatorOnly take-on card with the refusal sentence while still accepting app deny", async () => {
    const manager = new ExecApprovalManager();
    const handlers = createExecApprovalHandlers(manager, { appendSystemEntry: (async () => ({ ok: true })) as never });
    const record = manager.create(
      { command: "Turn on account?", openCommand: true, operatorOnly: true },
      5_000,
      "c-op",
    );
    const answered = manager.register(record, 5_000);
    const respond = vi.fn();
    await (handlers["exec.approval.resolve"]({
      params: { id: "c-op", decision: "allow-once" },
      respond,
      context: { broadcast: () => {}, logGateway: { warn: () => {}, error: () => {} } },
      client: {
        connId: "app",
        connect: { client: { id: "some-app" } },
        internal: { app: { source: "arc", name: "some-app", mintedByOwner: true } },
      },
    } as never) as Promise<void>);
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect((respond.mock.calls[0]?.[2] as { message?: string } | undefined)?.message).toBe(
      EXEC_APPROVAL_APP_CANNOT_APPROVE_MESSAGE,
    );
    manager.resolve("c-op", "deny", null);
    await answered;

    expect(await answerAsApp("allow-once", { operatorOnly: true })).toBe(false);
    expect(await answerAsApp("allow-always", { operatorOnly: true })).toBe(false);
    expect(await answerAsApp("allow-once", { operatorOnly: true }, true)).toBe(false);
    expect(await answerAsApp("deny", { operatorOnly: true })).toBe(true);
  });

  it("propagates operatorOnly only on openCommand take-on cards", async () => {
    const open = await openApproval({ openCommand: true, operatorOnly: true });
    expect(open.broadcast.operatorOnly).toBe(true);
    expect(open.listed.operatorOnly).toBe(true);
    expect(open.requestedEntry.operatorOnly).toBe(true);

    const plain = await openApproval({ operatorOnly: true });
    expect(plain.broadcast).not.toHaveProperty("operatorOnly");
    expect(plain.requestedEntry).not.toHaveProperty("operatorOnly");
  });
});

describe("operatorOnly approval authority on exec.approval.resolve", () => {
  beforeEach(() => {
    clearDirectOperatorApprovalGrantsForTest();
  });

  async function resolveOperatorOnly(decision: string, client: unknown, extraParams: Record<string, unknown> = {}) {
    const manager = new ExecApprovalManager();
    const handlers = createExecApprovalHandlers(manager, { appendSystemEntry: (async () => ({ ok: true })) as never });
    const record = manager.create(
      { command: "Turn provider back on?", openCommand: true, operatorOnly: true },
      5_000,
      "op-card-1",
    );
    const answered = manager.register(record, 5_000);
    const respond = vi.fn();
    await (handlers["exec.approval.resolve"]({
      params: { id: "op-card-1", decision, ...extraParams },
      respond,
      context: { broadcast: () => {}, logGateway: { warn: () => {}, error: () => {} } },
      client,
    } as never) as Promise<void>);
    const taken = respond.mock.calls[0]?.[0] as boolean;
    if (!taken) {
      expect(manager.lookupPendingId("op-card-1").kind).not.toBe("none");
      manager.resolve("op-card-1", "deny", null);
    }
    await answered;
    return taken;
  }

  const DIRECT_OPERATOR_CLIENT = {
    connId: "ui-1",
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, displayName: "Player One", mode: "ui" },
    },
  };

  it("accepts a direct owner-operator connection, a verified channel button, and single-use operator grants", async () => {
    expect(await resolveOperatorOnly("allow-once", DIRECT_OPERATOR_CLIENT)).toBe(true);

    // Verified channel button (in-process server stamp only).
    const chatButtonClient = {
      connect: {
        role: "operator",
        scopes: [APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "telegram:123", mode: "backend" },
      },
      internal: { operatorDirectApproval: true as const },
    };
    expect(await resolveOperatorOnly("allow-once", chatButtonClient)).toBe(true);

    // Verified /approve command with single-use grant.
    const chatApproveClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "Chat approval (telegram:123)", mode: "backend" },
      },
    };
    const revoke = grantDirectOperatorApproval({
      id: "op-card-1",
      decision: "allow-once",
      displayName: "Chat approval (telegram:123)",
    });
    expect(await resolveOperatorOnly("allow-once", chatApproveClient)).toBe(true);
    // Grant is single-use: second attempt without a new grant is refused.
    expect(await resolveOperatorOnly("allow-once", chatApproveClient)).toBe(false);
    revoke();

    // Verified Discord Exec Approvals operator button press with single-use grant.
    const discordApprovalsClient = {
      connect: {
        role: "operator",
        scopes: [APPROVALS_SCOPE],
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          displayName: DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME,
          mode: "backend",
        },
      },
    };
    expect(await resolveOperatorOnly("allow-once", discordApprovalsClient)).toBe(false);
    const revokeDiscord = grantDirectOperatorApproval({
      id: "op-card-1",
      decision: "allow-once",
      displayName: DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME,
    });
    expect(await resolveOperatorOnly("allow-once", discordApprovalsClient)).toBe(true);
    expect(await resolveOperatorOnly("allow-once", discordApprovalsClient)).toBe(false);
    revokeDiscord();
  });

  it("refuses non-operator, non-admin, loopback, capability, API-key, app, and missing callers on allow decisions", async () => {
    const gatewayClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "Backend Script", mode: "backend" },
      },
    };
    const agentToolClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME, mode: "backend" },
      },
    };
    const approvalsOnlyDevice = {
      connect: {
        role: "operator",
        scopes: [APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, displayName: "Approvals-Only Device", mode: "ui" },
      },
    };
    const localCapClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "Capability", mode: "cli" },
      },
      internal: { localRuntimeCapability: { capabilityId: "cap-1" } },
    };
    const apiKeyClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CLI, displayName: "API Key", mode: "cli" },
      },
      internal: { apiKeyCaller: { scopes: ["mcp.read"] } },
    };
    const ownerAppClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE, APPROVALS_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, displayName: "Owner App", mode: "ui" },
      },
      internal: { app: { source: "arc", name: "my-app", mintedByOwner: true } },
    };

    for (const caller of [
      gatewayClient,
      agentToolClient,
      approvalsOnlyDevice,
      localCapClient,
      apiKeyClient,
      ownerAppClient,
      undefined,
      null,
    ]) {
      expect(await resolveOperatorOnly("allow-once", caller)).toBe(false);
      expect(await resolveOperatorOnly("allow-always", caller)).toBe(false);
    }
    // Even direct operator connection with viaApp: true is refused.
    expect(await resolveOperatorOnly("allow-once", DIRECT_OPERATOR_CLIENT, { viaApp: true })).toBe(false);
    // Denying stays accepted.
    expect(await resolveOperatorOnly("deny", gatewayClient)).toBe(true);
  });
});
