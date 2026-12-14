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
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import {
  registerOperatorCardFacts,
  registerOperatorChannelTargetCheck,
  resetOperatorCardFactsForTests,
  resetOperatorChannelTargetCheckForTests,
} from "../../infra/operator-card-facts.js";
import { resetOperatorTimeZoneForTests, setOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { isContactsChat, registerChannelChatOwnerCheck } from "../tools/policy/inside-session.js";
import {
  buildOperatorPromptBlock,
  buildOperatorTimeZoneLine,
  operatorLanguageForTurn,
  operatorTimeZoneForTurn,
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
});

afterEach(() => {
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

  it("includes one static Notification mode line in notes scope and withholds it from name-only scope (A7, N-09)", () => {
    registerOperatorCardFacts(() => ({
      name: "Frank",
      timezone: "Europe/Malta",
      language: "en",
      activeMode: {
        name: "Sleep",
        setBy: "Mai",
        endsAt: "2026-12-02T07:00:00.000Z",
      },
    }));
    const notes = buildOperatorPromptBlock("notes");
    expect(notes).toContain("Notification mode: Sleep (set by Mai, until 08:00).");
    expect(buildOperatorPromptBlock("name-only")).toBe("## Operator\n\nThe operator of this instance is Frank.");

    registerOperatorCardFacts(() => ({
      name: "Frank",
      activeMode: { name: "Current", setBy: "Existing routing" },
    }));
    expect(buildOperatorPromptBlock("notes")).toContain("Notification mode: Current (set by Existing routing).");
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
});
