/**
 * `chat.mode` moved from the plugin's `rpc/conversation-mode.ts` into the core
 * handler table. The web UI reads this payload directly
 * (`ui/src/hooks/useSpeakBackMode.ts`), so both success shapes and both error
 * codes are contracts, and so is the method still being announced to clients
 * and still resolving to the scope it resolved to as a plugin method.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  isWriteMethod,
  resolveRequiredOperatorScopeForMethod,
  WRITE_SCOPE,
} from "../method-scopes.js";
import { listGatewayMethods } from "../server-methods-list.js";

const { getSpeakBackMode, setSpeakBackMode } = vi.hoisted(() => ({
  getSpeakBackMode: vi.fn(
    (): { enabled: boolean; activationId?: string } => ({ enabled: false }),
  ),
  setSpeakBackMode: vi.fn(async () => ({ enabled: true, changed: true, activationId: "a1" })),
}));

vi.mock("../../voice/conversation-modes.js", () => ({
  getSpeakBackMode,
  setSpeakBackMode,
  SPEAK_BACK_MODE: "speak-back",
}));

const { voiceHandlers } = await import("./voice.js");
const { coreGatewayHandlers } = await import("../server-methods.js");

type Responded = { ok: boolean; payload?: unknown; error?: unknown };

async function invoke(params: Record<string, unknown>): Promise<Responded> {
  let seen: Responded = { ok: false };
  const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
    seen = { ok, payload, error };
  };
  await voiceHandlers["chat.mode"]!({ params, respond } as never);
  return seen;
}

describe("chat.mode as a core gateway method", () => {
  beforeEach(() => {
    getSpeakBackMode.mockClear().mockReturnValue({ enabled: false });
    setSpeakBackMode
      .mockClear()
      .mockResolvedValue({ enabled: true, changed: true, activationId: "a1" });
  });

  it("is in the core handler table and still announced to clients", () => {
    // Both halves matter: the handler has to be reachable, and the announced
    // list has to be the same one clients saw while the plugin registered it,
    // or a UI capability check silently loses the mode control. Since
    // `c533bdf72` the list DERIVES from the handler table, so the second
    // assertion is now a consequence of the first rather than a separate
    // registration -- it is kept because it is the property that matters, not
    // the mechanism that provides it.
    expect(coreGatewayHandlers["chat.mode"]).toBe(voiceHandlers["chat.mode"]);
    expect(listGatewayMethods()).toContain("chat.mode");
  });

  it("resolves to the scope an unclassified plugin method resolved to", () => {
    expect(resolveRequiredOperatorScopeForMethod("chat.mode")).toBe(WRITE_SCOPE);
    expect(isWriteMethod("chat.mode")).toBe(true);
  });

  it("registers, classifies and advertises all thirteen voice.* methods", () => {
    // The list is the contract the Voice settings page and the orb call; it was
    // thirteen plugin registrations and is thirteen core handlers now.
    const VOICE_METHODS = [
      "voice.session.start",
      "voice.session.prime",
      "voice.session.get",
      "voice.session.end",
      "voice.event",
      "voice.credential.upsert",
      "voice.credential.list",
      "voice.credential.remove",
      "voice.provider.listVoices",
      "voice.config.get",
      "voice.config.set",
      "voice.tunnel.status",
      "voice.tunnel.ping",
    ] as const;
    expect(Object.keys(voiceHandlers).toSorted()).toEqual(
      ["chat.mode", ...VOICE_METHODS].toSorted(),
    );
    const announced = listGatewayMethods();
    for (const method of VOICE_METHODS) {
      expect(coreGatewayHandlers[method], method).toBe(voiceHandlers[method]);
      // WRITE for all thirteen, the reads included: the scope an unclassified
      // plugin method already resolved to. Loosening a read is a separate
      // decision, not a move.
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
      expect(announced, method).toContain(method);
    }
  });

  it("rejects a request missing a locator or naming another mode", async () => {
    const expected = {
      code: "chat_mode_invalid",
      message: "Provide sessionKey, agentId, and mode (speak-back).",
    };
    for (const params of [
      { agentId: "main", mode: "speak-back", action: "get" },
      { sessionKey: "agent:main:chat", mode: "speak-back", action: "get" },
      { sessionKey: "agent:main:chat", agentId: "main", mode: "listen-back", action: "get" },
      { sessionKey: "   ", agentId: "main", mode: "speak-back", action: "get" },
    ]) {
      const result = await invoke(params);
      expect(result.ok).toBe(false);
      expect(result.error).toEqual(expected);
    }
    expect(setSpeakBackMode).not.toHaveBeenCalled();
    expect(getSpeakBackMode).not.toHaveBeenCalled();
  });

  it("answers a get with the mode and the store's view", async () => {
    getSpeakBackMode.mockReturnValue({ enabled: true, activationId: "act-9" });
    const result = await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "get",
    });
    expect(result).toEqual({
      ok: true,
      payload: { mode: "speak-back", enabled: true, activationId: "act-9" },
      error: undefined,
    });
    expect(getSpeakBackMode).toHaveBeenCalledWith("main", "agent:main:chat");
  });

  it("rejects an action that is neither get nor a well-formed set", async () => {
    const expected = {
      code: "chat_mode_action_invalid",
      message: "Use action get, or action set with enabled true or false.",
    };
    for (const params of [
      { action: "toggle" },
      { action: "set" },
      { action: "set", enabled: "yes" },
    ]) {
      const result = await invoke({
        sessionKey: "agent:main:chat",
        agentId: "main",
        mode: "speak-back",
        ...params,
      });
      expect(result.ok).toBe(false);
      expect(result.error).toEqual(expected);
    }
    expect(setSpeakBackMode).not.toHaveBeenCalled();
  });

  it("passes a set through and returns the mode beside the store's result", async () => {
    const result = await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "set",
      enabled: true,
      activationId: "  act-1  ",
    });
    expect(setSpeakBackMode).toHaveBeenCalledWith({
      agentId: "main",
      sessionKey: "agent:main:chat",
      enabled: true,
      activationId: "act-1",
    });
    expect(result).toEqual({
      ok: true,
      payload: { mode: "speak-back", enabled: true, changed: true, activationId: "a1" },
      error: undefined,
    });
  });

  it("passes a non-string activation id through as undefined", async () => {
    await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "set",
      enabled: false,
      activationId: 7,
    });
    expect(setSpeakBackMode).toHaveBeenCalledWith(
      expect.objectContaining({ activationId: undefined, enabled: false }),
    );
  });

  it("reports a store failure as chat_mode_error rather than throwing", async () => {
    setSpeakBackMode.mockRejectedValue(new Error("store unavailable"));
    const result = await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "set",
      enabled: true,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toEqual({ code: "chat_mode_error", message: "store unavailable" });
  });
});
