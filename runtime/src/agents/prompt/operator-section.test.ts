/**
 * What a prompt says about the operator: the notes for the operator's own
 * chats, the name alone elsewhere, and a zone line that is the card's, else a
 * marked hint, and never the host's.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
  isAgentJailedByItsOwnBlock: (agentId: string | null | undefined) => agentId === "jailbot",
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  registerOperatorCardFacts,
  registerOperatorChannelTargetCheck,
  resetOperatorCardFactsForTests,
  resetOperatorChannelTargetCheckForTests,
} from "../../infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests, setOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { forgetRootSessionKeys } from "../../sessions/root-session-key.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { endVoiceSession, startVoiceSession, updateVoiceSessionMetadata } from "../../voice/sessions.js";
import { getPromptConfigCached, PROMPT_CONFIG_FILENAME } from "../prompt-config/config.js";
import {
  insideSessionPassesOn,
  isContactsChat,
  registerChannelChatOwnerCheck,
} from "../tools/policy/inside-session.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { installAgentBootstrapHook } from "./bootstrap-hook.js";
import { buildBootstrapBlock } from "./bootstrap-section.js";
import {
  buildOperatorNotificationModeLine,
  buildOperatorPromptBlock,
  buildOperatorTimeZoneLine,
  isOpenChannelDm,
  isOutsideOwnerViewTurn,
  isUnconfirmedPinHoldingSession,
  memoryNotesWithheldLine,
  OPERATOR_NOTIFICATION_MODE_NONE,
  operatorLanguageForTurn,
  operatorTimeZoneForTurn,
  withholdsMemoryNotes,
  withholdsOperatorFacts,
} from "./operator-section.js";

const UNSET_LANGUAGE =
  "The operator's language is not on their card yet: once you know which language you speak together, set it with `operator_notes` (`set_language`) so their voice notes are transcribed in it.";
const MALTESE =
  "The operator's voice notes are transcribed as Maltese (`mt`); if you and they switch to another language for good, change it with `operator_notes` (`set_language`).";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir: string;
const previousTz = process.env.TZ;

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-section-"));
  setStateDirEnv(stateDir);
  resetOperatorCardFactsForTests();
  resetOperatorChannelTargetCheckForTests();
  resetOperatorTimeZoneForTests();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  resetOperatorCardFactsForTests();
  resetOperatorChannelTargetCheckForTests();
  resetOperatorTimeZoneForTests();
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
  if (previousTz === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = previousTz;
  }
});

const UNNAMED =
  "The operator has not given their name yet, so they go by Player One until they do; when they tell you it, put it on their card with `operator_notes` (`set_name`).";

describe("buildOperatorPromptBlock", () => {
  it("renders nothing before the gateway registered the card", () => {
    expect(buildOperatorPromptBlock("notes")).toBe("");
    expect(buildOperatorPromptBlock("name-only")).toBe("");
  });

  it("calls an operator with no name Player One in their own chats, and names nobody elsewhere", () => {
    registerOperatorCardFacts(() => ({}));
    expect(buildOperatorPromptBlock("notes")).toBe(
      `## About the operator\n\n${UNNAMED} Keep what they tell you about themselves with \`operator_notes\`. ${UNSET_LANGUAGE}`,
    );
    // Like the A2A wire, a sandboxed or hosted turn is never handed a made-up name.
    expect(buildOperatorPromptBlock("name-only")).toBe("");
  });

  it("gives the operator's own chats the notes, and everywhere else the name alone", () => {
    registerOperatorCardFacts(() => ({ name: "Ada Example", agentNotes: "## Style\n\nShort answers.\n" }));
    expect(buildOperatorPromptBlock("notes")).toBe(
      `## About the operator\n\nThe operator is Ada Example. These notes about them are on their contact card and shared by every agent here; keep them current with \`operator_notes\`. ${UNSET_LANGUAGE}\n\n## Style\n\nShort answers.`,
    );
    const nameOnly = buildOperatorPromptBlock("name-only");
    expect(nameOnly).toBe("## Operator\n\nThe operator of this instance is Ada Example.");
    expect(nameOnly).not.toContain("Short answers");
  });

  it("points at the tool while there are no notes, and gives the notes without a name", () => {
    registerOperatorCardFacts(() => ({ name: "Ada Example" }));
    expect(buildOperatorPromptBlock("notes")).toBe(
      `## About the operator\n\nThe operator is Ada Example. Keep what they tell you about themselves with \`operator_notes\`. ${UNSET_LANGUAGE}`,
    );
    registerOperatorCardFacts(() => ({ agentNotes: "- Short answers." }));
    expect(buildOperatorPromptBlock("notes")).toBe(
      `## About the operator\n\n${UNNAMED} These notes about them are on their contact card and shared by every agent here; keep them current with \`operator_notes\`. ${UNSET_LANGUAGE}\n\n- Short answers.`,
    );
    expect(buildOperatorPromptBlock("name-only")).toBe("");
  });

  it("names the card's language in the operator's own chats, and never elsewhere", () => {
    registerOperatorCardFacts(() => ({ name: "Ada Example", agentNotes: "- Short answers.", language: "mt" }));
    const notes = buildOperatorPromptBlock("notes");
    expect(notes).toContain(MALTESE);
    expect(notes).not.toContain(UNSET_LANGUAGE);
    expect(buildOperatorPromptBlock("name-only")).toBe("## Operator\n\nThe operator of this instance is Ada Example.");
    // A card with only a language says it, beside the default name.
    registerOperatorCardFacts(() => ({ language: "mt" }));
    expect(buildOperatorPromptBlock("notes")).toBe(
      `## About the operator\n\n${UNNAMED} Keep what they tell you about themselves with \`operator_notes\`. ${MALTESE}`,
    );
    expect(buildOperatorPromptBlock("name-only")).toBe("");
  });

  it("leaves Notification mode out of the cached operator prompt block so mode changes do not rewrite the system prompt", () => {
    registerOperatorCardFacts(() => ({
      name: "Alex",
      agentNotes: "- Keep answers short.",
      timezone: "Europe/Berlin",
      language: "en",
      activeMode: {
        name: "Sleep",
        setBy: "Assistant",
        endsAt: "2026-12-02T07:00:00.000Z",
      },
    }));
    const sleepNotes = buildOperatorPromptBlock("notes");
    expect(sleepNotes).toContain("Keep answers short.");
    expect(sleepNotes).not.toContain("Notification mode:");
    expect(buildOperatorPromptBlock("name-only")).toBe("## Operator\n\nThe operator of this instance is Alex.");

    registerOperatorCardFacts(() => ({
      name: "Alex",
      agentNotes: "- Keep answers short.",
      timezone: "Europe/Berlin",
      language: "en",
      activeMode: { name: "Current", setBy: "Existing routing" },
    }));
    expect(buildOperatorPromptBlock("notes")).toBe(sleepNotes);
  });
});

describe("buildOperatorNotificationModeLine", () => {
  it("renders nothing before the gateway registered the card", () => {
    expect(buildOperatorNotificationModeLine({ agentId: "main", sessionKey: "agent:main:main" })).toBe("");
  });

  it("renders the exact active Notification mode line and says none when no mode is in force", () => {
    const ownerTurn = { agentId: "main", sessionKey: "agent:main:main" };
    registerOperatorCardFacts(() => ({
      name: "Alex",
      timezone: "Europe/Berlin",
      language: "en",
      activeMode: {
        name: "Sleep",
        setBy: "Assistant",
        endsAt: "2026-12-02T07:00:00.000Z",
      },
    }));
    expect(buildOperatorNotificationModeLine(ownerTurn)).toBe(
      "Notification mode: Sleep (set by Assistant, until 08:00).",
    );

    registerOperatorCardFacts(() => ({
      name: "Alex",
      activeMode: { name: "Current", setBy: "Existing routing" },
    }));
    expect(buildOperatorNotificationModeLine(ownerTurn)).toBe("Notification mode: Current (set by Existing routing).");

    registerOperatorCardFacts(() => ({ name: "Alex", activeMode: null }));
    expect(buildOperatorNotificationModeLine(ownerTurn)).toBe(OPERATOR_NOTIFICATION_MODE_NONE);
    expect(OPERATOR_NOTIFICATION_MODE_NONE).toBe("Notification mode: none.");

    // Failed or omitted mode read (`activeMode: undefined`) emits no line rather than claiming none.
    registerOperatorCardFacts(() => ({ name: "Alex" }));
    expect(buildOperatorNotificationModeLine(ownerTurn)).toBe("");
  });

  it("withholds the mode line from every outsider kind under withholdsOperatorFacts and keeps it for owner turns", () => {
    registerChannelChatOwnerCheck(
      (chat) =>
        (chat.channel === "telegram" && chat.peerId === "owner-tg") ||
        (chat.channel === "whatsapp" && chat.peerId === "+15550000001"),
    );
    registerOperatorCardFacts(() => ({
      name: "Alex",
      timezone: "Europe/Berlin",
      activeMode: { name: "Sleep", setBy: "Assistant", endsAt: "2026-12-02T07:00:00.000Z" },
    }));

    const outsiders = [
      { label: "sandboxed agent", params: { agentId: "jailbot", sessionKey: "agent:jailbot:aa:k" } },
      { label: "hosted A2A chat", params: { agentId: "main", sessionKey: "agent:main:a2a:abc123" } },
      { label: "Telegram group", params: { agentId: "main", sessionKey: "agent:main:telegram:group:-100123456" } },
      {
        label: "WhatsApp group",
        params: { agentId: "main", sessionKey: "agent:main:whatsapp:group:120363012345@g.us" },
      },
      { label: "Slack channel", params: { agentId: "main", sessionKey: "agent:main:slack:channel:C012345" } },
      {
        label: "Telegram contact DM",
        params: { agentId: "main", sessionKey: "agent:main:telegram:direct:stranger-99" },
      },
      {
        label: "WhatsApp contact DM",
        params: { agentId: "main", sessionKey: "agent:main:whatsapp:direct:+15550009999" },
      },
      {
        label: "email DM",
        params: { agentId: "main", sessionKey: "agent:main:email:direct:owner@example.com" },
      },
      {
        label: "voice-call extension guest",
        params: { agentId: "main", sessionKey: "agent:main:voice:call:call-123" },
      },
      {
        label: "unprefixed voice-call guest",
        params: { agentId: "main", sessionKey: "voice:15550001111" },
      },
      {
        label: "non-owner telephony per-caller",
        params: { agentId: "main", sessionKey: "agent:main:telephony:line-1:direct:+15550001111" },
      },
      {
        label: "non-owner voice caller on main",
        params: { agentId: "main", sessionKey: "agent:main:main", telephonyTurn: true, senderIsOwner: false },
      },
    ];
    for (const { label, params } of outsiders) {
      expect(buildOperatorNotificationModeLine(params), label).toBe("");
    }

    const holdingKey = "agent:main:voice:call-hold-mode-1";
    startVoiceSession({
      agentId: "main",
      sessionKey: holdingKey,
      callId: "call-hold-mode-1",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: {
        lineId: "line_mode_1",
        direction: "inbound",
        from: "+447400123456",
        provider: "vapi",
        ownerNumber: true,
        holdingTargetSessionKey: "agent:main:main",
      },
    });
    try {
      expect(buildOperatorNotificationModeLine({ agentId: "main", sessionKey: holdingKey })).toBe("");
    } finally {
      endVoiceSession({ sessionKey: holdingKey });
    }

    for (const ownerTurn of [
      { agentId: "main", sessionKey: "agent:main:main" },
      { agentId: "main", sessionKey: "agent:main:telegram:direct:owner-tg" },
      { agentId: "main", sessionKey: "agent:main:main", telephonyTurn: true, senderIsOwner: true },
    ]) {
      expect(buildOperatorNotificationModeLine(ownerTurn), JSON.stringify(ownerTurn)).toBe(
        "Notification mode: Sleep (set by Assistant, until 08:00).",
      );
    }
  });
});

describe("buildOperatorTimeZoneLine", () => {
  it("names the card's zone, else the browser's marked as a hint, and never the host's", () => {
    process.env.TZ = "America/Chicago";
    expect(buildOperatorTimeZoneLine()).toBe("");
    registerOperatorCardFacts(() => ({}));
    setOperatorTimeZoneHint("Asia/Tokyo");
    expect(buildOperatorTimeZoneLine()).toBe(
      "Please use local times for the operator: Asia/Tokyo (their browser's zone, a hint not yet confirmed on their card)",
    );
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(buildOperatorTimeZoneLine()).toBe("Please use local times for the operator: Europe/Malta");
  });
});

describe("who is told the operator's zone and notes", () => {
  it("withholds them from a sandboxed agent and in a chat another instance started, by agent or by key", () => {
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:main" })).toBe(false);
    expect(withholdsOperatorFacts({ agentId: "jailbot" })).toBe(true);
    expect(withholdsOperatorFacts({ sessionKey: "agent:jailbot:aa:k" })).toBe(true);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: "agent:main:a2a:abc123" })).toBe(true);
  });

  it("prints a turn's time in the operator's zone only where it is not withheld", () => {
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: "agent:main:main" })).toBe("Europe/Malta");
    expect(operatorTimeZoneForTurn({ agentId: "jailbot", sessionKey: "agent:jailbot:aa:k" })).toBeUndefined();
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: "agent:main:a2a:abc123" })).toBeUndefined();
    // The browser's hint is withheld the same way.
    registerOperatorCardFacts(() => ({}));
    setOperatorTimeZoneHint("Asia/Tokyo");
    expect(operatorTimeZoneForTurn({ agentId: "main" })).toBe("Asia/Tokyo");
    expect(operatorTimeZoneForTurn({ agentId: "jailbot" })).toBeUndefined();
  });

  it("hands a turn's voice notes the operator's language only where it is not withheld", () => {
    expect(operatorLanguageForTurn({ agentId: "main", sessionKey: "agent:main:main" })).toBeUndefined();
    registerOperatorCardFacts(() => ({ language: "mt" }));
    expect(operatorLanguageForTurn({ agentId: "main", sessionKey: "agent:main:main" })).toBe("mt");
    expect(operatorLanguageForTurn({ sessionKey: "agent:main:aa:k" })).toBe("mt");
    // Whoever talks to a sandboxed agent, or in a chat another instance
    // started, is not the operator: their speech is detected, not assumed.
    expect(operatorLanguageForTurn({ agentId: "jailbot", sessionKey: "agent:jailbot:aa:k" })).toBeUndefined();
    expect(operatorLanguageForTurn({ sessionKey: "agent:jailbot:aa:k" })).toBeUndefined();
    expect(operatorLanguageForTurn({ agentId: "main", sessionKey: "agent:main:a2a:abc123" })).toBeUndefined();
    registerOperatorCardFacts(() => ({}));
    expect(operatorLanguageForTurn({ agentId: "main", sessionKey: "agent:main:main" })).toBeUndefined();
  });

  it("withholds operator card facts from groups, contact DMs, and non-owner phone callers", () => {
    registerChannelChatOwnerCheck(
      (chat) =>
        (chat.channel === "telegram" && chat.peerId === "owner-tg") ||
        (chat.channel === "whatsapp" && chat.peerId === "+35699000001"),
    );
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta", language: "mt" }));

    // Non-owner / shared groups and channels lose card facts, timezone, and language.
    for (const groupKey of [
      "agent:main:telegram:group:-100123456",
      "agent:main:whatsapp:group:120363012345@g.us",
      "agent:main:slack:channel:C012345",
    ]) {
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: groupKey }), groupKey).toBe(true);
      expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: groupKey }), groupKey).toBeUndefined();
      expect(operatorLanguageForTurn({ agentId: "main", sessionKey: groupKey }), groupKey).toBeUndefined();
    }

    // External channel contact DMs lose card facts, even if senderIsOwner is set.
    for (const contactDm of ["agent:main:telegram:direct:stranger-99", "agent:main:whatsapp:direct:+15550009999"]) {
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: contactDm }), contactDm).toBe(true);
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: contactDm, senderIsOwner: true }), contactDm).toBe(
        true,
      );
      expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: contactDm }), contactDm).toBeUndefined();
      expect(operatorLanguageForTurn({ agentId: "main", sessionKey: contactDm }), contactDm).toBeUndefined();
    }

    // Non-owner phone callers lose card facts across per-caller, per-call, and main-bound turns.
    expect(
      withholdsOperatorFacts({
        agentId: "main",
        sessionKey: "agent:main:telephony:line-1:direct:+15550001111",
      }),
    ).toBe(true);
    expect(
      withholdsOperatorFacts({
        agentId: "main",
        sessionKey: "agent:main:voice:call-123",
        telephonyTurn: true,
        senderIsOwner: false,
      }),
    ).toBe(true);
    expect(
      withholdsOperatorFacts({
        agentId: "main",
        sessionKey: "agent:main:main",
        telephonyTurn: true,
        senderIsOwner: false,
      }),
    ).toBe(true);
    expect(
      operatorTimeZoneForTurn({
        agentId: "main",
        sessionKey: "agent:main:main",
        telephonyTurn: true,
        senderIsOwner: false,
      }),
    ).toBeUndefined();
  });

  it("reads the voice-call extension's chats as a caller's, and a browser call's as the operator's", () => {
    for (const sessionKey of [
      "voice:15550001111",
      "voice:",
      "voice:call:call-123",
      "agent:main:voice:15550001111",
      "agent:main:voice:15550001111:thread:42",
      "agent:main:voice:call:call-123",
    ]) {
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey }), sessionKey).toBe(true);
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey, senderIsOwner: true }), sessionKey).toBe(true);
      expect(
        withholdsOperatorFacts({ agentId: "main", sessionKey, telephonyTurn: true, senderIsOwner: true }),
        sessionKey,
      ).toBe(true);
      expect(
        insideSessionPassesOn(sessionKey, {
          isHosted: () => false,
          isLocalAgent: () => true,
          isSharedChat: () => false,
          isContactsChat: () => false,
          leadOf: () => undefined,
        }),
        sessionKey,
      ).toBe(false);
    }
    const browserCall = "agent:main:voice:3f2b8c1e-5a4d-4c6b-9e7f-0a1b2c3d4e5f";
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: browserCall })).toBe(false);
    expect(
      insideSessionPassesOn(browserCall, {
        isHosted: () => false,
        isLocalAgent: () => true,
        isSharedChat: () => false,
        isContactsChat: () => false,
        leadOf: () => undefined,
      }),
    ).toBe(true);
  });

  it("keeps operator card facts on owner webchat, owner Telegram/WhatsApp DMs, and the owner phone line", () => {
    registerChannelChatOwnerCheck(
      (chat) =>
        (chat.channel === "telegram" && chat.peerId === "owner-tg") ||
        (chat.channel === "whatsapp" && chat.peerId === "+35699000001"),
    );
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta", language: "mt" }));

    const ownerTurns = [
      { label: "owner webchat main", params: { agentId: "main", sessionKey: "agent:main:main" } },
      { label: "owner webchat aa", params: { agentId: "main", sessionKey: "agent:main:aa:chat-1" } },
      { label: "owner Telegram DM", params: { agentId: "main", sessionKey: "agent:main:telegram:direct:owner-tg" } },
      {
        label: "owner WhatsApp DM",
        params: { agentId: "main", sessionKey: "agent:main:whatsapp:direct:+35699000001" },
      },
      {
        label: "owner phone line on main",
        params: { agentId: "main", sessionKey: "agent:main:main", telephonyTurn: true, senderIsOwner: true },
      },
      {
        label: "owner phone line per-caller",
        params: {
          agentId: "main",
          sessionKey: "agent:main:telephony:line-1:direct:+35699000001",
          telephonyTurn: true,
          senderIsOwner: true,
        },
      },
    ];
    for (const { label, params } of ownerTurns) {
      expect(withholdsOperatorFacts(params), label).toBe(false);
      expect(operatorTimeZoneForTurn(params), label).toBe("Europe/Malta");
      expect(operatorLanguageForTurn(params), label).toBe("mt");
    }
  });

  it("keeps operator card facts on a verified operator WhatsApp DM even when not in commands.ownerAllowFrom", () => {
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
    registerOperatorChannelTargetCheck((chat) => chat.channel === "whatsapp" && chat.peerId === "+35699000001");
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta", language: "mt" }));

    const ownerWaKey = "agent:main:whatsapp:direct:+35699000001";
    // WhatsApp stays outside for inside-rule harness/PC reach (isContactsChat untouched).
    expect(isContactsChat(ownerWaKey)).toBe(true);
    // Card facts, timezone, and language stay available on the verified operator WhatsApp DM.
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: ownerWaKey })).toBe(false);
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: ownerWaKey })).toBe("Europe/Malta");
    expect(operatorLanguageForTurn({ agentId: "main", sessionKey: ownerWaKey })).toBe("mt");
  });

  it("withholds operator card facts on unverified or non-operator WhatsApp DMs, email DMs, and IRC DMs", () => {
    registerChannelChatOwnerCheck(
      (chat) =>
        (chat.channel === "telegram" && chat.peerId === "owner-tg") ||
        (chat.channel === "irc" && chat.peerId === "owner-nick"),
    );
    registerOperatorChannelTargetCheck(
      (chat) =>
        (chat.channel === "whatsapp" && chat.peerId === "+35699000001") ||
        (chat.channel === "email" && chat.peerId === "owner@example.com") ||
        (chat.channel === "irc" && chat.peerId === "owner-nick"),
    );
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta", language: "mt" }));

    for (const withheldKey of [
      "agent:main:whatsapp:direct:+15550009999",
      "agent:main:email:direct:owner@example.com",
      "agent:main:email:work:direct:owner@example.com",
      "agent:main:irc:direct:owner-nick",
      "agent:main:internet-relay-chat:direct:owner-nick",
    ]) {
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: withheldKey }), withheldKey).toBe(true);
      expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: withheldKey }), withheldKey).toBeUndefined();
      expect(operatorLanguageForTurn({ agentId: "main", sessionKey: withheldKey }), withheldKey).toBeUndefined();
    }
  });

  it("fails closed when no operator channel target check is registered or when the check throws", () => {
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta", language: "mt" }));

    const waKey = "agent:main:whatsapp:direct:+35699000001";
    // No registration -> fails closed and withholds card facts.
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: waKey })).toBe(true);
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: waKey })).toBeUndefined();

    // Throwing check -> fails closed and withholds card facts.
    registerOperatorChannelTargetCheck(() => {
      throw new Error("store unavailable");
    });
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: waKey })).toBe(true);
    expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: waKey })).toBeUndefined();
  });

  it("omits the operator section, operator zone, and MEMORY.md from an unconfirmed phone-PIN holding chat until confirmed (T-1213)", async () => {
    const holdingKey = "agent:main:voice:call-hold-prompt-1";
    registerOperatorCardFacts(() => ({
      name: "Ada Example",
      timezone: "Europe/Malta",
      language: "en",
      agentNotes: "Home address: 42 Private St. Passport: X9999.",
    }));
    startVoiceSession({
      agentId: "main",
      sessionKey: holdingKey,
      callId: "call-hold-prompt-1",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: {
        lineId: "line_prompt_1",
        direction: "inbound",
        from: "+447400123456",
        provider: "vapi",
        ownerNumber: true,
        holdingTargetSessionKey: "agent:main:main",
      },
    });
    try {
      // Unconfirmed holding chat withholds operator facts and omits operator block + MEMORY.md.
      expect(isUnconfirmedPinHoldingSession(holdingKey)).toBe(true);
      expect(isUnconfirmedPinHoldingSession("agent:main:main")).toBe(false);
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: holdingKey })).toBe(true);
      expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: holdingKey })).toBeUndefined();

      const wsDir = path.join(stateDir, "ws-holding-prompt");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, "ROLE.md"), "# Role\nHelpful assistant.\n");
      fs.writeFileSync(path.join(wsDir, "MEMORY.md"), "# Memory\nOperator's private bank account and notes.\n");
      fs.writeFileSync(path.join(wsDir, "NOTES.md"), "# Notes\nGeneral public instructions.\n");
      fs.writeFileSync(
        path.join(wsDir, PROMPT_CONFIG_FILENAME),
        JSON.stringify({
          version: 2,
          bootstrap: {
            standard: { "ROLE.md": true, "MEMORY.md": true },
            custom: [{ path: "NOTES.md", enabled: true }],
          },
        }),
      );
      const promptConfig = await getPromptConfigCached(wsDir);

      // Custom-mode bootstrap section: holding chat omits MEMORY.md and operator block, keeps ROLE.md + NOTES.md.
      const holdingBootstrap = await buildBootstrapBlock({
        promptConfig,
        workspaceDir: wsDir,
        rendersHierarchy: true,
        operatorBlock: "",
        omitMemoryFile: isUnconfirmedPinHoldingSession(holdingKey),
      });
      expect(holdingBootstrap).toContain("Helpful assistant.");
      expect(holdingBootstrap).toContain("General public instructions.");
      expect(holdingBootstrap).not.toContain("private bank account");
      expect(holdingBootstrap).not.toContain("MEMORY.md");
      expect(holdingBootstrap).not.toContain("42 Private St");
      expect(holdingBootstrap).not.toContain("Ada Example");

      // Native agent:bootstrap hook also drops MEMORY.md for the unconfirmed holding chat, keeps ROLE.md.
      const handlers: Array<(event: { context: Record<string, unknown> }) => Promise<void>> = [];
      installAgentBootstrapHook({
        registerHook: (_name: string, fn: (event: { context: Record<string, unknown> }) => Promise<void>) =>
          handlers.push(fn),
      } as unknown as PlayerOnePluginApi);
      const bootstrapCtx = {
        workspaceDir: wsDir,
        agentId: "main",
        sessionKey: holdingKey,
        bootstrapFiles: [
          { name: "MEMORY.md", path: path.join(wsDir, "MEMORY.md"), content: "private", missing: false },
          { name: "ROLE.md", path: path.join(wsDir, "ROLE.md"), content: "role", missing: false },
        ],
      };
      await handlers[0]({ context: bootstrapCtx });
      expect(bootstrapCtx.bootstrapFiles.map((f) => f.name)).not.toContain("MEMORY.md");
      expect(bootstrapCtx.bootstrapFiles.map((f) => f.name)).toContain("ROLE.md");

      // Once the PIN is confirmed (ownerAuthority: true), holding flag clears and operator + MEMORY.md return.
      updateVoiceSessionMetadata(holdingKey, { ownerAuthority: true });
      expect(isUnconfirmedPinHoldingSession(holdingKey)).toBe(false);
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: holdingKey })).toBe(false);
      expect(operatorTimeZoneForTurn({ agentId: "main", sessionKey: holdingKey })).toBe("Europe/Malta");

      const confirmedBootstrap = await buildBootstrapBlock({
        promptConfig,
        workspaceDir: wsDir,
        rendersHierarchy: true,
        operatorBlock: buildOperatorPromptBlock("notes"),
        omitMemoryFile: isUnconfirmedPinHoldingSession(holdingKey),
      });
      expect(confirmedBootstrap).toContain("private bank account");
      expect(confirmedBootstrap).toContain("42 Private St");
    } finally {
      endVoiceSession({ sessionKey: holdingKey });
    }
  });
});

describe("which chats an agent's memory notes go into", () => {
  const OWN = "agent:main:main";
  const OWN_DM = "agent:main:telegram:direct:owner-tg";
  const CONTACT_DM = "agent:main:telegram:direct:guest-7";
  const GROUP = "agent:main:telegram:group:-100123456";
  const HOSTED = "agent:main:a2a:abc123";

  const seed = (sessionKey: string, entry: Partial<SessionEntry>) =>
    SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), sessionKey, {
      sessionId: sessionKey,
      updatedAt: 1,
      ...entry,
    } as SessionEntry);

  beforeEach(() => {
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    forgetRootSessionKeys();
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    forgetRootSessionKeys();
  });

  it("gives them to the operator's own chats and calls", () => {
    for (const params of [
      { agentId: "main", sessionKey: OWN },
      { agentId: "main", sessionKey: "agent:main:aa:chat-1" },
      { agentId: "main", sessionKey: OWN_DM },
      { agentId: "main", sessionKey: OWN, telephonyTurn: true, senderIsOwner: true },
      { agentId: "main" },
    ]) {
      expect(withholdsMemoryNotes(params), JSON.stringify(params)).toBe(false);
    }
  });

  it("gives them to the operator's own phone chat, which records a caller's origin", async () => {
    const phoneChat = "agent:main:telephony:line-1:direct:+35699000001";
    await seed(phoneChat, { messageOrigin: "phone" });
    const call = { agentId: "main", sessionKey: phoneChat, telephonyTurn: true };
    expect(withholdsMemoryNotes({ ...call, senderIsOwner: true })).toBe(false);
    expect(withholdsMemoryNotes({ ...call, senderIsOwner: false })).toBe(true);
  });

  it("leaves them out of other people's chats, groups and calls, whoever writes there", () => {
    for (const params of [
      { agentId: "main", sessionKey: CONTACT_DM },
      { agentId: "main", sessionKey: CONTACT_DM, senderIsOwner: true },
      { sessionKey: CONTACT_DM },
      { agentId: "main", sessionKey: GROUP },
      { agentId: "main", sessionKey: HOSTED },
      { agentId: "main", sessionKey: "agent:main:telephony:line-1:direct:+15550001111" },
      { agentId: "main", sessionKey: OWN, telephonyTurn: true, senderIsOwner: false },
    ]) {
      expect(withholdsMemoryNotes(params), JSON.stringify(params)).toBe(true);
    }
  });

  it("says so in a group or contact chat, and in no other", () => {
    const line = "Your memory notes (MEMORY.md and your primary Memory Space's READ.md) are not loaded in this chat.";
    for (const sessionKey of [GROUP, CONTACT_DM]) {
      expect(memoryNotesWithheldLine(sessionKey), sessionKey).toBe(line);
    }
    const others = [
      OWN,
      HOSTED,
      "agent:main:hook:build-1",
      "agent:main:telephony:line-1:direct:+15550001111",
      undefined,
    ];
    for (const sessionKey of others) {
      expect(memoryNotesWithheldLine(sessionKey), sessionKey).toBe("");
    }
  });

  it("follows a helper to the chat it was started from", async () => {
    const helperOf = async (name: string, entry: Partial<SessionEntry>) => {
      const key = `agent:main:subagent:${name}`;
      await seed(key, entry);
      return withholdsMemoryNotes({ agentId: "main", sessionKey: key });
    };
    expect(await helperOf("own", { spawnedBy: OWN, messageOrigin: "operator" })).toBe(false);
    expect(await helperOf("own-unstamped", { spawnedBy: OWN })).toBe(false);
    expect(await helperOf("contact", { spawnedBy: CONTACT_DM, messageOrigin: "direct" })).toBe(true);
    // By the chat above it, and by what its own row records, each alone.
    expect(await helperOf("contact-unstamped", { spawnedBy: CONTACT_DM })).toBe(true);
    expect(await helperOf("group-origin", { messageOrigin: "group" })).toBe(true);
    expect(await helperOf("remote-origin", { messageOrigin: "remote" })).toBe(true);
    // A helper of a helper is judged by the chat at the top.
    expect(await helperOf("nested", { spawnedBy: "agent:main:subagent:contact-unstamped" })).toBe(true);
  });

  it("leaves them out of a webhook's and a software caller's chat, and their helpers", async () => {
    const chats = {
      hook: "agent:main:hook:build-1",
      software: "agent:main:software:openai:one",
      app: "agent:main:dashboard:app-1",
    };
    // By the key alone: no row is written yet.
    for (const sessionKey of [chats.hook, chats.software]) {
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey }), sessionKey).toBe(true);
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey, senderIsOwner: true }), sessionKey).toBe(true);
    }
    await seed(chats.hook, { messageOrigin: "hook" });
    await seed(chats.software, { messageOrigin: "api", startedBy: "software:one" });
    await seed(chats.app, { messageOrigin: "api" });
    for (const [name, sessionKey] of Object.entries(chats)) {
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey }), name).toBe(true);
      const unstamped = `agent:main:subagent:${name}-unstamped`;
      await seed(unstamped, { spawnedBy: sessionKey });
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey: unstamped }), unstamped).toBe(true);
    }
    // By what the helper's own row records, whatever chat is above it.
    for (const messageOrigin of ["hook", "api", "cron"] as const) {
      const stamped = `agent:main:subagent:${messageOrigin}-stamped`;
      await seed(stamped, { spawnedBy: OWN, messageOrigin });
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey: stamped }), stamped).toBe(true);
    }
  });

  it("gives them to a scheduled run and its helpers when the operator made the job", async () => {
    for (const sessionKey of ["agent:main:cron:job-1", "agent:main:cron:job-1:run:run-1"]) {
      const run = { agentId: "main", sessionKey };
      expect(withholdsMemoryNotes({ ...run, senderIsOwner: true }), sessionKey).toBe(false);
      expect(withholdsMemoryNotes({ ...run, senderIsOwner: false }), sessionKey).toBe(true);
      expect(withholdsMemoryNotes(run), sessionKey).toBe(true);
    }
    const helperOfRun = async (name: string, entry: Partial<SessionEntry>) => {
      const sessionKey = `agent:main:subagent:${name}`;
      await seed(sessionKey, { spawnedBy: "agent:main:cron:job-1", ...entry });
      return withholdsMemoryNotes({ agentId: "main", sessionKey });
    };
    expect(await helperOfRun("run-operator", { messageOrigin: "operator" })).toBe(false);
    expect(await helperOfRun("run-direct", { messageOrigin: "direct" })).toBe(true);
    expect(await helperOfRun("run-unstamped", {})).toBe(true);
  });

  it("leaves a sandboxed agent's to its own set-up", () => {
    expect(withholdsMemoryNotes({ agentId: "jailbot", sessionKey: "agent:jailbot:telegram:direct:guest-7" })).toBe(
      false,
    );
    expect(withholdsMemoryNotes({ sessionKey: "agent:jailbot:aa:k" })).toBe(false);
    expect(withholdsMemoryNotes({ sessionKey: "agent:jailbot:hook:build-1" })).toBe(false);
  });

  it("the bootstrap filter keeps the file, the lower-case name and a custom path to the same chats", async () => {
    const wsDir = path.join(stateDir, "ws-memory-chats");
    fs.mkdirSync(path.join(wsDir, "notes"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "notes", "MEMORY.md"), "# Memory\nA second file.\n");
    fs.writeFileSync(path.join(wsDir, "NOTES.md"), "# Notes\nHouse style.\n");
    fs.writeFileSync(
      path.join(wsDir, PROMPT_CONFIG_FILENAME),
      JSON.stringify({
        version: 2,
        bootstrap: {
          standard: { "ROLE.md": false, "MEMORY.md": true, "memory.md": true },
          custom: [
            { path: "notes/MEMORY.md", enabled: true },
            { path: "NOTES.md", enabled: true },
          ],
        },
      }),
    );
    const handlers: Array<(event: { context: Record<string, unknown> }) => Promise<void>> = [];
    installAgentBootstrapHook({
      registerHook: (_name: string, fn: (event: { context: Record<string, unknown> }) => Promise<void>) =>
        handlers.push(fn),
    } as unknown as PlayerOnePluginApi);
    const filesIn = async (sessionKey: string) => {
      const context = {
        workspaceDir: wsDir,
        agentId: "main",
        sessionKey,
        bootstrapFiles: ["MEMORY.md", "memory.md"].map((name) => ({
          name,
          path: path.join(wsDir, name),
          content: "kept",
          missing: false,
        })),
      };
      await handlers[0]({ context });
      return context.bootstrapFiles.map((file) => path.relative(wsDir, file.path));
    };
    expect(await filesIn(OWN)).toEqual(["MEMORY.md", "memory.md", path.join("notes", "MEMORY.md"), "NOTES.md"]);
    for (const sessionKey of [CONTACT_DM, GROUP, HOSTED, "agent:main:hook:build-1", "agent:main:software:one"]) {
      expect(await filesIn(sessionKey), sessionKey).toEqual(["NOTES.md"]);
    }

    // Turn-level telephony and owner flags travel through the bootstrap filter too.
    const filesInTurn = async (sessionKey: string, extra: { telephonyTurn?: boolean; senderIsOwner?: boolean }) => {
      const context = {
        workspaceDir: wsDir,
        agentId: "main",
        sessionKey,
        ...extra,
        bootstrapFiles: ["MEMORY.md", "memory.md"].map((name) => ({
          name,
          path: path.join(wsDir, name),
          content: "kept",
          missing: false,
        })),
      };
      await handlers[0]({ context });
      return context.bootstrapFiles.map((file) => path.relative(wsDir, file.path));
    };
    expect(await filesInTurn(OWN, { telephonyTurn: true, senderIsOwner: false })).toEqual(["NOTES.md"]);
    expect(await filesInTurn("agent:main:cron:job-1", { senderIsOwner: true })).toEqual([
      "MEMORY.md",
      "memory.md",
      path.join("notes", "MEMORY.md"),
      "NOTES.md",
    ]);
    expect(await filesInTurn("agent:main:cron:job-1", { senderIsOwner: false })).toEqual(["NOTES.md"]);
  });

  it("follows non-subagent, moved, deep and cyclic lineage and checks HTTP, unprefixed, mixed-case and non-call phone turns", async () => {
    const phoneChat = "agent:main:telephony:line-1:direct:+15550001111";
    await seed(phoneChat, { messageOrigin: "phone" });
    // Typing into a phone chat outside a live owner phone call still withholds.
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: phoneChat, senderIsOwner: true })).toBe(true);
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: phoneChat, senderIsOwner: true })).toBe(true);

    // Mixed-case hosted keys, unprefixed keys, and HTTP API keys withhold.
    for (const sessionKey of [
      "agent:main:A2A:abc123",
      "AGENT:main:a2a:abc123",
      "hook:build-1",
      "software:one",
      "cron:job-1",
      "telephony:line-1:direct:+15550001111",
      "email:direct:sender@example.com",
      "agent:main:openai:11111111-1111-4111-8111-111111111111",
      "agent:main:openai-user:u1",
      "agent:main:openresponses:11111111-1111-4111-8111-111111111111",
      "agent:main:openresponses-user:u1",
    ]) {
      expect(withholdsMemoryNotes({ agentId: "main", sessionKey }), sessionKey).toBe(true);
    }

    // Software starter without messageOrigin still withholds.
    const swChat = "agent:main:aa:software-starter";
    await seed(swChat, { startedBy: "software:product:fold" });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: swChat })).toBe(true);

    // Non-subagent spawned chats (ACP, flowdown, teammate) and their children follow ancestry.
    const acpFromContact = "agent:main:acp:from-contact";
    await seed(acpFromContact, { spawnedBy: CONTACT_DM });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: acpFromContact })).toBe(true);

    const subOfAcp = "agent:main:subagent:under-acp";
    await seed(subOfAcp, { spawnedBy: acpFromContact });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: subOfAcp })).toBe(true);

    const teammateFromGroup = "agent:main:aa:teammate-from-group";
    await seed(teammateFromGroup, { spawnedBy: GROUP });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: teammateFromGroup })).toBe(true);

    // Detached or reparented chats keep checking their original starter.
    const detached = "agent:main:subagent:detached-from-contact";
    await seed(detached, { spawnedBy: CONTACT_DM, reportsTo: "!top" });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: detached })).toBe(true);

    const reparented = "agent:main:subagent:reparented-to-own";
    await seed(reparented, { spawnedBy: CONTACT_DM, reportsTo: OWN });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: reparented })).toBe(true);

    // A reparented helper whose starter and current lead both descend from the operator stays allowed.
    const leadA = "agent:main:subagent:diamond-a";
    const leadB = "agent:main:subagent:diamond-b";
    const diamond = "agent:main:subagent:diamond-leaf";
    await seed(leadA, { spawnedBy: OWN });
    await seed(leadB, { spawnedBy: OWN });
    await seed(diamond, { spawnedBy: leadA, reportsTo: leadB });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: diamond })).toBe(false);

    // Cycles and chains past MAX_LINEAGE_DEPTH fail closed.
    const cycleA = "agent:main:subagent:cycle-a";
    const cycleB = "agent:main:subagent:cycle-b";
    await seed(cycleA, { spawnedBy: cycleB });
    await seed(cycleB, { spawnedBy: cycleA });
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: cycleA })).toBe(true);

    let prev = OWN;
    for (let i = 1; i <= 10; i += 1) {
      const next = `agent:main:subagent:deep-${i}`;
      await seed(next, { spawnedBy: prev });
      prev = next;
    }
    expect(withholdsMemoryNotes({ agentId: "main", sessionKey: prev })).toBe(true);
  });
});

describe("the card's notes follow the chat a helper was started from", () => {
  const OWN = "agent:main:main";
  const OWN_DM = "agent:main:telegram:direct:owner-tg";
  const CONTACT_DM = "agent:main:telegram:direct:guest-7";
  const GROUP = "agent:main:telegram:group:-100123456";
  const HOSTED = "agent:main:a2a:abc123";
  const OWN_PHONE = "agent:main:telephony:line-1:direct:+15550000001";
  const CRON = "agent:main:cron:job-1";
  const HOOK = "agent:main:hook:build-1";

  const seed = (sessionKey: string, entry: Partial<SessionEntry>) =>
    SessionStore.upsert(resolveStorePath(undefined, { agentId: "main" }), sessionKey, {
      sessionId: sessionKey,
      updatedAt: 1,
      ...entry,
    } as SessionEntry);

  beforeEach(() => {
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    forgetRootSessionKeys();
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
    registerOperatorCardFacts(() => ({
      name: "Ada Example",
      agentNotes: "- Prefers short answers.",
      timezone: "Europe/Berlin",
      language: "mt",
    }));
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    forgetRootSessionKeys();
  });

  const blockFor = (params: { agentId?: string; sessionKey?: string; senderIsOwner?: boolean }) =>
    buildOperatorPromptBlock(withholdsOperatorFacts(params) ? "name-only" : "notes");

  it("gives name only to helpers of another instance's chat, a contact's chat, a group, and helpers of such helpers", async () => {
    const cases: Array<[string, string, Partial<SessionEntry>]> = [
      ["helper of another instance's chat (unstamped)", "agent:main:subagent:from-hosted", { spawnedBy: HOSTED }],
      [
        "helper of another instance's chat (stamped)",
        "agent:main:subagent:from-hosted-origin",
        { messageOrigin: "remote" },
      ],
      ["helper of a contact's chat (unstamped)", "agent:main:subagent:from-contact", { spawnedBy: CONTACT_DM }],
      [
        "helper of a contact's chat (stamped)",
        "agent:main:subagent:from-contact-stamped",
        { spawnedBy: CONTACT_DM, messageOrigin: "direct" },
      ],
      ["teammate chat of a contact's chat", "agent:main:aa:teammate-from-contact", { spawnedBy: CONTACT_DM }],
      [
        "detached teammate chat of a contact's chat",
        "agent:main:aa:detached-from-contact",
        { spawnedBy: CONTACT_DM, reportsTo: "!top" },
      ],
      [
        "detached teammate chat with remote origin only",
        "agent:main:aa:detached-origin-only",
        { reportsTo: "!top", messageOrigin: "remote" },
      ],
      [
        "origin-only teammate chat with direct origin",
        "agent:main:aa:teammate-origin-only",
        { messageOrigin: "direct" },
      ],
      [
        "helper under detached origin-only teammate chat",
        "agent:main:subagent:under-detached-origin-only",
        { spawnedBy: "agent:main:aa:detached-origin-only" },
      ],
      [
        "helper of a voice-call extension guest",
        "agent:main:subagent:from-voice-guest",
        { spawnedBy: "agent:main:voice:call:call-123" },
      ],
      [
        "reparented helper of a contact's chat",
        "agent:main:subagent:reparented-from-contact",
        { spawnedBy: CONTACT_DM, reportsTo: OWN },
      ],
      ["helper of a group (unstamped)", "agent:main:subagent:from-group", { spawnedBy: GROUP }],
      ["helper of a group (stamped)", "agent:main:subagent:from-group-origin", { messageOrigin: "group" }],
      ["teammate chat of a group", "agent:main:aa:teammate-from-group", { spawnedBy: GROUP }],
      [
        "helper of a helper of another instance's chat",
        "agent:main:subagent:nested-hosted",
        { spawnedBy: "agent:main:subagent:from-hosted" },
      ],
      [
        "helper of a helper of a contact's chat",
        "agent:main:subagent:nested-contact",
        { spawnedBy: "agent:main:subagent:from-contact" },
      ],
      [
        "helper of a helper of a group",
        "agent:main:subagent:nested-group",
        { spawnedBy: "agent:main:subagent:from-group" },
      ],
      [
        "helper of an origin-only helper",
        "agent:main:subagent:nested-remote-origin",
        { spawnedBy: "agent:main:subagent:from-hosted-origin" },
      ],
    ];
    for (const [, key, entry] of cases) {
      await seed(key, entry);
    }
    for (const [label, sessionKey] of cases) {
      const turn = { agentId: "main", sessionKey };
      expect(withholdsOperatorFacts(turn), label).toBe(true);
      expect(blockFor(turn), label).toBe("## Operator\n\nThe operator of this instance is Ada Example.");
      expect(operatorTimeZoneForTurn(turn), label).toBeUndefined();
      expect(operatorLanguageForTurn(turn), label).toBeUndefined();
    }
  });

  it("keeps the card's notes for helpers of the operator's own chat, own Telegram chat stamped direct, own phone call, scheduled job, and webhook", async () => {
    await seed(OWN, { messageOrigin: "operator" });
    await seed(OWN_DM, { messageOrigin: "direct" });
    await seed(OWN_PHONE, { messageOrigin: "phone" });
    await seed(CRON, { messageOrigin: "cron" });
    await seed(HOOK, { messageOrigin: "hook" });

    const kept: Array<[string, string, Partial<SessionEntry> | undefined]> = [
      ["operator's own Telegram chat stamped direct", OWN_DM, undefined],
      [
        "helper of operator's own chat (stamped)",
        "agent:main:subagent:from-own",
        { spawnedBy: OWN, messageOrigin: "operator" },
      ],
      ["helper of operator's own chat (unstamped)", "agent:main:subagent:from-own-unstamped", { spawnedBy: OWN }],
      [
        "helper of operator's own Telegram chat stamped direct",
        "agent:main:subagent:from-own-dm",
        { spawnedBy: OWN_DM },
      ],
      [
        "helper of operator's own phone call on main",
        "agent:main:subagent:from-own-phone-main",
        { spawnedBy: OWN, messageOrigin: "phone" },
      ],
      [
        "helper of operator's own phone call on telephony chat",
        "agent:main:subagent:from-own-phone-telephony",
        { spawnedBy: OWN_PHONE, messageOrigin: "phone" },
      ],
      ["scheduled job itself", CRON, undefined],
      [
        "helper of operator's scheduled job (operator)",
        "agent:main:subagent:from-cron-op",
        { spawnedBy: CRON, messageOrigin: "operator" },
      ],
      [
        "helper of operator's scheduled job (cron)",
        "agent:main:subagent:from-cron-cron",
        { spawnedBy: CRON, messageOrigin: "cron" },
      ],
      [
        "helper of operator's scheduled job (unstamped)",
        "agent:main:subagent:from-cron-unstamped",
        { spawnedBy: CRON },
      ],
      ["webhook chat itself", HOOK, undefined],
      ["helper of webhook chat (hook)", "agent:main:subagent:from-hook", { spawnedBy: HOOK, messageOrigin: "hook" }],
      ["helper of webhook chat (unstamped)", "agent:main:subagent:from-hook-unstamped", { spawnedBy: HOOK }],
    ];
    for (const [, key, entry] of kept) {
      if (entry) {
        await seed(key, entry);
      }
    }
    for (const [label, sessionKey] of kept) {
      const turn = { agentId: "main", sessionKey };
      expect(withholdsOperatorFacts(turn), label).toBe(false);
      expect(blockFor(turn), label).toContain("Prefers short answers.");
      expect(operatorTimeZoneForTurn(turn), label).toBe("Europe/Berlin");
      expect(operatorLanguageForTurn(turn), label).toBe("mt");
    }
  });

  it("gives the same answer for an operator's turn and a teammate's turn in the same chat", async () => {
    const ownHelper = "agent:main:subagent:stable-own";
    const groupHelper = "agent:main:subagent:stable-group";
    await seed(ownHelper, { spawnedBy: OWN, messageOrigin: "operator" });
    await seed(groupHelper, { spawnedBy: GROUP, messageOrigin: "group" });

    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: ownHelper, senderIsOwner: true })).toBe(false);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: ownHelper, senderIsOwner: false })).toBe(false);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: groupHelper, senderIsOwner: true })).toBe(true);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: groupHelper, senderIsOwner: false })).toBe(true);
  });

  it("fails closed on cycles, chains past MAX_LINEAGE_DEPTH, and unreadable ancestor checks", async () => {
    const cycleA = "agent:main:subagent:facts-cycle-a";
    const cycleB = "agent:main:subagent:facts-cycle-b";
    await seed(cycleA, { spawnedBy: cycleB });
    await seed(cycleB, { spawnedBy: cycleA });
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: cycleA })).toBe(true);

    let prev = OWN;
    for (let i = 1; i <= 10; i += 1) {
      const next = `agent:main:subagent:facts-deep-${i}`;
      await seed(next, { spawnedBy: prev });
      prev = next;
    }
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: prev })).toBe(true);

    const dmHelper = "agent:main:subagent:facts-dm-check-throws";
    await seed(dmHelper, { spawnedBy: OWN_DM });
    try {
      registerChannelChatOwnerCheck(() => {
        throw new Error("store unavailable");
      });
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: dmHelper })).toBe(true);
    } finally {
      registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-tg");
    }

    // Helper of an unconfirmed phone-PIN holding chat stays withheld until the PIN is confirmed.
    const holdingKey = "agent:main:voice:call-hold-helper-1";
    const holdingHelper = "agent:main:subagent:from-holding-chat";
    await seed(holdingHelper, { spawnedBy: holdingKey });
    startVoiceSession({
      agentId: "main",
      sessionKey: holdingKey,
      callId: "call-hold-helper-1",
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: {
        lineId: "line_helper_1",
        direction: "inbound",
        from: "+447400123456",
        provider: "vapi",
        ownerNumber: true,
        holdingTargetSessionKey: OWN,
      },
    });
    try {
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: holdingHelper })).toBe(true);
      updateVoiceSessionMetadata(holdingKey, { ownerAuthority: true });
      expect(withholdsOperatorFacts({ agentId: "main", sessionKey: holdingHelper })).toBe(false);
    } finally {
      endVoiceSession({ sessionKey: holdingKey });
    }
  });

  it("preserves allowChannelDm on a thread's parent DM without extending it to helpers of a contact DM", async () => {
    const parentDm = "agent:main:telegram:default:direct:user-1";
    const threadDm = `${parentDm}:thread:t-4`;
    const contactHelper = "agent:main:subagent:from-user-1";
    await seed(parentDm, { messageOrigin: "direct" });
    await seed(threadDm, { parentSessionKey: parentDm, messageOrigin: "direct" });
    await seed(contactHelper, { spawnedBy: parentDm });

    const closedCfg = { channels: { telegram: { dmPolicy: "pairing" } } } as PlayerOneConfig;
    expect(
      isOutsideOwnerViewTurn({
        cfg: closedCfg,
        agentId: "main",
        sessionKey: threadDm,
        senderIsOwner: false,
        sandboxed: false,
      }),
    ).toBe(false);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: threadDm, allowChannelDm: true })).toBe(false);
    expect(withholdsOperatorFacts({ agentId: "main", sessionKey: contactHelper, allowChannelDm: true })).toBe(true);
  });
});

describe("isOpenChannelDm", () => {
  it("keeps closed pairing and allowlist configs closed, and flags open or wildcard configs", () => {
    expect(isOpenChannelDm({} as PlayerOneConfig, { channel: "telegram", accountId: "default", peerId: "1" })).toBe(
      false,
    );
    expect(
      isOpenChannelDm({ channels: { telegram: { dmPolicy: "pairing", allowFrom: ["123"] } } } as PlayerOneConfig, {
        channel: "telegram",
        accountId: "default",
        peerId: "123",
      }),
    ).toBe(false);
    expect(isOpenChannelDm(undefined, { channel: "telegram", accountId: "default", peerId: "1" })).toBe(true);
    expect(
      isOpenChannelDm({ channels: { telegram: { dmPolicy: "open" } } } as PlayerOneConfig, {
        channel: "telegram",
        accountId: "default",
        peerId: "1",
      }),
    ).toBe(true);
    expect(
      isOpenChannelDm({ channels: { telegram: { allowFrom: ["*"] } } } as PlayerOneConfig, {
        channel: "telegram",
        accountId: "default",
        peerId: "1",
      }),
    ).toBe(true);
    expect(
      isOpenChannelDm({ channels: { discord: { dm: { policy: "open" } } } } as PlayerOneConfig, {
        channel: "discord",
        accountId: "default",
        peerId: "1",
      }),
    ).toBe(true);
    expect(
      isOpenChannelDm({ channels: { slack: { dm: { allowFrom: ["*"] } } } } as PlayerOneConfig, {
        channel: "slack",
        accountId: "default",
        peerId: "1",
      }),
    ).toBe(true);
  });

  it("handles Telegram direct/topic rules, mixed top-level and legacy overrides, Google Chat defaults, and unscoped accounts", () => {
    // Per-account closed override under open top-level stays closed when it overrides dmPolicy.
    expect(
      isOpenChannelDm(
        {
          channels: {
            telegram: { dmPolicy: "open", accounts: { closedBot: { dmPolicy: "pairing" } } },
          },
        } as PlayerOneConfig,
        { channel: "telegram", accountId: "closedBot", peerId: "1" },
      ),
    ).toBe(false);

    // Telegram direct wildcard, peer-specific, and topic wildcard rules.
    expect(
      isOpenChannelDm(
        { channels: { telegram: { dmPolicy: "pairing", direct: { "*": { dmPolicy: "open" } } } } } as PlayerOneConfig,
        { channel: "telegram", accountId: "default", peerId: "42" },
      ),
    ).toBe(true);
    expect(
      isOpenChannelDm(
        {
          channels: { telegram: { dmPolicy: "pairing", direct: { "42": { topics: { "7": { allowFrom: ["*"] } } } } } },
        } as PlayerOneConfig,
        { channel: "telegram", accountId: "default", peerId: "42:topic:7" },
      ),
    ).toBe(true);

    // Mixed merge precedence: top-level dmPolicy: "open" wins over account legacy dm.policy: "pairing".
    expect(
      isOpenChannelDm(
        {
          channels: {
            discord: { dmPolicy: "open", accounts: { bot1: { dm: { policy: "pairing" } } } },
          },
        } as PlayerOneConfig,
        { channel: "discord", accountId: "bot1", peerId: "1" },
      ),
    ).toBe(true);
    expect(
      isOpenChannelDm(
        {
          channels: {
            matrix: { dmPolicy: "pairing", accounts: { bot1: { dm: { policy: "open" } } } },
          },
        } as PlayerOneConfig,
        { channel: "matrix", accountId: "bot1", peerId: "1" },
      ),
    ).toBe(true);

    // Google Chat named accounts inherit accounts.default when dm is omitted.
    expect(
      isOpenChannelDm(
        {
          channels: {
            googlechat: { accounts: { default: { dm: { policy: "open" } }, support: {} } },
          },
        } as PlayerOneConfig,
        { channel: "googlechat", accountId: "support", peerId: "1" },
      ),
    ).toBe(true);

    // Unscoped legacy key checks every sibling account even when default is closed.
    expect(
      isOpenChannelDm(
        {
          channels: {
            telegram: {
              defaultAccount: "default",
              accounts: { default: { dmPolicy: "pairing" }, pub: { dmPolicy: "open" } },
            },
          },
        } as PlayerOneConfig,
        { channel: "telegram", peerId: "1" },
      ),
    ).toBe(true);

    // Partial account-level direct overrides still fall back to channel-level direct wildcard.
    expect(
      isOpenChannelDm(
        {
          channels: {
            telegram: {
              dmPolicy: "pairing",
              direct: { "*": { dmPolicy: "open" } },
              accounts: { bot1: { direct: { "99": { dmPolicy: "pairing" } } } },
            },
          },
        } as PlayerOneConfig,
        { channel: "telegram", accountId: "bot1", peerId: "42" },
      ),
    ).toBe(true);

    // Unscoped key with an absent defaultAccount still checks channel-level open policy.
    expect(
      isOpenChannelDm(
        {
          channels: {
            telegram: {
              dmPolicy: "open",
              defaultAccount: "missing",
              accounts: { other: { dmPolicy: "pairing" } },
            },
          },
        } as PlayerOneConfig,
        { channel: "telegram", peerId: "1" },
      ),
    ).toBe(true);
  });
});

describe("isOutsideOwnerViewTurn", () => {
  it("keeps owner view on web app, named-owner direct chats (incl. sandboxed), scheduled jobs, trusted sandboxed agents, and closed unowned local DMs", () => {
    const closedCfg = { channels: { telegram: { dmPolicy: "pairing" } } } as PlayerOneConfig;
    const namedOwnerCfg = {
      commands: { ownerAllowFrom: ["telegram:owner-1"] },
      channels: { telegram: { dmPolicy: "open" } },
    } as PlayerOneConfig;

    // Web app turn (including sandboxed trusted agent).
    expect(
      isOutsideOwnerViewTurn({
        cfg: closedCfg,
        agentId: "main",
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);

    // Named-owner direct chat (plain and thread) stays kept even when sandboxed or on open DM.
    expect(
      isOutsideOwnerViewTurn({
        cfg: namedOwnerCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:owner-1",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: namedOwnerCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:owner-1:thread:t-4",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);

    // Scheduled jobs (active owner run and offline/legacy cron compaction).
    expect(
      isOutsideOwnerViewTurn({
        cfg: closedCfg,
        agentId: "main",
        sessionKey: "agent:main:cron:daily",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: closedCfg,
        agentId: "main",
        sessionKey: "agent:main:cron:daily",
        sessionOrigin: "cron",
      }),
    ).toBe(false);

    // Closed unowned local channel DM (non-sandboxed) keeps owner view.
    expect(
      isOutsideOwnerViewTurn({
        cfg: closedCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:user-1",
        senderIsOwner: false,
        sandboxed: false,
      }),
    ).toBe(false);
  });

  it("marks groups, open-DM unowned chats, sandboxed unowned DMs, jailed/hosted/software chats, and non-owners when ownerAllowFrom is set as outside", () => {
    const openCfg = { channels: { telegram: { dmPolicy: "open" } } } as PlayerOneConfig;
    const closedCfg = { channels: { telegram: { dmPolicy: "pairing" } } } as PlayerOneConfig;
    const namedOwnerCfg = { commands: { ownerAllowFrom: ["telegram:owner-1"] } } as PlayerOneConfig;

    // Group chat hides even when owner posts.
    expect(
      isOutsideOwnerViewTurn({
        cfg: namedOwnerCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:group:g-1",
        senderIsOwner: true,
      }),
    ).toBe(true);

    // Open-DM unowned channel (active turn and offline compaction).
    expect(
      isOutsideOwnerViewTurn({
        cfg: openCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:visitor-1",
        senderIsOwner: false,
      }),
    ).toBe(true);
    expect(
      isOutsideOwnerViewTurn({
        cfg: openCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:visitor-1",
      }),
    ).toBe(true);

    // Sandboxed unowned DM.
    expect(
      isOutsideOwnerViewTurn({
        cfg: closedCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:visitor-1",
        senderIsOwner: false,
        sandboxed: true,
      }),
    ).toBe(true);

    // Channel-only user when ownerAllowFrom is configured.
    expect(
      isOutsideOwnerViewTurn({
        cfg: namedOwnerCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:other-1",
        senderIsOwner: false,
      }),
    ).toBe(true);

    // Jailed agent, hosted A2A, and software caller.
    expect(isOutsideOwnerViewTurn({ cfg: closedCfg, agentId: "jailbot", sessionKey: "agent:jailbot:main" })).toBe(true);
    expect(isOutsideOwnerViewTurn({ cfg: closedCfg, agentId: "main", sessionKey: "agent:main:a2a:peer-1" })).toBe(true);
    expect(isOutsideOwnerViewTurn({ cfg: closedCfg, agentId: "main", sessionKey: "agent:main:software:app-1" })).toBe(
      true,
    );

    // Turnless compaction on a named-owner direct chat keeps owner view even on an open-DM channel,
    // while a non-owner DM on the same open-DM channel stays outside.
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-1");
    expect(
      isOutsideOwnerViewTurn({
        cfg: {
          commands: { ownerAllowFrom: ["telegram:owner-1"] },
          channels: { telegram: { dmPolicy: "open" } },
        } as PlayerOneConfig,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:owner-1",
        sessionOrigin: "operator",
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: {
          commands: { ownerAllowFrom: ["telegram:owner-1"] },
          channels: { telegram: { dmPolicy: "open" } },
        } as PlayerOneConfig,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:visitor-1",
        sessionOrigin: "contact",
      }),
    ).toBe(true);
  });

  it("keeps contact DMs and unproven or authority-withheld held turns outside when senderIsOwner is omitted", () => {
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-1");
    const openNamedOwnerCfg = {
      commands: { ownerAllowFrom: ["telegram:owner-1"] },
      channels: { telegram: { dmPolicy: "open" } },
    } as PlayerOneConfig;
    const closedNamedOwnerCfg = {
      commands: { ownerAllowFrom: ["telegram:owner-1"] },
      channels: { telegram: { dmPolicy: "pairing" } },
    } as PlayerOneConfig;

    const releaseRefused = holdRunTurnOrigin("run-contact-refused", {
      origin: "operator",
      passedOn: false,
      sessionRefused: true,
    });
    const releaseDoorDefaultRefused = holdRunTurnOrigin("run-contact-door-default-refused", {
      origin: "operator",
      passedOn: false,
      doorDefault: true,
      sessionRefused: true,
    });
    const releaseDoorDefault = holdRunTurnOrigin("run-door-default", {
      origin: "operator",
      passedOn: false,
      doorDefault: true,
    });
    const releaseAuthorityWithheld = holdRunTurnOrigin("run-authority-withheld", {
      origin: "operator",
      passedOn: false,
      ownerAuthorityWithheld: true,
    });

    try {
      for (const cfg of [closedNamedOwnerCfg, openNamedOwnerCfg]) {
        expect(
          isOutsideOwnerViewTurn({
            cfg,
            agentId: "main",
            sessionKey: "agent:main:telegram:default:direct:visitor-1",
            runId: "run-contact-refused",
          }),
        ).toBe(true);
        expect(
          isOutsideOwnerViewTurn({
            cfg,
            agentId: "main",
            sessionKey: "agent:main:telegram:default:direct:visitor-1",
            runId: "run-contact-door-default-refused",
          }),
        ).toBe(true);
        // Named-owner DM still keeps owner view when sessionRefused is set without doorDefault/ownerAuthorityWithheld.
        expect(
          isOutsideOwnerViewTurn({
            cfg,
            agentId: "main",
            sessionKey: "agent:main:telegram:default:direct:owner-1",
            runId: "run-contact-refused",
          }),
        ).toBe(false);
      }

      expect(
        isOutsideOwnerViewTurn({
          cfg: closedNamedOwnerCfg,
          agentId: "main",
          sessionKey: "agent:main:main",
          runId: "run-door-default",
        }),
      ).toBe(true);
      expect(
        isOutsideOwnerViewTurn({
          cfg: closedNamedOwnerCfg,
          agentId: "main",
          sessionKey: "agent:main:main",
          runId: "run-authority-withheld",
        }),
      ).toBe(true);
    } finally {
      releaseRefused();
      releaseDoorDefaultRefused();
      releaseDoorDefault();
      releaseAuthorityWithheld();
    }
  });
});
