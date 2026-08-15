import { describe, expect, it, vi } from "vitest";
import { handleGatewayRequest } from "./server-methods.js";

describe("chat.history.page core ownership", () => {
  it("cannot be shadowed by a stale plugin handler", async () => {
    const stalePluginHandler = vi.fn(({ respond }) => respond(true, { stale: true }));
    const respond = vi.fn();

    await handleGatewayRequest({
      req: {
        id: "history-page-precedence",
        type: "req",
        method: "chat.history.page",
        params: {},
      },
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
      extraHandlers: { "chat.history.page": stalePluginHandler },
    });

    expect(stalePluginHandler).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("invalid chat.history.page params"),
      }),
      // respond now takes a trailing meta argument.
      undefined,
    );
  });
});
