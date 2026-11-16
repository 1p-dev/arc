import { beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../infra/system-events.js";
import { announceSessionSettingsChange, formatCompactionSettingsEvent } from "../sessions/settings-change.js";
import { validateSessionsPatchParams } from "./protocol/index.js";
import { applySessionsPatchToStore } from "./sessions-patch.js";

// sessions.patch is the one writer of a session's compaction settings: the UI
// calls it for the operator and the agent's tool as the agent
// (private-repo/1p/plans/session-compaction-strategies/sections/02-settings.md).

const KEY = "agent:main:chat:one";

function existing(compaction?: SessionEntry["compaction"]): Record<string, SessionEntry> {
  return { [KEY]: { sessionId: "s-1", updatedAt: 1, ...(compaction ? { compaction } : {}) } };
}

async function patch(store: Record<string, SessionEntry>, compaction: unknown) {
  const result = await applySessionsPatchToStore({
    cfg: {} as PlayerOneConfig,
    store,
    storeKey: KEY,
    patch: { key: KEY, compaction } as never,
  });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result;
}

describe("sessions.patch compaction settings", () => {
  beforeEach(() => {
    resetSystemEventsForTest();
  });

  it("sets the field it names and leaves the others", async () => {
    const store = existing({ trigger: { percent: 50 }, summary: { tokens: 8_000 } });

    const result = await patch(store, { idle: { enabled: false } });

    expect(result.entry.compaction).toEqual({
      trigger: { percent: 50 },
      summary: { tokens: 8_000 },
      idle: { enabled: false },
    });
    expect(store[KEY]?.compaction).toEqual(result.entry.compaction);
  });

  it("returns a field set to null to the default", async () => {
    const result = await patch(existing({ trigger: "full", summary: { percent: 20 } }), { summary: null });

    expect(result.entry.compaction).toEqual({ trigger: "full" });
  });

  it("leaves no settings on the session when a patch clears them all", async () => {
    const result = await patch(existing({ trigger: "full" }), null);

    expect(result.entry).not.toHaveProperty("compaction");
  });

  it("records the change as the other session settings are, and announces it", async () => {
    const result = await patch(existing({ trigger: "full" }), { trigger: { percent: 50 } });

    expect(result.changes).toEqual({ compaction: { from: { trigger: "full" }, to: { trigger: { percent: 50 } } } });
    announceSessionSettingsChange({ sessionKey: KEY, delta: result.changes!, initiatedBy: "agent" });
    expect(peekSystemEvents(KEY)).toEqual([
      "Compaction settings changed by the agent: trigger at 50%, summary default, idle default. They apply from the next run.",
    ]);
  });

  it("records nothing when the patch leaves the settings as they were", async () => {
    const result = await patch(existing({ trigger: { percent: 50 } }), { trigger: { percent: 50 } });

    expect(result.changes).toBeUndefined();
  });

  it("refuses a value out of range even when the protocol check was not run", async () => {
    const result = await applySessionsPatchToStore({
      cfg: {} as PlayerOneConfig,
      store: existing(),
      storeKey: KEY,
      patch: { key: KEY, compaction: { trigger: { percent: 0 } } },
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error.message).toContain("invalid compaction.trigger");
  });

  it.each([
    { name: "a trigger past 100%", compaction: { trigger: { percent: 101 } } },
    { name: "a summary of no tokens", compaction: { summary: { tokens: 0 } } },
    { name: "a summary over half the window", compaction: { summary: { percent: 51 } } },
    { name: "a field the shape does not have", compaction: { triggerTokens: 70_000 } },
    { name: "idle switched on by a string", compaction: { idle: { enabled: "on" } } },
  ])("is refused at the protocol for $name", ({ compaction }) => {
    expect(validateSessionsPatchParams({ key: KEY, compaction })).toBe(false);
  });

  it("is accepted at the protocol for each field, set and cleared", () => {
    expect(
      validateSessionsPatchParams({
        key: KEY,
        compaction: { trigger: "full", summary: { percent: 30 }, idle: { enabled: true, percent: null } },
      }),
    ).toBe(true);
    expect(validateSessionsPatchParams({ key: KEY, compaction: { trigger: null, summary: null, idle: null } })).toBe(
      true,
    );
    expect(validateSessionsPatchParams({ key: KEY, compaction: null })).toBe(true);
  });
});

describe("formatCompactionSettingsEvent", () => {
  it("names each field the session sets, and the default for the rest", () => {
    expect(formatCompactionSettingsEvent({ summary: { tokens: 20_000 }, idle: { enabled: true, percent: 30 } })).toBe(
      "Compaction settings changed: trigger default, summary 20,000 tokens, idle on at 30%. They apply from the next run.",
    );
    expect(formatCompactionSettingsEvent({ trigger: "full", summary: { percent: 10 } })).toBe(
      "Compaction settings changed: trigger when full, summary 10% of the window, idle default. They apply from the next run.",
    );
  });

  it("says when the session went back to the defaults", () => {
    expect(formatCompactionSettingsEvent(undefined)).toBe("Compaction settings reset to the defaults.");
  });
});
