/**
 * A-1127-14 review F2: a Telegram group payload must key as a group, never as a direct chat. The turn's origin reads
 * the chat's kind from the session key, so a group message on a `direct` key would make a group member look like a
 * direct contact. These tests feed raw Telegram messages through the real context builder and read the key it makes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEntryOrigin } from "../../../src/sessions/message-origin.js";
import { deriveSessionChatType } from "../../../src/sessions/session-key-utils.js";

const recordInboundSessionMock = vi.fn().mockResolvedValue(undefined);
vi.mock("player-one/plugin-sdk/conversation-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("player-one/plugin-sdk/conversation-runtime")>();
  return {
    ...actual,
    recordInboundSession: (...args: unknown[]) => recordInboundSessionMock(...args),
  };
});

type ContextHarness = typeof import("./bot-message-context.test-harness.js");
let buildTelegramMessageContextForTest: ContextHarness["buildTelegramMessageContextForTest"];
let clearRuntimeConfigSnapshot: typeof import("../../../src/config/config.js").clearRuntimeConfigSnapshot;
let setRuntimeConfigSnapshot: typeof import("../../../src/config/config.js").setRuntimeConfigSnapshot;

const baseCfg = {
  agents: { defaults: { model: "anthropic/claude-opus-4-5", workspace: "/tmp/player-one" } },
  channels: { telegram: {} },
  messages: { groupChat: { mentionPatterns: [] } },
};

function originOfKey(sessionKey: string) {
  return resolveEntryOrigin({ externalChannel: true, chatType: deriveSessionChatType(sessionKey) });
}

describe("Telegram origin kind from the payload (A-1127-14 F2)", () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } = await import("../../../src/config/config.js"));
    ({ buildTelegramMessageContextForTest } = await import("./bot-message-context.test-harness.js"));
    setRuntimeConfigSnapshot(baseCfg);
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    recordInboundSessionMock.mockClear();
  });

  it.each(["group", "supergroup"] as const)("keys a %s message as a group chat, not a direct one", async (type) => {
    const ctx = await buildTelegramMessageContextForTest({
      cfg: baseCfg,
      message: {
        message_id: 1,
        chat: { id: -1001234567890, type, title: "Team" },
        date: 1_700_000_000,
        text: "hello everyone",
        from: { id: 42, first_name: "Alice" },
      },
      options: { forceWasMentioned: true },
      resolveGroupActivation: () => true,
    });

    const sessionKey = ctx?.ctxPayload?.SessionKey ?? "";
    expect(sessionKey).toContain(":group:");
    expect(sessionKey).not.toContain(":direct:");
    expect(deriveSessionChatType(sessionKey)).toBe("group");
    expect(originOfKey(sessionKey)).toBe("group");
  });

  it("keys a private message as a direct chat", async () => {
    const ctx = await buildTelegramMessageContextForTest({
      cfg: baseCfg,
      message: {
        message_id: 2,
        chat: { id: 42, type: "private" },
        date: 1_700_000_000,
        text: "hello",
        from: { id: 42, first_name: "Alice" },
      },
    });

    const sessionKey = ctx?.ctxPayload?.SessionKey ?? "";
    expect(sessionKey).toContain(":direct:");
    expect(deriveSessionChatType(sessionKey)).toBe("direct");
    expect(originOfKey(sessionKey)).toBe("direct");
  });
});
