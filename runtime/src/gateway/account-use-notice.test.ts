import { describe, expect, it, vi } from "vitest";
import {
  type AccountUseNoticeDeps,
  type AccountUseNoticeRecord,
  announceAccountUse,
  noteCleanedRules,
  runAccountUseUpgrade,
} from "./account-use-notice.js";

// The upgrade's one bell notice (Use in Arc, T-1206): kept until it rings, rung once.

function deps(turnedOff: Array<{ profileId: string; name: string; reason?: string }>) {
  let record: AccountUseNoticeRecord = { version: 1 };
  const notify = vi.fn(async () => undefined);
  const d: AccountUseNoticeDeps = {
    record: vi.fn(async () => ({ turnedOff, unattendedRecorded: 0, since: 1 })),
    countRules: () => 11,
    readRecord: async () => record,
    writeRecord: async (next) => {
      record = next;
    },
    notify,
  };
  return { d, notify, current: () => record };
}

describe("the account-use upgrade notice", () => {
  it("keeps what it will say, rings once, and then holds nothing", async () => {
    const { d, notify, current } = deps([{ profileId: "p:a2", name: "D1", reason: "Its terms limit other apps." }]);
    await runAccountUseUpgrade(d);
    expect(current().pending).toMatchObject({ rulesNamingThem: 11 });
    await noteCleanedRules({ rules: 2, names: ["D2"] }, d);
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(String(notify.mock.calls[0]?.[0])).toContain("11 routing rules that named it skip it");
    expect(String(notify.mock.calls[0]?.[0])).toContain("2 routing rules no longer name D2");
    expect(current()).toEqual({ version: 1 });
    await announceAccountUse(d);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("says nothing when the upgrade turned nothing off", async () => {
    const { d, notify } = deps([]);
    await runAccountUseUpgrade(d);
    await announceAccountUse(d);
    expect(notify).not.toHaveBeenCalled();
  });
});
