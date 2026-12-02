import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeOperatorChannelConfig } from "../../../channels/operator/store.js";
import { addChannel } from "../../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../../flowdown/runtime/operator-card.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  getActiveContactMode,
  registerNotificationChannel,
} from "../../../notifications/index.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../../player-one-db/orchestration-store.js";
import { clearConfirmTokensForTest } from "../../confirm/tokens.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { SANDBOX_BUILTINS, SUPPORT_TOOLS } from "../policy/agent-groups-access.js";
import { TOOLS_ANY_ACTIVE } from "../policy/agent-tool-groups.js";
import { createNotificationModesTool } from "./notification-modes.js";

function parseResult(result: { content: Array<{ type: string; text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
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
      addressing: { kind: "self-registered", unit: "device" },
      payload: { content: "pointer-or-preview", markdown: false },
      answering: { modes: ["open-item", "buttons"], maxOptionButtons: 3, buttonDispatch: "gateway-rpc" },
      canUpdate: false,
      navigation: { openItem: true, openChat: true, openFreshChat: false },
      testable: true,
    }),
    canDeliverNow: () => (options?.phoneAvailable ? { ok: true } : { ok: false, reason: "no_phone_registered" }),
    deliver: async () => (options?.phoneAvailable ? { ok: true } : { ok: false, error: "no_phone_registered" }),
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
        addressing: { kind: "configured", fields: [{ key: "address", label: "Address" }], multiple: true },
        payload: { content: "full", markdown: true },
        answering: { modes: ["text-reply"] },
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
    channel: "email",
    address: "secondary@example.test", // pii-ok: synthetic test address
    urgencies: [],
    priority: 0,
    verified: true,
    verifiedBy: null,
  });
  return op.id;
}

describe("notification_modes tool (N-09)", () => {
  let tmpDir: string;
  let prevStateDir: string | undefined;
  let prevHome: string | undefined;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-notification-modes-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevHome = process.env.PLAYER_ONE_HOME;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_HOME = tmpDir;
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
    clearNotificationChannelsForTests();
    clearConfirmTokensForTest();
    resetRunTurnOriginsForTest();
    registerMaiTestChannels({ phoneAvailable: false });
    await seedMaiOperatorCard();
  });

  afterEach(() => {
    resetRunTurnOriginsForTest();
    clearConfirmTokensForTest();
    clearNotificationChannelsForTests();
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevHome === undefined) {
      delete process.env.PLAYER_ONE_HOME;
    } else {
      process.env.PLAYER_ONE_HOME = prevHome;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
    const channels = res.channels as Array<{ channel: string; address: string }>;
    const channelIds = channels.map((c) => c.channel);
    expect(channelIds).toEqual(expect.arrayContaining(["in-app", "telegram", "email", "whatsapp"]));
    // Unvouched secondary email (verifiedBy: null) and unavailable push (0 phones on mai) stay excluded from deliverable rows.
    expect(channels.some((c) => c.address === "secondary@example.test")).toBe(false); // pii-ok: synthetic test address
    expect(channelIds).not.toContain("push");
  });

  it("switches to Sleep in one call with zero confirm on an operator-started turn and includes the A4 non-replay note", async () => {
    const release = holdRunTurnOrigin("run-op-sleep", { origin: "operator", passedOn: false }, "agent:main:aa:op-chat");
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
      expect(asText(res.tellPerson)).toContain("Sleep");
      expect(asText(res.note)).toMatch(/escalat|re-?sent|replay/i);
      expect(getActiveContactMode()?.modeId).toBe("sleep");
    } finally {
      release();
    }
  });

  it("supports timed one-off overrides without saving a mode and restores the previous mode on end", async () => {
    const release = holdRunTurnOrigin(
      "run-op-override",
      { origin: "operator", passedOn: false },
      "agent:main:aa:op-chat",
    );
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
    const releaseContact = holdRunTurnOrigin(
      "run-contact-1",
      { origin: "direct", passedOn: false },
      "agent:main:telegram:direct:999",
    );
    const releaseOther = holdRunTurnOrigin(
      "run-contact-2",
      { origin: "direct", passedOn: false },
      "agent:main:telegram:direct:999",
    );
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
      const token = extractConfirmToken(asText(first.message)); // secret-scan-ok: test confirm token

      // 2. Missing reason returns confirm_reason_required and does NOT spend the token.
      const noReason = parseResult(await tool.execute("c2", { action: "switch", mode: "Sleep", confirm: token }));
      expect(noReason.ok).toBe(false);
      expect(noReason.error).toBe("confirm_reason_required");
      expect(getActiveContactMode()?.modeId).toBe("current");

      // 3. Another run cannot spend the token (and the mismatched attempt burns it).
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
      expect(getActiveContactMode()?.modeId).toBe("current");

      // 4. Re-issue a fresh token on run-contact-1, then confirm with token + reason -> succeeds.
      const reissued = parseResult(await tool.execute("c3b", { action: "switch", mode: "Sleep" }));
      expect(reissued.ok).toBe(false);
      expect(reissued.error).toBe("confirm_required");
      const freshToken = extractConfirmToken(asText(reissued.message)); // secret-scan-ok: test confirm token
      const confirmed = parseResult(
        await tool.execute("c4", {
          action: "switch",
          mode: "Sleep",
          confirm: freshToken,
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
          confirm: freshToken,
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
    const release = holdRunTurnOrigin(
      "run-op-silent",
      { origin: "operator", passedOn: false },
      "agent:main:aa:op-chat",
    );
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
      expect(asText(first.message)).toMatch(/urgent/i);
      expect(getActiveContactMode()?.modeId).toBe("current");

      const token = extractConfirmToken(asText(first.message)); // secret-scan-ok: test confirm token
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
    const release = holdRunTurnOrigin("run-op-save", { origin: "operator", passedOn: false }, "agent:main:aa:op-chat");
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
