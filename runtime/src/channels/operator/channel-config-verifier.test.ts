/**
 * Verifier attribution for operator channel configuration writes (T-2fc70f194207):
 *
 * - `operator_channel_config` tool (action=set) stamps `verifiedBy = "agent:<id>"`,
 *   matching `contacts_manage`, so an agent can add a row without vouching for it as
 *   the operator's own (`readOperatorChannelConfig` and `isOperatorChannelConfigSender`
 *   omit it until the operator verifies it, while `listUnverifiedOperatorChannelRows`
 *   surfaces it). Untouched operator-owned rows stay `"operator"`.
 * - `operator_channel_config` action=clear of a channel the operator verified, or a set that
 *   removes or changes one of their targets, asks the operator on a card and writes only on
 *   their yes; the card is raised only when a verified target is removed or changed.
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
import { clearTakeOnCardsForTest, type TakeOnCardPendingDeps } from "../../agents/tools/policy/take-on-card.js";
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
import { normaliseChannelTargets, type OperatorChannelTargets } from "./registry.js";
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
    clearTakeOnCardsForTest();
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

  it("operator_channel_config names a target's account inside the target, as its channels parameter says", async () => {
    const tool = createOperatorChannelConfigTool("main", "agent:main:main");
    expect(tool.parameters.properties.channels.description).toContain("account: 'work'");
    await tool.execute("call-account", {
      action: "set",
      channels: {
        slack: [
          { user_id: "U_ONE", account: "work" },
          { user_id: "U_TWO", accountId: "home" },
        ],
      },
    });

    const card = getContact(ensureOperatorCard().id)!;
    expect(card.channels.find((c) => c.address === "U_ONE")).toMatchObject({ channel: "slack", account: "work" });
    expect(card.channels.find((c) => c.address === "U_TWO")).toMatchObject({ channel: "slack", account: "home" });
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
  /** The operator's channels and routing as the tool reads them, typed for the reads below. */
  function operatorConfig(): { channels: OperatorChannelTargets; routing: Record<string, string[]> } {
    const doc = readOperatorChannelConfig(paths);
    return { channels: normaliseChannelTargets(doc.channels), routing: doc.routing ?? {} };
  }

  /** A card the test answers by hand, and the notes the asking chat got. */
  function cardRig() {
    const lines: string[] = [];
    const answers: Array<(yes: boolean | null) => void> = [];
    const notes: string[] = [];
    const deps: TakeOnCardPendingDeps = {
      askOperator: (ask) => {
        lines.push(ask.line);
        return new Promise<boolean | null>((resolve) => answers.push(resolve));
      },
      askingOrigin: () => ({ origin: "operator", passedOn: false }),
      deliverNote: async (params) => {
        notes.push(String((params.input as { text?: unknown }).text));
      },
      recordNote: async (params) => {
        notes.push(params.text);
      },
    };
    const answer = async (yes: boolean | null) => {
      answers.shift()?.(yes);
      await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0));
    };
    return { deps, lines, notes, answer };
  }

  async function seedOperatorTelegram(): Promise<void> {
    await writeOperatorChannelConfig(
      {
        channels: { telegram: [{ chat_id: "100001", account: "tg-main" }] },
        routing: { urgent: ["telegram", "in-app"] },
      },
      paths,
      { verifiedBy: "operator" },
    );
  }

  it("operator_channel_config clear of an operator-verified channel asks on a card and removes nothing before the yes", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { runId: "run-1", card: rig.deps });

    const res = JSON.parse(
      (await tool.execute("call-clear", { action: "clear", channel: "telegram" })).content[0].text,
    );
    expect(res).toMatchObject({ channel: "telegram", pending: true });
    expect(res.removed).toBeUndefined();
    expect(rig.lines).toEqual([
      'Let agent "main" remove your "telegram" alert channel (1 target you verified)? Alerts will stop going there.',
    ]);
    expect(operatorConfig().channels.telegram).toHaveLength(1);

    await rig.answer(true);
    expect(rig.notes[0]).toContain('the change to the "telegram" channel is made');
    const after = operatorConfig();
    expect(after.channels.telegram).toBeUndefined();
    expect(after.routing.urgent).toEqual(["in-app"]);
  });

  it("operator_channel_config clear finds the operator's channel whatever the case of its name", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
    const res = JSON.parse(
      (await tool.execute("call-clear", { action: "clear", channel: " Telegram" })).content[0].text,
    );
    expect(res).toMatchObject({ channel: "telegram", pending: true });
    expect(operatorConfig().channels.telegram).toHaveLength(1);
  });

  it("operator_channel_config clear keeps the operator's channel when the operator says no or does not answer", async () => {
    await seedOperatorTelegram();
    for (const reply of [false, null]) {
      const rig = cardRig();
      const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
      await tool.execute("call-clear", { action: "clear", channel: "telegram" });
      await rig.answer(reply);
      expect(rig.notes[0]).toContain("Nothing was changed in");
      expect(operatorConfig().channels.telegram).toHaveLength(1);
    }
  });

  it("operator_channel_config clear on the yes removes nothing if the channel changed since the card was raised", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
    await tool.execute("call-clear", { action: "clear", channel: "telegram" });
    // The operator adds a second target while the card waits.
    await writeOperatorChannelConfig(
      { channels: { telegram: [{ chat_id: "100001", account: "tg-main" }, { chat_id: "100002" }] } },
      paths,
      { verifiedBy: "operator" },
    );
    await rig.answer(true);
    expect(rig.notes[0]).toContain("changed since you asked");
    expect(operatorConfig().channels.telegram).toHaveLength(2);
  });

  it("operator_channel_config clear of a channel with no operator-verified targets raises no card", async () => {
    await writeOperatorChannelConfig({ routing: { urgent: ["slack", "in-app"] } }, paths, { verifiedBy: "operator" });
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
    const res = JSON.parse((await tool.execute("call-clear", { action: "clear", channel: "slack" })).content[0].text);
    expect(res).toMatchObject({ removed: "slack" });
    expect(rig.lines).toEqual([]);
    expect(operatorConfig().routing.urgent).toEqual(["in-app"]);
  });

  it("operator_channel_config clear with no chat to ask in refuses and removes nothing", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", undefined, { card: rig.deps });
    const res = JSON.parse(
      (await tool.execute("call-clear", { action: "clear", channel: "telegram" })).content[0].text,
    );
    expect(res).toMatchObject({ error: "operator_unavailable" });
    expect(rig.lines).toEqual([]);
    expect(operatorConfig().channels.telegram).toHaveLength(1);
  });

  it("operator.setConfig clearing a channel (the operator's own clear) removes it at once, with no card", async () => {
    await seedOperatorTelegram();
    const respond = vi.fn();
    await operatorHandlers["operator.setConfig"]({
      client: makeClient({ scopes: ["operator.admin", "operator.write"] }),
      params: { channels: { telegram: null } },
      respond,
      req: {} as never,
      context: {} as never,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.anything());
    expect(operatorConfig().channels.telegram).toBeUndefined();
  });
  it("operator_channel_config set that drops an operator-verified channel with null asks on a card first", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
    const res = JSON.parse(
      (await tool.execute("call-set", { action: "set", channels: { telegram: null } })).content[0].text,
    );
    expect(res).toMatchObject({ pending: true });
    expect(rig.lines).toEqual([
      'Let agent "main" remove or change 1 alert target you verified on "telegram"? Alerts may stop going there.',
    ]);
    expect(operatorConfig().channels.telegram).toHaveLength(1);

    await rig.answer(true);
    expect(rig.notes[0]).toContain("the change to the alert channels is made");
    expect(operatorConfig().channels.telegram).toBeUndefined();
  });

  it("operator_channel_config set that replaces or changes an operator-verified target keeps it unless the operator says yes", async () => {
    await seedOperatorTelegram();
    const attempts: Array<Record<string, unknown>> = [
      { telegram: [{ chat_id: "999999" }] },
      { telegram: { chat_id: "999999" } },
      { telegram: [] },
      { telegram: { chat_id: "100001", account: "tg-other" } },
      { Telegram: { chat_id: "100001", account: "tg-other" } },
      { " TELEGRAM ": null },
      // An unchanged copy beside a changed one at the same address: the store still restamps the row.
      {
        telegram: [
          { chat_id: "100001", account: "tg-main" },
          { chat_id: "100001", account: "tg-other" },
        ],
      },
      {
        telegram: [
          { chat_id: "100001", account: "tg-other" },
          { chat_id: "100001", account: "tg-main" },
        ],
      },
      {
        telegram: [
          { chat_id: "100001", account: "tg-main" },
          { chat_id: " 100001 ", label: "x" },
        ],
      },
    ];
    for (const channels of attempts) {
      const rig = cardRig();
      const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
      const res = JSON.parse((await tool.execute("call-set", { action: "set", channels })).content[0].text);
      expect(res, JSON.stringify(channels)).toMatchObject({ pending: true });
      await rig.answer(false);
      expect(rig.notes[0]).toContain("Nothing was changed in");
      expect(operatorConfig().channels.telegram, JSON.stringify(channels)).toEqual([
        { chat_id: "100001", account: "tg-main" },
      ]);
    }
  });

  it("operator_channel_config set on the yes writes nothing, routing included, if the operator's targets changed meanwhile", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
    await tool.execute("call-set", { action: "set", channels: { telegram: null }, routing: { low: ["telegram"] } });
    expect(operatorConfig().routing.low ?? []).not.toContain("telegram");
    await writeOperatorChannelConfig(
      { channels: { telegram: [{ chat_id: "100001", account: "tg-main" }, { chat_id: "100002" }] } },
      paths,
      { verifiedBy: "operator" },
    );
    await rig.answer(true);
    expect(rig.notes[0]).toContain("changed since you asked");
    const after = operatorConfig();
    expect(after.channels.telegram).toHaveLength(2);
    expect(after.routing.low ?? []).not.toContain("telegram");
  });

  it("operator_channel_config set that keeps every verified target unchanged raises no card", async () => {
    await seedOperatorTelegram();
    const rig = cardRig();
    const tool = createOperatorChannelConfigTool("main", "agent:main:main", { card: rig.deps });
    const res = JSON.parse(
      (
        await tool.execute("call-set", {
          action: "set",
          channels: { telegram: [{ chat_id: "100001", account: "tg-main" }, { chat_id: "100002" }] },
          routing: { low: ["telegram"] },
        })
      ).content[0].text,
    );
    expect(res).toMatchObject({ message: "Operator channel config updated." });
    expect(rig.lines).toEqual([]);
    const after = operatorConfig();
    expect(after.channels.telegram).toEqual([{ chat_id: "100001", account: "tg-main" }]);
    expect(after.routing.low).toEqual(["telegram"]);
  });
});
