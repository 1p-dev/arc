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
      client: makeClient(),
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

  it("operator.setConfig from non-operator connections (CLI, API key, non-owner app, null) never stamps 'operator'", async () => {
    const cases: Array<{ name: string; client: GatewayClient | null; address: string; expectedVerifier: string }> = [
      {
        name: "shared-token CLI",
        client: makeClient({ id: "cli", mode: "cli", scopes: ["operator.admin", "operator.write"] }),
        address: "111001",
        expectedVerifier: "agent:cli",
      },
      {
        name: "API key caller",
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
        address: "111002",
        expectedVerifier: "api-key:ak_test",
      },
      {
        name: "non-owner app",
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
        address: "111003",
        expectedVerifier: "agent:player-one-control-ui",
      },
      {
        name: "null client",
        client: null,
        address: "111004",
        expectedVerifier: "agent:unknown",
      },
    ];

    for (const tc of cases) {
      const respond = vi.fn();
      await operatorHandlers["operator.setConfig"]({
        client: tc.client,
        params: { channels: { telegram: [{ chat_id: tc.address }] } },
        respond,
        req: {} as never,
        context: {} as never,
        isWebchatConnect: () => false,
      });
      expect(respond, tc.name).toHaveBeenCalledWith(true, expect.anything());

      const card = getContact(ensureOperatorCard().id)!;
      const row = card.channels.find((c) => c.channel === "telegram" && c.address === tc.address);
      expect(row, tc.name).toMatchObject({
        verified: true,
        verifiedBy: tc.expectedVerifier,
      });
      expect(row?.verifiedBy, tc.name).not.toBe("operator");
      expect(
        isOperatorChannelConfigSender({
          channel: "telegram",
          senderId: tc.address,
          readConfig: () => readOperatorChannelConfig(paths),
        }),
        tc.name,
      ).toBe(false);
    }
  });
});
