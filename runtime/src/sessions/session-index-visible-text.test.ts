import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionIndexGet, sessionIndexOnMessage, sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { setOperatorTeamChatDisplay } from "../flowdown/runtime/operator-card.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { indexTranscriptMessage } from "./session-index-message.js";
import { detachSurface, refreshSurface } from "./surface-presence.js";

const sessionMetaMocks = vi.hoisted(() => ({
  entries: new Map<string, { teamChatDisplay?: string; startedBy?: string }>(),
}));

vi.mock("./session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionMetaPoint: (sessionKey: string) => sessionMetaMocks.entries.get(sessionKey),
}));

const silentLogger = { warn: () => {} };

const TEAM_CHAT_RECORD = {
  direction: "incoming" as const,
  deliveryMode: "wake" as const,
  threadId: "thread-1",
  fromAgentId: "helper",
  toAgentId: "main",
  fromSessionKey: "agent:helper:subagent:1",
};

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  setOrchestrationDbPathForTests(":memory:");
  sessionMetaMocks.entries.clear();
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

describe("T-1214 visible-text unread and preview rules in session-index-message", () => {
  it("does not mark unread or overwrite lastText for silent tokens, tool-only turns, or empty-after-stripping replies", () => {
    const chat = "agent:main:aa:visible-text-1";
    sessionIndexOnStart({ sessionKey: chat, sessionId: "s-1", agentId: "main" });

    // Seed one real visible reply so we verify later invisible messages do not
    // clobber `lastText` or inflate `unreadAgentCount`.
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "assistant", content: [{ type: "text", text: "Initial visible reply." }] },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Initial visible reply.",
    });

    // Real shapes observed in live transcripts and session_index rows:
    const nonVisibleMessages: unknown[] = [
      // Silent tokens
      { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] },
      { role: "assistant", content: "  NO_REPLY\n" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "nothing to add" },
          { type: "text", text: "NO_REPLY" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "SENTRY_OK" }] },
      { role: "assistant", content: [{ type: "text", text: "HEARTBEAT_OK" }] },
      { role: "assistant", content: [{ type: "text", text: "SENTRY_ACK" }] },
      { role: "assistant", content: [{ type: "text", text: "REPLY_SKIP" }] },
      { role: "assistant", content: [{ type: "text", text: "ANNOUNCE_SKIP" }] },
      // Tool-only turn with progress-note text (real live shape: text + toolCall)
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "running check" },
          { type: "text", text: "[*] Checking build logs" },
          { type: "toolCall", name: "exec", arguments: { cmd: "git status" } },
        ],
      },
      // Pure thinking + toolCall (no text block)
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "running tool" },
          { type: "toolCall", name: "read", arguments: { path: "README.md" } },
        ],
      },
      // Tool result row (must not overwrite lastText)
      { role: "toolResult", content: [{ type: "text", text: '{"exitCode":0,"stdout":"ok"}' }] },
      // Empty after marker stripping
      { role: "assistant", content: "<think>Only private reasoning</think>" },
      { role: "assistant", content: "<think>Private reasoning</think>\nNO_REPLY" },
      { role: "assistant", content: "<final>   </final>" },
      { role: "assistant", content: "[[reply_to_current]]" },
      { role: "assistant", content: "[[audio_as_voice]]" },
      { role: "assistant", content: "[[e:say]][[/e:say]]" },
      { role: "assistant", content: "<!-- hidden metadata comment -->" },
      // Hidden internal assistant turn
      {
        role: "assistant",
        content: "Hidden internal acknowledgment",
        playerOneDisplay: { hidden: true, reason: "internal-system-entry-turn" },
      },
    ];

    for (const message of nonVisibleMessages) {
      indexTranscriptMessage({
        sessionKey: chat,
        agentId: "main",
        message,
        logger: silentLogger,
        source: "test",
      });
    }

    // Count and preview stay exactly at the one visible reply.
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Initial visible reply.",
    });

    // Direct sessionIndexOnMessage calls follow the same rule.
    sessionIndexOnMessage({ sessionKey: chat, role: "assistant", text: "NO_REPLY", unread: true });
    sessionIndexOnMessage({ sessionKey: chat, role: "assistant", text: "SENTRY_OK", unread: true });
    sessionIndexOnMessage({
      sessionKey: chat,
      role: "assistant",
      text: "[*] Checking status",
      unread: true,
    });
    sessionIndexOnMessage({
      sessionKey: chat,
      role: "assistant",
      text: "<think>Only thinking</think>",
      unread: true,
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Initial visible reply.",
    });
  });

  it("strips hidden markers from visible assistant replies for both unread and preview text", () => {
    const chat = "agent:main:aa:visible-text-2";
    sessionIndexOnStart({ sessionKey: chat, sessionId: "s-2", agentId: "main" });

    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "[*] Checking logs\n\nBuild passed cleanly." }],
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Build passed cleanly.",
    });

    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: "<think>Verifying</think>\n<final>[[reply_to:msg-1]] Ready to ship.</final>",
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 2,
      lastText: "Ready to ship.",
    });

    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "assistant", content: "[[e:say]]Spoken reply.[[/e:say]]" },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 3,
      lastText: "Spoken reply.",
    });
  });

  it("applies team_chat_display hide, compact, show, per-chat overrides, and reading presence to team-chat records", () => {
    const chat = "agent:main:aa:team-chat-display-1";
    sessionIndexOnStart({ sessionKey: chat, sessionId: "s-tc-1", agentId: "main" });

    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "assistant", content: "Seed reply" },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Seed reply",
    });

    // 1. Operator setting = hide: neither assistant nor user team-chat records count or overwrite preview.
    setOperatorTeamChatDisplay("hide");
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: "Hidden assistant team update",
        teamChat: TEAM_CHAT_RECORD,
      },
      logger: silentLogger,
      source: "test",
    });
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "user", content: "Hidden user team update", teamChat: TEAM_CHAT_RECORD },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Seed reply",
    });

    // 2. Per-chat override = compact wins over operator hide: counts when visible & unwatched, ignores NO_REPLY.
    sessionMetaMocks.entries.set(chat, { teamChatDisplay: "compact" });
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "assistant", content: "NO_REPLY", teamChat: TEAM_CHAT_RECORD },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Seed reply",
    });

    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: "Visible compact team update",
        teamChat: TEAM_CHAT_RECORD,
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 2,
      lastText: "Visible compact team update",
    });

    // 3. Operator setting = show with per-chat override = hide: per-chat hide wins.
    setOperatorTeamChatDisplay("show");
    sessionMetaMocks.entries.set(chat, { teamChatDisplay: "hide" });
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: "Per-chat hidden team update",
        teamChat: TEAM_CHAT_RECORD,
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 2,
      lastText: "Visible compact team update",
    });

    // 4. Operator setting = show (no per-chat override): visible team-chat counts when unwatched, clears when watched.
    sessionMetaMocks.entries.delete(chat);
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: "Visible show team update",
        teamChat: TEAM_CHAT_RECORD,
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 3,
      lastText: "Visible show team update",
    });

    // When the operator is actively watching the chat, a visible team-chat reply keeps it read.
    refreshSurface(chat, { surface: "webchat", instanceId: "tab-1" });
    try {
      indexTranscriptMessage({
        sessionKey: chat,
        agentId: "main",
        message: { role: "assistant", content: "Watched team update", teamChat: TEAM_CHAT_RECORD },
        logger: silentLogger,
        source: "test",
      });
      expect(sessionIndexGet(chat)).toMatchObject({
        unread: false,
        unreadAgentCount: 0,
        lastText: "Watched team update",
      });
    } finally {
      detachSurface(chat, "webchat", "tab-1");
    }
  });

  it("marks unread for ui_show card turns with empty or notes-only text without overwriting lastText", () => {
    const chat = "agent:main:aa:ui-show-card-1";
    sessionIndexOnStart({ sessionKey: chat, sessionId: "s-card-1", agentId: "main" });

    // Seed with a user message so lastText is known and unread starts at 0.
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "user", content: "Please show me the options." },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: false,
      unreadAgentCount: 0,
      lastText: "Please show me the options.",
    });

    // 1. Plain empty-text + ui_show toolCall (red at base e6fcdddd48: base returned early with unread=false).
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "ui_show", arguments: { title: "Pick an option" } }],
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 1,
      lastText: "Please show me the options.",
    });

    // 2. Notes-only text + ui_show toolCall followed by NO_REPLY (red at base on lastText and at 41ad5540f4 on unread).
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "[*] Building confirmation card" },
          { type: "toolCall", name: "ui_show", arguments: { title: "Confirm deploy" } },
        ],
      },
      logger: silentLogger,
      source: "test",
    });
    indexTranscriptMessage({
      sessionKey: chat,
      agentId: "main",
      message: { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(chat)).toMatchObject({
      unread: true,
      unreadAgentCount: 2,
      lastText: "Please show me the options.",
    });

    // 3. Worker session with ui_show stays read.
    const workerChat = "agent:arc-coder:acp:worker-card-1";
    sessionIndexOnStart({ sessionKey: workerChat, sessionId: "s-worker-card", agentId: "arc-coder" });
    indexTranscriptMessage({
      sessionKey: workerChat,
      agentId: "arc-coder",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "ui_show", arguments: { title: "Worker card" } }],
      },
      logger: silentLogger,
      source: "test",
    });
    expect(sessionIndexGet(workerChat)).toMatchObject({
      unread: false,
      unreadAgentCount: 0,
    });
  });
});
