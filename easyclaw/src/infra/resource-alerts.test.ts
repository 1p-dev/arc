import { describe, expect, it } from "vitest";
import {
  DEFAULT_ALERT_COOLDOWN_MS,
  EPISODE_RESET_MS,
  HIGH_PERSIST_MS,
  ResourceAlertTracker,
} from "./resource-alerts.js";

const MIN = 60_000;

describe("ResourceAlertTracker", () => {
  it("stays silent while ok", () => {
    const t = new ResourceAlertTracker();
    expect(t.update("ok", 0)).toEqual([]);
    expect(t.update("ok", 10_000)).toEqual([]);
  });

  it("fires one notify per level as pressure climbs", () => {
    const t = new ResourceAlertTracker();
    const a1 = t.update("elevated", 0);
    expect(a1).toHaveLength(1);
    expect(a1[0]).toMatchObject({ kind: "notify", level: "elevated", tier: "fyi" });
    // Same level again: silent.
    expect(t.update("elevated", 10_000)).toEqual([]);
    const a2 = t.update("high", 20_000);
    expect(a2).toHaveLength(1);
    expect(a2[0]).toMatchObject({ kind: "notify", level: "high", tier: "normal" });
    // The open-chat delivery carries its own critical notification, so the
    // generic critical notify from the same tick is suppressed.
    const a3 = t.update("critical", 30_000);
    expect(a3).toHaveLength(1);
    expect(a3[0]).toMatchObject({ kind: "open-chat", level: "critical" });
  });

  it("a straight jump to critical fires open-chat only", () => {
    const t = new ResourceAlertTracker();
    const actions = t.update("critical", 0);
    expect(actions.map((a) => a.kind)).toEqual(["open-chat"]);
    expect(actions[0].level).toBe("critical");
    // Decaying back down through high/elevated stays silent (covered).
    expect(t.update("high", 10_000)).toEqual([]);
    expect(t.update("elevated", 20_000)).toEqual([]);
  });

  it("open-chat fires when high persists past the threshold", () => {
    const t = new ResourceAlertTracker();
    t.update("high", 0);
    expect(t.update("high", HIGH_PERSIST_MS - 1000)).toEqual([]);
    const actions = t.update("high", HIGH_PERSIST_MS);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "open-chat", level: "high", persistedHigh: true });
    // Open-chat not again in the same episode; the later critical entry still
    // notifies (nothing suppresses it -- no open-chat fired in that tick).
    expect(t.update("critical", HIGH_PERSIST_MS + 10_000).map((a) => a.kind)).toEqual(["notify"]);
  });

  it("keeps the critical notify when open-chat is cooldown-suppressed", () => {
    const t = new ResourceAlertTracker();
    // Episode 1: open-chat via persisted high (critical notify never fires).
    t.update("high", 0);
    t.update("high", HIGH_PERSIST_MS);
    // Episode ends.
    t.update("ok", HIGH_PERSIST_MS + MIN);
    t.update("ok", HIGH_PERSIST_MS + MIN + EPISODE_RESET_MS);
    // Episode 2 goes straight to critical while open-chat is still cooling
    // down: the notify must survive as the only critical signal.
    const actions = t.update("critical", HIGH_PERSIST_MS + 2 * MIN + EPISODE_RESET_MS);
    expect(actions.map((a) => a.kind)).toEqual(["notify"]);
    expect(actions[0].level).toBe("critical");
  });

  it("high persistence resets when pressure drops below high", () => {
    const t = new ResourceAlertTracker();
    t.update("high", 0);
    t.update("elevated", 2 * MIN); // drops below high
    t.update("high", 3 * MIN); // returns
    // Persistence clock restarted at 3min; nothing at 3min + persist - 1s from the first stint.
    expect(t.update("high", 3 * MIN + HIGH_PERSIST_MS - 1000)).toEqual([]);
    expect(t.update("high", 3 * MIN + HIGH_PERSIST_MS)).toHaveLength(1);
  });

  it("a brief ok dip does not reset the episode", () => {
    const t = new ResourceAlertTracker();
    t.update("elevated", 0);
    t.update("ok", MIN);
    t.update("ok", 2 * MIN); // ok for < EPISODE_RESET_MS
    expect(t.update("elevated", 3 * MIN)).toEqual([]); // same episode: silent
  });

  it("a sustained ok period ends the episode and re-arms alerts", () => {
    const t = new ResourceAlertTracker({ cooldownMs: 0 });
    t.update("elevated", 0);
    t.update("ok", MIN);
    t.update("ok", MIN + EPISODE_RESET_MS); // episode ends
    const actions = t.update("elevated", MIN + EPISODE_RESET_MS + 1000);
    expect(actions).toHaveLength(1);
    expect(actions[0].episodeId).toBe(2);
  });

  it("cross-episode cooldown suppresses a quick repeat", () => {
    const t = new ResourceAlertTracker(); // default 30 min cooldown
    t.update("elevated", 0);
    t.update("ok", MIN);
    t.update("ok", MIN + EPISODE_RESET_MS);
    // New episode 12 minutes after the first notify: still within cooldown.
    expect(t.update("elevated", 12 * MIN)).toEqual([]);
    // Well past the cooldown: fires again.
    t.update("ok", 13 * MIN);
    t.update("ok", 13 * MIN + EPISODE_RESET_MS);
    expect(t.update("elevated", DEFAULT_ALERT_COOLDOWN_MS + 14 * MIN)).toHaveLength(1);
  });

  it("covered levels do not inherit a cooldown they never delivered", () => {
    const t = new ResourceAlertTracker();
    t.update("critical", 0); // covers elevated/high without delivering them
    t.update("ok", MIN);
    t.update("ok", MIN + EPISODE_RESET_MS); // episode over
    // New episode at elevated well within 30 min of the critical alert:
    // elevated itself never fired, so it is allowed now.
    const actions = t.update("elevated", 12 * MIN);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "notify", level: "elevated" });
  });
});
