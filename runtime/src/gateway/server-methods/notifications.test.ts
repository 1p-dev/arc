import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  clearNotificationChannelsForTests,
  createPhoneNotificationChannel,
  createWebUiNotificationChannel,
  registerMessagingNotificationChannels,
  registerNotificationChannel,
  type NotificationChannel,
  type NotificationChannelDeclaration,
} from "../../notifications/index.js";
import { projectScopeOf } from "../method-project-scope.js";
import {
  authorizeOperatorScopesForMethod,
  READ_SCOPE,
  resolveLeastPrivilegeOperatorScopesForMethod,
  WRITE_SCOPE,
} from "../method-scopes.js";
import type { ChannelRuntimeSnapshot } from "../server-channels.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { coreGatewayHandlers } from "../server-methods.js";

type RpcResult = {
  ok: boolean;
  payload: Record<string, unknown>;
  error?: { code: string; message: string };
};

async function invokeList(params: Record<string, unknown> = {}): Promise<RpcResult> {
  const handler = coreGatewayHandlers["notifications.channels.list"];
  expect(handler, "notifications.channels.list handler should be registered").toBeTypeOf("function");
  let result: RpcResult | undefined;
  await handler({
    req: { type: "req", id: "req-1", method: "notifications.channels.list", params },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: (payload ?? {}) as Record<string, unknown>,
        error: error as RpcResult["error"],
      };
    },
    context: {} as never,
  });
  if (!result) {
    throw new Error("notifications.channels.list never responded");
  }
  return result;
}

function makeMessagingPlugin(params: {
  id: string;
  label: string;
  configured?: boolean;
  hidden?: boolean;
}): ChannelPlugin {
  return {
    id: params.id,
    meta: {
      id: params.id,
      label: params.label,
      selectionLabel: params.label,
      docsPath: `/channels/${params.id}`,
      blurb: `${params.label} messaging`,
      ...(params.hidden ? { setupless: true } : {}),
    },
    capabilities: { chatTypes: ["direct"] },
    config: {
      listAccountIds: () => (params.configured === false ? [] : ["default"]),
      resolveAccount: () => ({ accountId: "default" }),
    },
    outbound: {
      deliveryMode: "direct",
      sendText: async () => ({ channel: params.id, messageId: "m-1" }),
    },
  } as unknown as ChannelPlugin;
}

function makeDirectChannel(params: {
  id: string;
  label: string;
  available: boolean;
  reason?: string;
  hidden?: boolean;
}): NotificationChannel {
  return {
    id: params.id,
    declare: () => ({
      id: params.id,
      label: params.label,
      ...(params.hidden ? { hidden: true } : {}),
      addressing: {
        kind: "configured",
        fields: [{ key: "address", label: "Address" }],
        multiple: true,
      },
      payload: { content: "full", markdown: false },
      answering: { modes: ["text-reply"] },
      canUpdate: false,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => (params.available ? { ok: true } : { ok: false, reason: params.reason ?? "not_configured" }),
    deliver: async () => ({ ok: true }),
  };
}

afterEach(() => {
  clearNotificationChannelsForTests();
});

describe("notifications.channels.list gateway RPC (Step 2 / N-11)", () => {
  it("registers under READ_SCOPE, advertises in the hello frame, and declares instance project scope", () => {
    expect(coreGatewayHandlers["notifications.channels.list"]).toBeTypeOf("function");
    expect(listGatewayMethods()).toContain("notifications.channels.list");
    expect(resolveLeastPrivilegeOperatorScopesForMethod("notifications.channels.list")).toEqual(["operator.read"]);
    expect(authorizeOperatorScopesForMethod("notifications.channels.list", [READ_SCOPE])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod("notifications.channels.list", [WRITE_SCOPE])).toEqual({ allowed: true });
    expect(projectScopeOf("notifications.channels.list")).toEqual({ scope: "instance" });
  });

  it("sorts stably: in-app, push, available configured channels by label, then remaining plugins by label, hiding hidden channels by default", async () => {
    // Register deliberately out of order, matching mai's live state (0 phones registered,
    // browser offline, Email/Telegram/WhatsApp configured, Discord/Slack unconfigured).
    registerNotificationChannel(makeDirectChannel({ id: "slack", label: "Slack", available: false }));
    registerNotificationChannel(makeDirectChannel({ id: "whatsapp", label: "WhatsApp", available: true }));
    registerNotificationChannel(makeDirectChannel({ id: "email", label: "Email", available: true }));
    registerNotificationChannel(makeDirectChannel({ id: "discord", label: "Discord", available: false }));
    registerNotificationChannel(
      createPhoneNotificationChannel({
        hasPhone: () => false,
        notify: async () => false,
      }),
    );
    registerNotificationChannel(makeDirectChannel({ id: "telegram", label: "Telegram", available: true }));
    registerNotificationChannel(makeDirectChannel({ id: "mcp", label: "MCP", available: true, hidden: true }));
    registerNotificationChannel(
      createWebUiNotificationChannel({
        hasConnectedBrowser: () => false,
        emitAlert: () => {},
      }),
    );

    const visible = await invokeList();
    expect(visible.ok).toBe(true);
    const visibleChannels = visible.payload.channels as NotificationChannelDeclaration[];
    expect(visibleChannels.map((c) => c.id)).toEqual([
      "in-app",
      "push",
      "email",
      "telegram",
      "whatsapp",
      "discord",
      "slack",
    ]);
    expect(visibleChannels[0]).toMatchObject({
      id: "in-app",
      addressing: { kind: "self-registered", unit: "browser" },
      availability: { ok: false, reason: "no_browser_connected" },
      testable: true,
    });
    expect(visibleChannels[1]).toMatchObject({
      id: "push",
      addressing: { kind: "self-registered", unit: "device" },
      availability: { ok: false, reason: "no_phone_registered" },
      testable: true,
    });

    // includeHidden: true surfaces hidden channels without altering visible ordering rules.
    const withHidden = await invokeList({ includeHidden: true });
    expect(withHidden.ok).toBe(true);
    expect((withHidden.payload.channels as NotificationChannelDeclaration[]).map((c) => c.id)).toEqual([
      "in-app",
      "push",
      "email",
      "mcp",
      "telegram",
      "whatsapp",
      "discord",
      "slack",
    ]);

    // Synthetic channel registered later appears automatically in the available tier (D11).
    registerNotificationChannel(makeDirectChannel({ id: "pager-duty", label: "PagerDuty", available: true }));
    const withSynthetic = await invokeList();
    expect((withSynthetic.payload.channels as NotificationChannelDeclaration[]).map((c) => c.id)).toEqual([
      "in-app",
      "push",
      "email",
      "pager-duty",
      "telegram",
      "whatsapp",
      "discord",
      "slack",
    ]);
  });

  it("memoises config and runtime snapshot once per request across messaging plugins while staying fresh across requests", async () => {
    const plugins = [
      makeMessagingPlugin({ id: "telegram", label: "Telegram", configured: true }),
      makeMessagingPlugin({ id: "whatsapp", label: "WhatsApp", configured: true }),
      makeMessagingPlugin({ id: "email", label: "Email", configured: true }),
      makeMessagingPlugin({ id: "slack", label: "Slack", configured: false }),
      makeMessagingPlugin({ id: "discord", label: "Discord", configured: false }),
    ];

    let telegramHealth: "healthy" | "plugin-error" = "healthy";
    const getConfig = vi.fn(() => ({}) as PlayerOneConfig);
    const getRuntimeSnapshot = vi.fn(
      () =>
        ({
          channels: {},
          channelAccounts: {
            telegram: {
              default: {
                accountId: "default",
                enabled: true,
                configured: true,
                healthState: telegramHealth,
                ...(telegramHealth === "plugin-error" ? { lastError: "bot_token_revoked" } : {}),
              },
            },
            whatsapp: { default: { accountId: "default", enabled: true, configured: true } },
            email: { default: { accountId: "default", enabled: true, configured: true } },
          },
        }) as unknown as ChannelRuntimeSnapshot,
    );

    registerMessagingNotificationChannels({
      getConfig,
      getRuntimeSnapshot,
      listPlugins: () => plugins,
      send: async () => ({ ok: true }),
    });

    const first = await invokeList();
    expect(first.ok).toBe(true);
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(getRuntimeSnapshot).toHaveBeenCalledTimes(1);
    const firstChannels = first.payload.channels as NotificationChannelDeclaration[];
    expect(firstChannels.map((c) => c.id)).toEqual(["email", "telegram", "whatsapp", "discord", "slack"]);

    // Second request sees live availability update (memoisation is per request, never stale).
    telegramHealth = "plugin-error";
    const second = await invokeList();
    expect(second.ok).toBe(true);
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(getRuntimeSnapshot).toHaveBeenCalledTimes(2);
    const secondChannels = second.payload.channels as NotificationChannelDeclaration[];
    expect(secondChannels.map((c) => c.id)).toEqual(["email", "whatsapp", "discord", "slack", "telegram"]);
    expect(secondChannels.find((c) => c.id === "telegram")?.availability).toEqual({
      ok: false,
      reason: "bot_token_revoked",
    });
  });
});
