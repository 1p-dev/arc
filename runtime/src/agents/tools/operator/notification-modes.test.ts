import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeOperatorChannelConfig } from "../../../channels/operator/store.js";
import { addChannel, ensureMainList, MAIN_LIST_ID } from "../../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../../flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelRegistryForTests,
  createWebUiNotificationChannel,
  getActiveContactMode,
  registerNotificationChannel,
  resetContactModesEventsForTests,
  resetContactModesStoreForTests,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, openOrchestrationDb } from "../../../player-one-db/orchestration-db.js";
import { resetConfirmTokensForTests } from "../../confirm/tokens.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { SANDBOX_BUILTINS, SUPPORT_TOOLS, TOOLS_ANY_ACTIVE } from "../policy/agent-tool-groups.js";
import { createNotificationModesTool } from "./notification-modes.js";

function parseResult(result: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

function extractConfirmToken(message: string): string {
  const match = /confirm:\s*"([^"]+)"/.exec(message);
  if (!match?.[1]) {
    throw new Error(`Expected confirm token in message: ${message}`);
  }
  return match[1];
}

function registerMaiTestChannels(options?: { readonly phoneAvailable?: boolean }): void {
  registerNotificationChannel(
    createWebUiNotificationChannel({
      hasConnectedBrowser: () => true,
      emitAlert: () => {},
    }),
  );
  registerNotificationChannel({
    id: "push",
    declare: () => ({
      id: "push",
      label: "Phone",
      addressing: { kind: "self-registered", deviceKind: "phone" },
      payload: { content: "pointer-or-preview", markdown: false },
      answering: { modes: ["open-item", "buttons"], maxOptionButtons: 3, buttonDispatch: "gateway-rpc" },
      canUpdate: false,
      navigation: { openItem: true, openChat: true, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () =>
      options?.phoneAvailable ? { ok: true } : { ok: false, reason: "no_phone_registered" },
    deliver: async () => ({ ok: Boolean(options?.phoneAvailable) }),
  });
  for (const [id, label] of [
    ["telegram", "Telegram"],
    ["email", "Email"],
    ["whatsapp", "WhatsApp"],
  ] as const) {
    registerNotificationChannel({
      id,
      declare: () => ({
        id,
        label,
        addressing: { kind: "configured", fields: [{ key: "address", label: "Address" }] },
        payload: { content: "full", markdown: true },
        answering: { modes: ["reply"], buttonDispatch: "none" },
        canUpdate: id === "telegram",
        navigation: { openItem: false, openChat: false, openFreshChat: false },
        testable: true,
      }),
      canDeliverNow: () => ({ ok: true }),
      deliver: async () => ({ ok: true }),
    });
  }
}

async function seedMaiOperatorCard(): Promise<string> {
  ensureMainList();
  const op = ensureOperatorCard();
  await writeOperatorChannelConfig({
    channels: {
      telegram: [{ chat_id: "tg-main-1", account: "main" }],
      email: [{ to: "primary@example.test", account: "primary", label: "primary" }], // pii-ok: synthetic test address
      whatsapp: [{ jid: "wa-main-1@s.whatsapp.net" }],
    },
    routing: {
      urgent: ["telegram", "in-app"],
      normal: ["telegram", "in-app"],
      low: ["telegram", "in-app"],
    },
  });
  // Secondary email row: verified=1, verifiedBy=null (matches mai's real unvouched row).
  addChannel({
    contactId: op.id,
    listId: MAIN_LIST_ID,
    channel: "email",
    address: "secondary@example.test", // pii-ok: synthetic test address
    verified: true,
    verifiedBy: null,
  });
  return op.id;
}

describe("notification_modes tool (N-09)", () => {
  beforeEach(async () => {
    closeOrchestrationDb();
    openOrchestrationDb({ path: ":memory:" });
    clearNotificationChannelRegistryForTests();
    resetContactModesStoreForTests();
    resetContactModesEventsForTests();
    resetConfirmTokensForTests();
    resetRunTurnOriginsForTest();
    registerMaiTestChannels({ phoneAvailable: false });
    await seedMaiOperatorCard();
  });

  afterEach(() => {
    resetRunTurnOriginsForTest();
    resetConfirmTokensForTests();
    clearNotificationChannelRegistryForTests();
    resetContactModesStoreForTests();
    resetContactModesEventsForTests();
    closeOrchestrationDb();
  });

  it("is offered to active non-sandboxed agents and withheld from sandboxed/support agents", () => {
    expect(TOOLS_ANY_ACTIVE).toContain("notification_modes");
    expect(SUPPORT_TOOLS).not.toContain("notification_modes");
    expect(SANDBOX_BUILTINS).not.toContain("notification_modes");
  });

  it("reads the operator's card rows, modes, and active mode via action=get", async () => {
    const tool = createNotificationModesTool({
      agentId: "main",
      sessionKey: "agent:main:aa:test-get",
      runId: "run-get-1",
    });
    const res = parseResult(await tool.execute("call-1", { action: "get" }));

    expect(res.ok).toBe(true);
    expect((res.active as { modeName: string }).modeName).toBe("Current");
    const modeNames = (res.modes as Array<{ name: string }>).map((m) => m.name);
    expect(modeNames).toEqual(expect.arrayContaining(["Current", "Work", "Home", "Travelling", "Sleep"]));
    const channelIds = (res.channels as Array<{ channel: string }>).map((c) => c.channel);
    expect(channelIds).toEqual(expect.arrayContaining(["in-app", "push", "telegram", "email", "whatsapp"]));
  });

  it("switches to Sleep in one call with zero confirm on an operator-started turn and includes the A4 non-replay note", async () => {
    const release = holdRunTurnOrigin("run-op-sleep", { origin: "operator" }, "agent:main:aa:op-chat");
    try {
      const tool = createNotificationModesTool({
        agentId: "main",
        sessionKey: "agent:main:aa:op-chat",
        runId: "run-op-sleep",
      });
      const res = parseResult(await tool.execute("call-1", { action: "switch", mode: "sleep" }));

      expect(res.ok).toBe(true);
      expect((res.active as { modeId: string; modeName: string; setBy: { kind: string } }).modeId).toBe("sleep");
      expect((res.active as { modeName: string }).modeName).toBe("Sleep");
      expect((res.active as { setBy: { kind: string } }).setBy.kind).toBe("agent");
      expect(typeof res.tellPerson).toBe("string");
      expect(String(res.tellPerson)).toContain("Sleep");
      expect(String(res.note ?? "")).toMatch(/escalat|re-?sent|replay/i);
      expect(getActiveContactMode()?.modeId).toBe("sleep");
    } finally {
      release();
    }
  });

  it("supports timed one-off overrides without saving a mode and restores the previous mode on end", async () => {
    const release = holdRunTurnOrigin("run-op-override", { origin: "operator" }, "agent:main:aa:op-chat");
    try {
      const tool = createNotificationModesTool({
        agentId: "main",
        sessionKey: "agent:main:aa:op-chat",
        runId: "run-op-override",
      });
      const switched = parseResult(
        await tool.execute("call-1", {
          action: "switch",
          forMinutes: 60,
          override: {
            name: "Email only",
            routing: {
              urgent: { channels: ["email"], strategy: "all-at-once" },
              normal: { channels: ["email"], strategy: "best-one" },
              low: { channels: [], strategy: "all-at-once" },
            },
          },
        }),
      );
      expect(switched.ok).toBe(true);
      const active = switched.active as { modeId: string | null; modeName: string; endsAt?: string };
      expect(active.modeId).toBeNull();
      expect(active.modeName).toBe("Email only");
      expect(typeof active.endsAt).toBe("string");

      const ended = parseResult(await tool.execute("call-2", { action: "end" }));
      expect(ended.ok).toBe(true);
      expect(ended.ended).toBe(true);
      expect((ended.active as { modeId: string }).modeId).toBe("current");
    } finally {
      release();
    }
  });

  it("requires a bound confirm token + reason when a non-operator turn switches mode, and rejects replays or other runs", async () => {
    const releaseContact = holdRunTurnOrigin("run-contact-1", { origin: "direct" }, "agent:main:telegram:direct:999");
    const releaseOther = holdRunTurnOrigin("run-contact-2", { origin: "direct" }, "agent:main:telegram:direct:999");
    try {
      const tool = createNotificationModesTool({
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:999",
        runId: "run-contact-1",
      });

      // 1. First call returns confirm_required and writes nothing.
      const first = parseResult(await tool.execute("c1", { action: "switch", mode: "Sleep" }));
      expect(first.ok).toBe(false);
      expect(first.error).toBe("confirm_required");
      expect(getActiveContactMode()?.modeId).toBe("current");
      const token = extractConfirmToken(String(first.message)); // secret-scan-ok: test confirm token

      // 2. Missing reason returns confirm_reason_required and does NOT spend the token.
      const noReason = parseResult(await tool.execute("c2", { action: "switch", mode: "Sleep", confirm: token }));
      expect(noReason.ok).toBe(false);
      expect(noReason.error).toBe("confirm_reason_required");
      expect(getActiveContactMode()?.modeId).toBe("current");

      // 3. Another run cannot spend the token.
      const otherRunTool = createNotificationModesTool({
        agentId: "main",
        sessionKey: "agent:main:telegram:direct:999",
        runId: "run-contact-2",
      });
      const stolen = parseResult(
        await otherRunTool.execute("c3", {
          action: "switch",
          mode: "Sleep",
          confirm: token,
          reason: "trying from another run",
        }),
      );
      expect(stolen.ok).toBe(false);
      expect(stolen.error).toBe("confirm_required");

      // 4. Same call with token + reason succeeds.
      const confirmed = parseResult(
        await tool.execute("c4", {
          action: "switch",
          mode: "Sleep",
          confirm: token,
          reason: "Operator asked from a relayed message to silence non-urgent alerts",
        }),
      );
      expect(confirmed.ok).toBe(true);
      expect(getActiveContactMode()?.modeId).toBe("sleep");

      // 5. Replaying the spent token is refused.
      const replay = parseResult(
        await tool.execute("c5", {
          action: "switch",
          mode: "Sleep",
          confirm: token,
          reason: "replaying old token",
        }),
      );
      expect(replay.ok).toBe(false);
      expect(replay.error).toBe("confirm_required");
    } finally {
      releaseContact();
      releaseOther();
    }
  });

  it("requires confirm even on an operator turn when the switch would leave Urgent with nowhere to go", async () => {
    const release = holdRunTurnOrigin("run-op-silent", { origin: "operator" }, "agent:main:aa:op-chat");
    try {
      const tool = createNotificationModesTool({
        agentId: "main",
        sessionKey: "agent:main:aa:op-chat",
        runId: "run-op-silent",
      });
      const silentOverride = {
        name: "Total silence",
        routing: {
          urgent: { channels: [], strategy: "all-at-once" },
          normal: { channels: [], strategy: "all-at-once" },
          low: { channels: [], strategy: "all-at-once" },
        },
      };
      const first = parseResult(await tool.execute("c1", { action: "switch", override: silentOverride }));
      expect(first.ok).toBe(false);
      expect(first.error).toBe("confirm_required");
      expect(String(first.message)).toMatch(/urgent/i);
      expect(getActiveContactMode()?.modeId).toBe("current");

      const token = extractConfirmToken(String(first.message)); // secret-scan-ok: test confirm token
      const confirmed = parseResult(
        await tool.execute("c2", {
          action: "switch",
          override: silentOverride,
          confirm: token,
          reason: "Operator explicitly asked for total silence during a flight",
        }),
      );
      expect(confirmed.ok).toBe(true);
      expect((confirmed.warnings as Array<{ code: string }>).some((w) => w.code === "urgent_goes_nowhere")).toBe(true);
      expect(getActiveContactMode()?.modeName).toBe("Total silence");
    } finally {
      release();
    }
  });

  it("saves a custom mode with an urgent_goes_nowhere warning (not a refusal, A8) on an operator turn, and deletes it", async () => {
    const release = holdRunTurnOrigin("run-op-save", { origin: "operator" }, "agent:main:aa:op-chat");
    try {
      const tool = createNotificationModesTool({
        agentId: "main",
        sessionKey: "agent:main:aa:op-chat",
        runId: "run-op-save",
      });
      const saved = parseResult(
        await tool.execute("c1", {
          action: "save",
          name: "Flight",
          routing: {
            urgent: { channels: ["push"], strategy: "all-at-once" }, // 0 phones on mai -> urgent_goes_nowhere warning
            normal: { channels: [], strategy: "all-at-once" },
            low: { channels: [], strategy: "all-at-once" },
          },
          instructions: "Keep replies brief while flying.",
        }),
      );
      expect(saved.ok).toBe(true);
      const mode = saved.mode as { id: string; name: string };
      expect(mode.name).toBe("Flight");
      expect((saved.warnings as Array<{ code: string }>).some((w) => w.code === "urgent_goes_nowhere")).toBe(true);

      const deleted = parseResult(await tool.execute("c2", { action: "delete", modeId: mode.id }));
      expect(deleted.ok).toBe(true);
      expect(deleted.deleted).toBe(true);
    } finally {
      release();
    }
  });
});
