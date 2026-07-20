import { describe, expect, it, vi } from "vitest";
import { handleScopedChannelError, withChannelErrorBoundary } from "./channel-error-boundary.js";

describe("channel error boundary", () => {
  it("does not claim errors outside a channel account scope", () => {
    expect(handleScopedChannelError(new Error("gateway bug"), "unhandledRejection")).toBe(false);
  });

  it("keeps channel ownership across detached promise work", async () => {
    const onError = vi.fn();
    const handled = await new Promise<boolean>((resolve) => {
      withChannelErrorBoundary(
        {
          channelId: "discord",
          accountId: "broken-account",
          onError,
        },
        () => {
          void Promise.resolve().then(() => {
            resolve(
              handleScopedChannelError(new Error("detached channel failure"), "unhandledRejection"),
            );
          });
        },
      );
    });

    expect(handled).toBe(true);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "detached channel failure" }),
      "unhandledRejection",
    );
  });

  it("fails open when the account error handler itself throws", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const handled = withChannelErrorBoundary(
      {
        channelId: "discord",
        accountId: "broken-account",
        onError: () => {
          throw new Error("boundary callback failed");
        },
      },
      () => handleScopedChannelError(new Error("channel failure"), "uncaughtException"),
    );

    expect(handled).toBe(false);
    expect(consoleError).toHaveBeenCalledWith(
      "[openclaw] Channel error boundary failed (discord:broken-account):",
      expect.stringContaining("boundary callback failed"),
    );
    consoleError.mockRestore();
  });
});
