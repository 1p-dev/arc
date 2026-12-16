/**
 * A self-hosted phone line pays from the pool its settings name. A pool that is unset or not on this install never
 * refuses or drops the call: it is answered on the Default Pool. Unset is quiet (a log line only); a named pool that is
 * not on this install is logged each time and the operator is told once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ info, warn, error: vi.fn(), debug: vi.fn() }),
}));

const { resetPhoneLinePoolNotices, resolvePhoneLinePool } = await import("./phone-line-voice.js");

function deps() {
  const notify = vi.fn(async (_message: string): Promise<unknown> => undefined);
  return {
    notify,
    value: {
      poolState: (id: string) => (id === "g1" ? ("present" as const) : ("missing" as const)),
      notify,
    },
  };
}

beforeEach(() => {
  resetPhoneLinePoolNotices();
  warn.mockClear();
  info.mockClear();
});

describe("resolvePhoneLinePool", () => {
  it("is the pool the line names when it is on this install, with no log and no notice", () => {
    const { value, notify } = deps();
    expect(resolvePhoneLinePool({ line: "+442079460000", poolId: "g1" }, value)).toBe("g1");
    expect(warn).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("answers an unknown pool on Default: logs the fallback and raises the notice once", () => {
    const { value, notify } = deps();
    expect(resolvePhoneLinePool({ line: "+442079460000", poolId: "gone" }, value)).toBeUndefined();
    expect(resolvePhoneLinePool({ line: "+442079460000", poolId: "gone" }, value)).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("evt=voice-call.pool-unknown line=+442079460000 pool=gone fallback=default");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0]).toContain("+442079460000");
    expect(notify.mock.calls[0]?.[0]).toContain("responsePoolId");
  });

  it("answers a line with no pool set on Default: one log line per line, and no notice", () => {
    const { value, notify } = deps();
    expect(resolvePhoneLinePool({ line: "voice-call" }, value)).toBeUndefined();
    expect(resolvePhoneLinePool({ line: "voice-call", poolId: "  " }, value)).toBeUndefined();
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("evt=voice-call.pool-unknown line=voice-call pool=(unset) fallback=default");
    expect(warn).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it("raises the notice again for another line or another pool, and when the notice failed to send", async () => {
    const { value, notify } = deps();
    resolvePhoneLinePool({ line: "a", poolId: "gone" }, value);
    resolvePhoneLinePool({ line: "b", poolId: "gone" }, value);
    resolvePhoneLinePool({ line: "a", poolId: "other" }, value);
    expect(notify).toHaveBeenCalledTimes(3);

    notify.mockRejectedValueOnce(new Error("no channel"));
    resolvePhoneLinePool({ line: "c", poolId: "gone" }, value);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("pool-notice-failed")));
    resolvePhoneLinePool({ line: "c", poolId: "gone" }, value);
    expect(notify).toHaveBeenCalledTimes(5);
  });

  it("answers on Default when the pools cannot be read: a 'couldn't be read' notice once, never a 'does not exist' one", () => {
    const { value, notify } = deps();
    const unreadable = { ...value, poolState: () => "unreadable" as const };
    expect(resolvePhoneLinePool({ line: "+442079460000", poolId: "g1" }, unreadable)).toBeUndefined();
    expect(resolvePhoneLinePool({ line: "+442079460000", poolId: "g1" }, unreadable)).toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith("evt=voice-call.pool-unreadable line=+442079460000 pool=g1 fallback=default");
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("pool-unknown"));
    expect(notify).toHaveBeenCalledTimes(1);
    const message = String(notify.mock.calls[0]?.[0]);
    expect(message).toContain("couldn't be read");
    expect(message).toContain("+442079460000");
    expect(message).not.toContain("does not exist");

    // Once the pools read again, a pool that really is missing still gets its own notice.
    expect(resolvePhoneLinePool({ line: "+442079460000", poolId: "gone" }, value)).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[0]).toContain("does not exist");
  });

  it("does not read the pools for a line with no pool set, so an unreadable store stays silent there", () => {
    const { notify } = deps();
    const poolState = vi.fn(() => "unreadable" as const);
    expect(resolvePhoneLinePool({ line: "voice-call" }, { poolState, notify })).toBeUndefined();
    expect(poolState).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
