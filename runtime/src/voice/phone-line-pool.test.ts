/**
 * A self-hosted phone line pays from the pool its settings name. A pool that is unset or not on this install never
 * refuses or drops the call: it is answered on the Default Pool, the log says so, and the operator is told once.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }),
}));

const { resetPhoneLinePoolNotices, resolvePhoneLinePool } = await import("./phone-line-voice.js");

function deps() {
  const notify = vi.fn(async (_message: string): Promise<unknown> => undefined);
  return { notify, value: { poolExists: (id: string) => id === "g1", notify } };
}

beforeEach(() => {
  resetPhoneLinePoolNotices();
  warn.mockClear();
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

  it("answers a line with no pool set on Default, with the same log line and one notice", () => {
    const { value, notify } = deps();
    expect(resolvePhoneLinePool({ line: "voice-call" }, value)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("evt=voice-call.pool-unknown line=voice-call pool=(unset) fallback=default");
    expect(notify).toHaveBeenCalledTimes(1);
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
});
