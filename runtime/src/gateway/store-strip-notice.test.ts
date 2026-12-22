import { afterEach, describe, expect, it } from "vitest";
import {
  recordStoreHealEvent,
  resetStoreHealEventsForTests,
  type StoreHealEvent,
} from "../agents/auth-profiles/store-sidecar.js";
import {
  announceStoreStripEvent,
  formatStoreStripAlertMessage,
  parseStoreStripNoticeRecord,
  startStoreStripNoticeWatcher,
  type StoreStripNoticeDeps,
  type StoreStripNoticeRecord,
} from "./store-strip-notice.js";

function makeMemoryDeps(disarmedPrograms: readonly string[] = []): {
  deps: StoreStripNoticeDeps;
  sent: Array<{ message: string; dedupeKey: string }>;
  getRecord: () => StoreStripNoticeRecord;
} {
  let record: StoreStripNoticeRecord = { version: 1, announcedKeys: [] };
  const sent: Array<{ message: string; dedupeKey: string }> = [];
  return {
    deps: {
      readRecord: async () => structuredClone(record),
      writeRecord: async (next) => {
        record = structuredClone(next);
      },
      notify: async (params) => {
        sent.push(params);
      },
      disarmedPrograms: () => disarmedPrograms,
    },
    sent,
    getRecord: () => record,
  };
}

afterEach(() => {
  resetStoreHealEventsForTests();
});

describe("store-strip operator alert", () => {
  it("formats Form 1 using rewrittenAt (when old CLI saved) and listing only restored items, with no ids, paths, or secrets", () => {
    const event: StoreHealEvent = {
      kind: "restored",
      sidecarSavedAt: Date.UTC(2026, 11, 20, 12, 0),
      rewrittenAt: Date.UTC(2026, 11, 20, 12, 18),
      healedAt: Date.UTC(2026, 11, 20, 12, 45),
      restored: {
        machineSignIns: 2,
        agentUse: true,
        accountUse: true,
        placesAndYeses: true,
        operatorDisabled: false,
        externalCliRemoved: true,
        ownerBilling: false,
        droppedOldCliCount: 2,
        droppedTombstonedCount: 1,
      },
    };

    const text = formatStoreStripAlertMessage(event);
    expect(text).toContain("**Your accounts were rewritten by an older program, and Arc put them back.**");
    expect(text).toContain(
      "Something on this computer, most likely an old OpenClaw or clawdbot command, saved your account list in an older format at 2026-12-20 12:18 UTC.",
    );
    expect(text).not.toContain("12:45 UTC");
    expect(text).toContain("2 sign-ins held on a computer (such as Antigravity)");
    expect(text).toContain('the "Let my agents use it" switches');
    expect(text).toContain('the "Use in Arc" switches');
    expect(text).toContain("where each account is used and your yeses for it");
    expect(text).toContain("accounts you removed");
    // Unrestored items must be omitted.
    expect(text).not.toContain("accounts you switched off");
    expect(text).not.toContain("your account billing settings");
    // Never leaks local paths, profile IDs, or secret-looking tokens.
    expect(text).not.toMatch(/\/home\/|\/Users\/|auth-profiles|sk-|node-pc/);
  });

  it("names a program disarmed in the same boot and says plainly 'noticed at' when rewrittenAt is unavailable", () => {
    const event: StoreHealEvent = {
      kind: "restored",
      sidecarSavedAt: 1_766_000_000_000,
      healedAt: Date.UTC(2026, 11, 20, 12, 30),
      restored: {
        machineSignIns: 1,
        agentUse: false,
        accountUse: false,
        placesAndYeses: false,
        operatorDisabled: false,
        externalCliRemoved: false,
        ownerBilling: false,
        droppedOldCliCount: 0,
        droppedTombstonedCount: 0,
      },
    };

    const text = formatStoreStripAlertMessage(event, ["clawdbot"]);
    expect(text).toContain(
      "An older clawdbot command saved your account list in an older format (noticed at 2026-12-20 12:30 UTC).",
    );
    expect(text).not.toContain("most likely an old OpenClaw or clawdbot command");
    expect(text).toContain("1 sign-in held on a computer (such as Antigravity)");
  });

  it("formats Form 2 (no sidecar) with and without the automatic-yes undo clause", () => {
    const unrestarted: StoreHealEvent = {
      kind: "stripped_no_sidecar",
      detectedAt: 1_766_000_000_000,
      signature: "no-sidecar:unrestarted",
      droppedChatBillingStamps: 0,
    };
    const withoutUndo = formatStoreStripAlertMessage(unrestarted);
    expect(withoutUndo).toContain(
      "**Your accounts were rewritten by an older program, and Arc couldn't put everything back.**",
    );
    expect(withoutUndo).toContain(
      "Accounts that bill per use are now used for chat, and for work agents do on their own, only when you pick them.",
    );
    expect(withoutUndo).not.toContain("Arc undid the automatic yeses");

    const restarted: StoreHealEvent = {
      kind: "stripped_no_sidecar",
      detectedAt: 1_766_000_000_000,
      signature: "no-sidecar:1765000000000",
      droppedChatBillingStamps: 2,
    };
    const withUndo = formatStoreStripAlertMessage(restarted);
    expect(withUndo).toContain(
      "Accounts that bill per use are now used for chat, and for work agents do on their own, only when you pick them, and Arc undid the automatic yeses a restart gave them.",
    );
  });

  it("fires once per rewrite keyed on sidecarSavedAt, and alerts again on a subsequent rewrite", async () => {
    const { deps, sent } = makeMemoryDeps();
    const firstRewrite: StoreHealEvent = {
      kind: "restored",
      sidecarSavedAt: 1_766_000_001_000,
      healedAt: 1_766_000_010_000,
      restored: {
        machineSignIns: 1,
        agentUse: true,
        accountUse: false,
        placesAndYeses: false,
        operatorDisabled: false,
        externalCliRemoved: false,
        ownerBilling: false,
        droppedOldCliCount: 0,
        droppedTombstonedCount: 0,
      },
    };

    expect(await announceStoreStripEvent(firstRewrite, deps)).toBe(true);
    // Same rewrite (same sidecarSavedAt) never fires a second time.
    expect(await announceStoreStripEvent(firstRewrite, deps)).toBe(false);
    expect(sent).toHaveLength(1);

    // A later rewrite has a new sidecarSavedAt and fires once more.
    const secondRewrite: StoreHealEvent = {
      ...firstRewrite,
      sidecarSavedAt: 1_766_000_500_000,
      healedAt: 1_766_000_510_000,
    };
    expect(await announceStoreStripEvent(secondRewrite, deps)).toBe(true);
    expect(await announceStoreStripEvent(secondRewrite, deps)).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("fires Form 2 at most once per stripped-store signature and flushes early-boot + live events via the watcher", async () => {
    const { deps, sent } = makeMemoryDeps(["clawdbot"]);

    const bootNoSidecar: StoreHealEvent = {
      kind: "stripped_no_sidecar",
      detectedAt: 1_766_000_000_000,
      signature: "no-sidecar:unrestarted",
      droppedChatBillingStamps: 0,
    };
    // Event recorded during early boot before the watcher starts.
    recordStoreHealEvent(bootNoSidecar);

    const unsubscribe = await startStoreStripNoticeWatcher(deps);
    try {
      expect(sent).toHaveLength(1);
      expect(sent[0]?.message).toContain("couldn't put everything back");
      expect(sent[0]?.message).toContain("An older clawdbot command");

      // Repeating the same no-sidecar signature does not alert again.
      expect(await announceStoreStripEvent(bootNoSidecar, deps)).toBe(false);
      expect(sent).toHaveLength(1);

      // A live mid-run heal event triggers immediately through the subscription.
      const liveHeal: StoreHealEvent = {
        kind: "restored",
        sidecarSavedAt: 1_766_001_000_000,
        healedAt: 1_766_001_005_000,
        restored: {
          machineSignIns: 0,
          agentUse: false,
          accountUse: true,
          placesAndYeses: true,
          operatorDisabled: false,
          externalCliRemoved: false,
          ownerBilling: false,
          droppedOldCliCount: 1,
          droppedTombstonedCount: 0,
        },
      };
      recordStoreHealEvent(liveHeal);
      // Wait for queued async announcement.
      await announceStoreStripEvent(liveHeal, deps);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.message).toContain("Arc put them back");
    } finally {
      unsubscribe();
    }
  });

  it("sanitizes malformed record files safely", () => {
    expect(parseStoreStripNoticeRecord(null)).toEqual({ version: 1, announcedKeys: [] });
    expect(parseStoreStripNoticeRecord({ announcedKeys: ["ok", 42, "", "ok"] })).toEqual({
      version: 1,
      announcedKeys: ["ok"],
    });
  });
});
