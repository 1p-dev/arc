/**
 * Item 39 (trust, 24 Nov 10:10): a system entry whose words come from another instance (a share notice) is stamped
 * remote and goes through the steer check, so it never joins an inside turn; it falls back to the passive append.
 */
import { describe, expect, it, vi } from "vitest";
import { deliverPassiveSystemEntry } from "./passive-entry.js";

describe("a passive system entry from another instance (item 39)", () => {
  it("hands the steer its stated origin, and falls back to the append when the run refuses it", async () => {
    const steer = vi.fn((_sessionId: string, _entry: unknown, opts: { onRejected?: (reason: string) => void }) => {
      opts.onRejected?.("origin_mismatch");
      return false;
    });
    const append = vi.fn(async () => ({}) as never);
    const outcome = await deliverPassiveSystemEntry(
      { sessionKey: "agent:main:main", type: "share-notice", text: "A member joined the share", idempotencyKey: "n1" },
      {
        steer: steer as never,
        append: append as never,
        resolveSessionId: () => ({ sessionId: "sid", canonicalKey: "agent:main:main" }),
      },
      { messageOrigin: "remote" },
    );
    expect(steer.mock.calls[0]?.[2]).toMatchObject({ messageOrigin: "remote" });
    expect(outcome).toBe("appended");
    expect(append).toHaveBeenCalledTimes(1);
  });
});
