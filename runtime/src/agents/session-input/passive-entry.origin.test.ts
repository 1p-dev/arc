/**
 * Item 39 (trust, 24 Nov 10:10): a system entry whose words come from outside this installation is stamped with where
 * they came from and goes through the steer check, so it never joins an inside turn; it falls back to the passive
 * append. A share member's own entry carries sharing's mark there too.
 */
import { describe, expect, it, vi } from "vitest";
import { deliverPassiveSystemEntry, refuseSteer } from "./passive-entry.js";

const entry = {
  sessionKey: "agent:main:main",
  type: "panel-event" as const,
  text: "A visitor closed the page.",
  idempotencyKey: "n1",
};
const resolveSessionId = () => ({ sessionId: "sid", canonicalKey: "agent:main:main" });

describe("a passive system entry from outside", () => {
  it("hands the steer its stated origin, and falls back to the append when the run refuses it", async () => {
    const steer = vi.fn((_sessionId: string, _entry: unknown, opts: { onRejected?: (reason: string) => void }) => {
      opts.onRejected?.("origin_mismatch");
      return false;
    });
    const append = vi.fn(async () => ({}) as never);
    const outcome = await deliverPassiveSystemEntry(
      entry,
      { steer: steer as never, append: append as never, resolveSessionId },
      { messageOrigin: "contact" },
    );
    expect(steer.mock.calls[0]?.[2]).toMatchObject({ messageOrigin: "contact" });
    expect(steer.mock.calls[0]?.[2]).not.toHaveProperty("shareMember");
    expect(outcome).toBe("appended");
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("hands the steer a share member's mark beside the origin", async () => {
    const steer = vi.fn((..._args: unknown[]) => true);
    await deliverPassiveSystemEntry(
      { ...entry, type: "share-notice" },
      { steer: steer as never, append: vi.fn(), resolveSessionId },
      { messageOrigin: "remote", shareMember: true },
    );
    expect(steer.mock.calls[0]?.[2]).toMatchObject({ messageOrigin: "remote", shareMember: true });
  });
});

describe("what became of a passive entry", () => {
  it("is written only once the append has succeeded, though the caller does not wait for it", async () => {
    let finish: (result: { ok: boolean }) => void = () => {};
    const append = vi.fn((..._args: unknown[]) => new Promise<{ ok: boolean }>((resolve) => (finish = resolve)));
    const afterWrite = async () => {};
    const settled: string[] = [];
    await expect(
      deliverPassiveSystemEntry(
        entry,
        { steer: refuseSteer, append: append as never, resolveSessionId },
        { afterWrite, onSettled: (result) => settled.push(result) },
      ),
    ).resolves.toBe("appended");
    expect(append).toHaveBeenCalledWith(entry, { afterTranscriptWrite: afterWrite });
    expect(settled).toEqual([]);
    finish({ ok: true });
    await vi.waitFor(() => expect(settled).toEqual(["written"]));
  });

  it("is failed when the append fails or throws, and when the session is not there", async () => {
    const settled: string[] = [];
    const onSettled = (result: string) => settled.push(result);
    const failing = [
      vi.fn(async () => ({ ok: false })),
      vi.fn(async () => {
        throw new Error("draining");
      }),
    ];
    for (const append of failing) {
      await deliverPassiveSystemEntry(entry, { steer: refuseSteer, append, resolveSessionId }, { onSettled });
    }
    await deliverPassiveSystemEntry(
      entry,
      { resolveSessionId: () => ({ sessionId: null, canonicalKey: "x" }) },
      { onSettled },
    );
    await vi.waitFor(() => expect(settled).toEqual(["failed", "failed", "failed"]));
  });

  it("is read when the running turn takes it in, and settles through the append when that turn loses it", async () => {
    type Opts = { onDrained?: () => void; onLost?: () => void };
    const taken: Opts[] = [];
    const steer = vi.fn((_id: string, _entry: unknown, opts: Opts) => taken.push(opts) > 0);
    const settled: string[] = [];
    const deps = { steer: steer as never, append: vi.fn(async () => ({ ok: true })), resolveSessionId };
    const stamp = { onSettled: (result: string) => settled.push(result) };
    await deliverPassiveSystemEntry(entry, deps, stamp);
    await deliverPassiveSystemEntry(entry, deps, stamp);
    expect(settled).toEqual([]);
    taken[0]?.onDrained?.();
    expect(settled).toEqual(["read"]);
    taken[1]?.onLost?.();
    await vi.waitFor(() => expect(settled).toEqual(["read", "written"]));
  });
});
