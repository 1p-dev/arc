/**
 * Verifier attribution for operator channel configuration writes (T-2fc70f194207):
 *
 * - `operator_channel_config` tool (action=set) stamps `verifiedBy = "agent:<id>"`,
 *   matching `contacts_manage`, so an agent can add a row without vouching for it as
 *   the operator's own (`readOperatorChannelConfig` and `isOperatorChannelConfigSender`
 *   omit it until the operator verifies it, while `listUnverifiedOperatorChannelRows`
 *   surfaces it). Untouched operator-owned rows stay `"operator"`.
 * - `operator.setConfig` stamps `verifiedBy = "operator"` only when called over an
 *   operator-authenticated UI connection (`isOperatorChatConnection`). Non-operator
 *   connections (CLI/backend/API key/non-owner app) never stamp `"operator"`.
 * - `operator.setConfig` answers only to the owner flag (`isOwnerOperatorCaller`): a
 *   write-only device, an API key without the owner switch, an app no owner minted and a
 *   request with no connection are refused and write nothing.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const canonOverride = vi.hoisted(() => ({
  canonical: null as string | null,
  legacy: null as string | null,
}));

vi.mock("../../canon/paths.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../canon/paths.js")>();
  return {
    ...orig,
    playerOneStatePath: (...parts: string[]) =>
      parts.length === 1 && parts[0] === "operator.json" && canonOverride.canonical
        ? canonOverride.canonical
        : orig.playerOneStatePath(...parts),
    playerOneConfigHomePath: (...parts: string[]) =>
      parts.length === 1 && parts[0] === "operator.json" && canonOverride.legacy
        ? canonOverride.legacy
        : orig.playerOneConfigHomePath(...parts),
  };
});

import { createOperatorChannelConfigTool } from "../../agents/tools/operator/channel-config.js";
import { getContact } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { isOperatorChannelConfigSender } from "../../infra/exec-approval-chat-approver.js";
import {
  clearNotificationChannelsForTests,
  registerNotificationChannel,
  type NotificationChannel,
} from "../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import {
  listUnverifiedOperatorChannelRows,
  readOperatorChannelConfig,
  writeOperatorChannelConfig,
  type OperatorChannelConfigPaths,
} from "./store.js";

function makeConfiguredStub(id: string, primaryKey: string): NotificationChannel {
  return {
    id,
    declare: () => ({
      id,
      label: id,
      addressing: {
        kind: "configured",
        fields: [
          { key: primaryKey, label: primaryKey },
          { key: "account", label: "Account", optional: true },
          { key: "label", label: "Label", optional: true },
        ],
        multiple: true,
      },
      payload: { content: "full", markdown: false },
      answering: { modes: ["text-reply"] },
      canUpdate: false,
      navigation: { openItem: false, openChat: false, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => ({ ok: true }),
    deliver: async () => ({ ok: true }),
  };
}

function makeClient(
  opts: {
    id?: string;
    mode?: string;
    role?: string;
    scopes?: string[];
    internal?: Record<string, unknown>;
  } = {},
): GatewayClient {
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: opts.role ?? "operator",
      scopes: opts.scopes ?? ["operator.read", "operator.write"],
      client: { id: opts.id ?? "player-one-control-ui", mode: opts.mode ?? "ui", version: "1", platform: "web" },
    },
    ...(opts.internal ? { internal: opts.internal } : {}),
  } as GatewayClient;
}

describe("operator channel config verifiedBy attribution (T-2fc70f194207)", () => {
  let tmpDir: string;
  let paths: OperatorChannelConfigPaths;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-op-cfg-verifier-"));
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    paths = {
      canonical: path.join(tmpDir, "state", "operator.json"),
      legacy: path.join(tmpDir, "home", "operator.json"),
    };
    canonOverride.canonical = paths.canonical;
    canonOverride.legacy = paths.legacy;
    clearNotificationChannelsForTests();
    registerNotificationChannel(makeConfiguredStub("telegram", "chat_id"));
    registerNotificationChannel(makeConfiguredStub("slack", "user_id"));
  });

  afterEach(() => {
    canonOverride.canonical = null;
    canonOverride.legacy = null;
    clearNotificationChannelsForTests();
    closeOrchestrationDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("operator_channel_config tool adds a row with verifiedBy='agent:<id>' instead of 'operator'", async () => {
    const tool = createOperatorChannelConfigTool("main", "agent:main:main");
    const res = await tool.execute("call-1", {
      action: "set",
      channels: {
        telegram: { chat_id: "5551234", account: "tg-main" },
      },
    });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ message: "Operator channel config updated." });

    const card = getContact(ensureOperatorCard().id)!;
    const row = card.channels.find((c) => c.channel === "telegram" && c.address === "5551234");
    expect(row).toMatchObject({
      channel: "telegram",
      address: "5551234",
      account: "tg-main",
      verified: true,
      verifiedBy: "agent:main",
    });

    // Not operator-vouched: omitted from readOperatorChannelConfig and approval identity, surfaced as unverified.
    expect(readOperatorChannelConfig(paths).channels).toEqual({});
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "tg-main",
        senderId: "5551234",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
    expect(listUnverifiedOperatorChannelRows()).toEqual([
      expect.objectContaining({
        channel: "telegram",
        address: "5551234",
        verified: true,
        verifiedBy: "agent:main",
      }),
    ]);
  });

  it("operator_channel_config tool falls back to 'agent:unknown' when agentId is omitted", async () => {
    const tool = createOperatorChannelConfigTool();
    await tool.execute("call-unknown", {
      action: "set",
      channels: {
        slack: { user_id: "U_AGENT_ADDED" },
      },
    });

    const card = getContact(ensureOperatorCard().id)!;
    const row = card.channels.find((c) => c.channel === "slack" && c.address === "U_AGENT_ADDED");
    expect(row).toMatchObject({
      verified: true,
      verifiedBy: "agent:unknown",
    });
  });

  it("operator_channel_config preserves existing untouched operator-verified rows while stamping new rows as agent:<id>", async () => {
    await writeOperatorChannelConfig({ channels: { telegram: [{ chat_id: "100001", account: "tg-main" }] } }, paths, {
      verifiedBy: "operator",
    });

    const tool = createOperatorChannelConfigTool("helper", "agent:helper:main");
    await tool.execute("call-add-slack", {
      action: "set",
      channels: {
        slack: { user_id: "U_NEW" },
      },
    });

    const card = getContact(ensureOperatorCard().id)!;
    expect(card.channels.find((c) => c.channel === "telegram" && c.address === "100001")).toMatchObject({
      verified: true,
      verifiedBy: "operator",
    });
    expect(card.channels.find((c) => c.channel === "slack" && c.address === "U_NEW")).toMatchObject({
      verified: true,
      verifiedBy: "agent:helper",
    });
  });

  it("operator.setConfig from an operator-authenticated UI connection stamps verifiedBy='operator' and promotes agent rows", async () => {
    // First, agent adds a row -> verifiedBy = "agent:main".
    const tool = createOperatorChannelConfigTool("main", "agent:main:main");
    await tool.execute("call-agent", {
      action: "set",
      channels: {
        telegram: { chat_id: "777888", account: "tg-main" },
      },
    });
    expect(readOperatorChannelConfig(paths).channels).toEqual({});

    // Then, operator saves via Admin > Alerts UI -> promoted to verifiedBy = "operator".
    const respond = vi.fn();
    await operatorHandlers["operator.setConfig"]({
      client: makeClient({ scopes: ["operator.admin", "operator.write"] }),
      params: {
        channels: {
          telegram: [{ chat_id: "777888", account: "tg-main" }],
          slack: [{ user_id: "U_OP_UI", account: "sl-main" }],
        },
      },
      respond,
      req: {} as never,
      context: {} as never,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.anything());

    const card = getContact(ensureOperatorCard().id)!;
    expect(card.channels.find((c) => c.channel === "telegram" && c.address === "777888")).toMatchObject({
      verified: true,
      verifiedBy: "operator",
    });
    expect(card.channels.find((c) => c.channel === "slack" && c.address === "U_OP_UI")).toMatchObject({
      verified: true,
      verifiedBy: "operator",
    });
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        accountId: "tg-main",
        senderId: "777888",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(true);
    expect(listUnverifiedOperatorChannelRows()).toEqual([]);
  });

  it("operator.setConfig from the owner's shared-token CLI writes, but never stamps 'operator'", async () => {
    const respond = vi.fn();
    await operatorHandlers["operator.setConfig"]({
      client: makeClient({ id: "cli", mode: "cli", scopes: ["operator.admin", "operator.write"] }),
      params: { channels: { telegram: [{ chat_id: "111001" }] } },
      respond,
      req: {} as never,
      context: {} as never,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.anything());
    const card = getContact(ensureOperatorCard().id)!;
    expect(card.channels.find((c) => c.channel === "telegram" && c.address === "111001")).toMatchObject({
      verified: true,
      verifiedBy: "agent:cli",
    });
    expect(
      isOperatorChannelConfigSender({
        channel: "telegram",
        senderId: "111001",
        readConfig: () => readOperatorChannelConfig(paths),
      }),
    ).toBe(false);
  });

  it("operator.setConfig refuses every caller without the owner flag, and the operator's rows stay", async () => {
    const owner = vi.fn();
    await operatorHandlers["operator.setConfig"]({
      client: makeClient({ scopes: ["operator.admin", "operator.write"] }),
      params: { channels: { telegram: [{ chat_id: "777888" }] } },
      respond: owner,
      req: {} as never,
      context: {} as never,
      isWebchatConnect: () => false,
    });
    expect(owner).toHaveBeenCalledWith(true, expect.anything());

    const cases: Array<{ name: string; client: GatewayClient | null }> = [
      { name: "write-only device", client: makeClient() },
      {
        name: "API key caller without the owner switch",
        client: makeClient({
          internal: {
            apiKeyCaller: {
              keyId: "ak_test",
              contactId: "c-1",
              displayName: "Harness",
              scopes: [],
              allowedMethods: new Set(["operator.setConfig"]),
            },
          },
        }),
      },
      {
        name: "app no owner minted",
        client: makeClient({
          internal: {
            app: {
              source: "arc",
              name: "third-party",
              title: "Third Party",
              credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- test mark
              mintedByOwner: false,
            },
          },
        }),
      },
      { name: "null client", client: null },
    ];

    for (const tc of cases) {
      const respond = vi.fn();
      // Dropping the channel would delete the operator's verified row (`writeOperatorChannelConfig`).
      await operatorHandlers["operator.setConfig"]({
        client: tc.client,
        params: { channels: { telegram: null }, inboxHoldMinutes: 30 },
        respond,
        req: {} as never,
        context: {} as never,
        isWebchatConnect: () => false,
      });
      expect(respond, tc.name).toHaveBeenCalledWith(false, expect.objectContaining({ error: "owner_only" }));
      expect(readOperatorChannelConfig(paths).channels, tc.name).toMatchObject({
        telegram: [expect.objectContaining({ chat_id: "777888" })],
      });
    }
  });
});
