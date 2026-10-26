import { describe, expect, it, vi } from "vitest";
import { deliverPassiveSystemEntry } from "./passive-entry.js";

const params = {
  sessionKey: "agent:main:aa:one",
  type: "panel-event" as const,
  text: "The person closed a tab.",
  idempotencyKey: "panel-event:1",
};
const resolveSessionId = () => ({ sessionId: "sess-1", canonicalKey: "agent:main:aa:one" });

describe("deliverPassiveSystemEntry", () => {
  it("joins the running turn when there is one, and appends nothing", async () => {
    const steer = vi.fn(() => true);
    const append = vi.fn(async () => ({ ok: true as const }));
    await expect(deliverPassiveSystemEntry(params, { steer, append, resolveSessionId })).resolves.toBe("steered");
    expect(steer).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ type: "panel-event", idempotencyKey: "panel-event:1" }),
      expect.objectContaining({ sessionKey: "agent:main:aa:one" }),
    );
    expect(append).not.toHaveBeenCalled();
  });

  it("keeps a lifecycle card's fold and model window when it is steered, as an append would", async () => {
    const steer = vi.fn(() => true);
    const append = vi.fn(async () => ({ ok: true as const }));
    const card = { ...params, rollupKey: "share-request:r1", modelContextLimit: 1, data: { requestId: "r1" } };
    await expect(deliverPassiveSystemEntry(card, { steer, append, resolveSessionId })).resolves.toBe("steered");
    expect(steer).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ rollupKey: "share-request:r1", modelContextLimit: 1, data: { requestId: "r1" } }),
      expect.anything(),
    );
  });

  it("records the entry with no turn when nothing runs", async () => {
    const steer = vi.fn(() => false);
    const append = vi.fn(async () => ({ ok: true as const }));
    await expect(deliverPassiveSystemEntry(params, { steer, append, resolveSessionId })).resolves.toBe("appended");
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(params);
  });

  it("falls back to the append once when the run loses or refuses the steer", async () => {
    let lose: (() => void) | undefined;
    let reject: ((reason: string) => void) | undefined;
    const steer = vi.fn(
      (_id: string, _input: unknown, opts: { onLost?: () => void; onRejected?: (r: string) => void }) => {
        lose = opts.onLost;
        reject = opts.onRejected;
        return true;
      },
    );
    const append = vi.fn(async () => ({ ok: true as const }));
    await expect(deliverPassiveSystemEntry(params, { steer: steer as never, append, resolveSessionId })).resolves.toBe(
      "steered",
    );
    lose?.();
    reject?.("no_active_run");
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("does not append twice when the refusal comes before the steer returns", async () => {
    const steer = vi.fn((_id: string, _input: unknown, opts: { onRejected?: (r: string) => void }) => {
      opts.onRejected?.("no_active_run");
      return false;
    });
    const append = vi.fn(async () => ({ ok: true as const }));
    await expect(deliverPassiveSystemEntry(params, { steer: steer as never, append, resolveSessionId })).resolves.toBe(
      "appended",
    );
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("skips a session with no transcript yet, rather than inventing one", async () => {
    const steer = vi.fn(() => true);
    const append = vi.fn(async () => ({ ok: true as const }));
    await expect(
      deliverPassiveSystemEntry(params, {
        steer,
        append,
        resolveSessionId: () => ({ sessionId: null, canonicalKey: "x" }),
      }),
    ).resolves.toBe("skipped");
    expect(steer).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});
