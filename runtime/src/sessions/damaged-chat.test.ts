import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionStore } from "../config/sessions/session-store.js";
import { damagedChatNoticePath } from "./damaged-chat-notice.js";
import { isReplaceableChat, readDamagedChat } from "./damaged-chat.js";

const corrupt = { state: "corrupt" as const, updatedAt: 1, identity: "x", titleSource: null };
const foundEntry = { state: "found" as const, entry: { sessionId: "s-1", updatedAt: 1 } };

describe("a damaged chat", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["agent:main:aa:1", true],
    ["agent:main:dashboard:1", true],
    ["agent:main:voice:1", true],
    ["agent:main:VOICE:1", true],
    ["agent:main:voice:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:main:subagent:1", true],
    ["agent:claude:acp:1", true],
    ["agent:main:flowdown:1", true],
    ["agent:main:software:1", true],
    ["agent:main:software:direct:1", true],
    ["agent:main:flow-runtime:run-1:call-1", true],
    ["agent:main:prepared-task:task-1", true],
    ["agent:main:cron:job:run:run-1", true],
    ["agent:main:openai:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:main:openresponses:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:main:hook:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80", true],
    ["agent:passthrough:main", true],
    ["agent:passthrough:aa:1", true],
    ["agent:passthrough:custom:1", true],
    ["agent:passthrough:openai-user:alice", true],
    ["agent:passthrough:voice:15551234567", true],
    ["agent:main:something-new:1", true],
    ["agent:main:main", false],
    ["agent:main:main:sentry", false],
    ["agent:main:telegram:default:direct:1", false],
    ["agent:main:discord:channel:1", false],
    ["agent:main:cron:job", false],
    ["agent:main:openai-user:alice", false],
    ["openai-user:alice", false],
    ["agent:main:openresponses-user:alice", false],
    ["openresponses-user:alice", false],
    ["voice:15551234567", false],
    ["agent:main:voice:15551234567", false],
    ["hook:gmail:inbox", false],
    ["agent:main:hook:alerts", false],
    ["global", false],
    ["global:sentry", false],
    ["agent:main:global:sentry", false],
    ["main", false],
    ["main:sentry", false],
  ])("%s can be replaced by a new chat: %s", (sessionKey, replaceable) => {
    expect(isReplaceableChat(sessionKey)).toBe(replaceable);
  });

  it("treats a configured custom mainKey and its sentry chat as fixed-address chats", () => {
    expect(isReplaceableChat("agent:ops:work", { mainKey: "work" })).toBe(false);
    expect(isReplaceableChat("agent:ops:work:sentry", { mainKey: "work" })).toBe(false);
    expect(isReplaceableChat("agent:ops:other", { mainKey: "work" })).toBe(true);
  });

  it("answers healthy immediately when the exact key is found without checking other spellings", () => {
    const strict = vi.spyOn(SessionStore, "getStrict").mockReturnValue(foundEntry);
    const find = vi.spyOn(SessionStore, "findDamagedKeys");
    expect(readDamagedChat("/store", "agent:main:main")).toBeUndefined();
    expect(strict).toHaveBeenCalledWith("/store", "agent:main:main");
    expect(find).not.toHaveBeenCalled();
  });

  it("stops immediately when the exact key is corrupt", () => {
    vi.spyOn(SessionStore, "getStrict").mockReturnValue(corrupt);
    const find = vi.spyOn(SessionStore, "findDamagedKeys");
    expect(readDamagedChat("/store", "agent:main:main")).toEqual({ replaceable: false });
    expect(find).not.toHaveBeenCalled();
  });

  it("checks case and alias spellings only when the exact key is missing", () => {
    vi.spyOn(SessionStore, "getStrict").mockReturnValue({ state: "missing" });
    const find = vi.spyOn(SessionStore, "findDamagedKeys").mockReturnValue({
      state: "ok",
      keys: ["agent:main:MAIN"],
    });
    expect(readDamagedChat("/store", "agent:main:main")).toEqual({ replaceable: false });
    expect(find).toHaveBeenCalledWith("/store", ["agent:main:main", "main"]);
  });

  it("is not one whose store can't be read, for a moment or for good", () => {
    const read = vi.spyOn(SessionStore, "getStrict").mockReturnValue({ state: "unavailable" });
    expect(readDamagedChat("/store", "agent:main:main")).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);

    read.mockReturnValueOnce({ state: "unavailable" }).mockReturnValueOnce({ state: "missing" });
    vi.spyOn(SessionStore, "findDamagedKeys").mockReturnValue({ state: "ok", keys: [] });
    expect(readDamagedChat("/store", "agent:main:main")).toBeUndefined();
  });

  it.each([
    ["voice:15551234567", {}, "/chat/agent/main/voice/15551234567"],
    ["global:sentry", {}, "/chat/agent/main/global/sentry"],
    ["global", { session: { scope: "global" as const, mainKey: "work" } }, "/chat/agent/main/work"],
    ["agent:main:main:sentry", {}, "/chat/agent/main/main/sentry"],
  ])("builds an openable /chat/agent/ notice path for %s", (sessionKey, cfg, expectedPath) => {
    const noticePath = damagedChatNoticePath(sessionKey, cfg);
    expect(noticePath).toBe(expectedPath);
    expect(noticePath.startsWith("/chat/agent/")).toBe(true);
  });
});
