/**
 * `ui.cards.saveValues` at the gateway: a WRITE, refused by name before the cards are installed, a request error only
 * for a missing or malformed session key, and every other refusal an answer the page reads (`{ ok: false, code }`).
 * The operator's chat is decided from the connection, never from the request. The rules themselves are
 * `card-edits.hostile.test.ts`'s.
 */

import { describe, expect, it, vi } from "vitest";
import { resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../gateway/method-scopes.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import type { CardEditsService } from "./card-edits.js";
import { isOperatorChatConnection } from "./index.js";
import { createUiCardsSaveHandlers, UI_CARDS_SAVE_VALUES_METHOD } from "./save-rpc.js";

async function call(
  params: unknown,
  opts: { edits?: CardEditsService | null; operatorChat?: boolean; client?: GatewayClient | null } = {},
) {
  const save = vi.fn<CardEditsService["save"]>(() => ({ ok: true }));
  const edits = opts.edits === undefined ? { save, read: vi.fn() } : opts.edits;
  const operatorChat = vi.fn(() => opts.operatorChat ?? true);
  const handlers = createUiCardsSaveHandlers({ edits: () => edits, operatorChat });
  const respond = vi.fn();
  await handlers[UI_CARDS_SAVE_VALUES_METHOD]({
    params: params as Record<string, unknown>,
    respond: respond as never,
    req: { type: "req", id: "1", method: UI_CARDS_SAVE_VALUES_METHOD },
    client: opts.client ?? null,
    isWebchatConnect: () => false,
    context: {} as never,
  });
  return { response: respond.mock.calls[0] as [boolean, unknown, { code?: string } | undefined], save, operatorChat };
}

describe("ui.cards.saveValues", () => {
  it("is a WRITE", () => {
    expect(resolveRequiredOperatorScopeForMethod(UI_CARDS_SAVE_VALUES_METHOD)).toBe(WRITE_SCOPE);
  });

  it("refuses by name before the cards are installed", async () => {
    const { response } = await call({ sessionKey: "agent:main:main" }, { edits: null });
    expect(response[0]).toBe(false);
    expect(response[2]?.code).toBe("UNAVAILABLE");
  });

  it("is a request error only without a session key", async () => {
    for (const params of [{}, { sessionKey: "" }, { sessionKey: 42 }]) {
      const { response, save } = await call(params);
      expect(response[0], JSON.stringify(params)).toBe(false);
      expect(response[2]?.code).toBe("INVALID_REQUEST");
      expect(save).not.toHaveBeenCalled();
    }
  });

  it("hands the request, the chat and the connection's own verdict to the edits, and answers with what they say", async () => {
    const client = { connect: { role: "operator" } } as unknown as GatewayClient;
    const params = {
      sessionKey: "agent:main:main",
      uiId: "ui_abcdefghijklmnopqrst",
      round: 1,
      revision: 1,
      values: { body: "x" },
      operatorChat: true,
    };
    const { response, save, operatorChat } = await call(params, { operatorChat: false, client });
    expect(operatorChat).toHaveBeenCalledWith(client);
    // The request's own word on who it is counts for nothing.
    expect(save).toHaveBeenCalledWith({ raw: params, sessionKey: "agent:main:main", operatorChat: false });
    expect(response).toEqual([true, { ok: true }]);
  });

  it("refuses server-marked non-chat callers even if they claim the chat UI client identity (T-a785c46913a2)", () => {
    const claimedUi = {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
      },
    };
    expect(isOperatorChatConnection(claimedUi as unknown as GatewayClient)).toBe(true);
    expect(
      isOperatorChatConnection({
        ...claimedUi,
        connect: { ...claimedUi.connect, scopes: ["operator.read", "operator.write"] },
      } as unknown as GatewayClient),
    ).toBe(false);
    expect(
      isOperatorChatConnection({
        ...claimedUi,
        connect: { ...claimedUi.connect, role: "node" },
      } as unknown as GatewayClient),
    ).toBe(false);
    expect(
      isOperatorChatConnection({
        ...claimedUi,
        internal: { apiKeyCaller: { keyId: "k1", allowedMethods: new Set(["ui.cards.saveValues"]) } },
      } as unknown as GatewayClient),
    ).toBe(false);
    expect(
      isOperatorChatConnection({
        ...claimedUi,
        internal: { localRuntimeCapability: { scope: "backend" } },
      } as unknown as GatewayClient),
    ).toBe(false);
  });
});
