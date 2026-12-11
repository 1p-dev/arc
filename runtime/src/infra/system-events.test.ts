import { beforeEach, describe, expect, it } from "vitest";
import { drainFormattedSystemEvents } from "../auto-reply/reply/session-system-events.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveMainSessionKey } from "../config/sessions.js";
import { isCronSystemEvent } from "./sentry-runner.js";
import {
  drainSystemEventEntries,
  drainSystemEvents,
  enqueueSystemEvent,
  hasSystemEvents,
  isSystemEventContextChanged,
  peekSystemEventEntries,
  peekSystemEvents,
  resetSystemEventsForTest,
  resolveSystemEventOriginClass,
} from "./system-events.js";

type SystemEventsModule = typeof import("./system-events.js");

const systemEventsModuleUrl = new URL("./system-events.ts", import.meta.url).href;

async function importSystemEventsModule(cacheBust: string): Promise<SystemEventsModule> {
  return (await import(`${systemEventsModuleUrl}?t=${cacheBust}`)) as SystemEventsModule;
}

const cfg = {} as unknown as PlayerOneConfig;
const mainKey = resolveMainSessionKey(cfg);

describe("system events (session routing)", () => {
  beforeEach(() => {
    resetSystemEventsForTest();
  });

  it("does not leak session-scoped events into main", async () => {
    enqueueSystemEvent("Discord reaction added: ✅", {
      sessionKey: "discord:group:123",
      contextKey: "discord:reaction:added:msg:user:✅",
    });

    expect(peekSystemEvents(mainKey)).toEqual([]);
    expect(peekSystemEvents("discord:group:123")).toEqual(["Discord reaction added: ✅"]);

    // Main session gets no events — undefined returned
    const main = await drainFormattedSystemEvents({
      cfg,
      sessionKey: mainKey,
      isMainSession: true,
      isNewSession: false,
    });
    expect(main).toBeUndefined();
    // Discord events untouched by main drain
    expect(peekSystemEvents("discord:group:123")).toEqual(["Discord reaction added: ✅"]);

    // Discord session gets its own events block
    const discord = await drainFormattedSystemEvents({
      cfg,
      sessionKey: "discord:group:123",
      isMainSession: false,
      isNewSession: false,
    });
    expect(discord).toMatch(/System:\s+\[[^\]]+\] Discord reaction added: ✅/);
    expect(peekSystemEvents("discord:group:123")).toEqual([]);
  });

  it("requires an explicit session key", () => {
    expect(() => enqueueSystemEvent("Node: Mac Studio", { sessionKey: " " })).toThrow("sessionKey");
  });

  it("returns false for consecutive duplicate events", () => {
    const first = enqueueSystemEvent("Node connected", { sessionKey: "agent:main:main" });
    const second = enqueueSystemEvent("Node connected", { sessionKey: "agent:main:main" });

    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it("does not deduplicate the same text across different authority or context", () => {
    const key = "agent:main:test-authority-dedup";
    expect(enqueueSystemEvent("Same text", { sessionKey: key, contextKey: "hook:1" })).toBe(true);
    expect(
      enqueueSystemEvent("Same text", {
        sessionKey: key,
        contextKey: "cron:1",
        runAuthority: "owner",
      }),
    ).toBe(true);

    const entries = peekSystemEventEntries(key);
    expect(entries).toEqual([
      expect.objectContaining({ contextKey: "hook:1" }),
      expect.objectContaining({ contextKey: "cron:1", runAuthority: "owner" }),
    ]);
    expect(entries[0]).not.toHaveProperty("runAuthority");
  });

  it("normalizes context keys when checking for context changes", () => {
    const key = "agent:main:test-context";
    expect(isSystemEventContextChanged(key, " build:123 ")).toBe(true);

    enqueueSystemEvent("Node connected", {
      sessionKey: key,
      contextKey: " BUILD:123 ",
    });

    expect(isSystemEventContextChanged(key, "build:123")).toBe(false);
    expect(isSystemEventContextChanged(key, "build:456")).toBe(true);
    expect(isSystemEventContextChanged(key)).toBe(true);
  });

  it("returns cloned event entries and resets duplicate suppression after drain", () => {
    const key = "agent:main:test-entry-clone";
    enqueueSystemEvent("Node connected", {
      sessionKey: key,
      contextKey: "build:123",
      runAuthority: "owner",
    });

    const peeked = peekSystemEventEntries(key);
    expect(hasSystemEvents(key)).toBe(true);
    expect(peeked).toHaveLength(1);
    expect(peeked[0].runAuthority).toBe("owner");
    peeked[0].text = "mutated";
    expect(peekSystemEvents(key)).toEqual(["Node connected"]);

    expect(drainSystemEventEntries(key)).toEqual([
      expect.objectContaining({
        text: "Node connected",
        runAuthority: "owner",
      }),
    ]);
    expect(hasSystemEvents(key)).toBe(false);

    expect(enqueueSystemEvent("Node connected", { sessionKey: key })).toBe(true);
  });

  it("formats and drains only events matching a delegated run authority", async () => {
    const key = "agent:main:test-authority-drain";
    enqueueSystemEvent("Ordinary hook event", { sessionKey: key, contextKey: "hook:1" });
    enqueueSystemEvent("Trusted cron event", {
      sessionKey: key,
      contextKey: "cron:1",
      runAuthority: "owner",
    });

    const ownerBlock = await drainFormattedSystemEvents({
      cfg,
      sessionKey: key,
      isMainSession: false,
      isNewSession: false,
      runAuthority: "owner",
    });
    expect(ownerBlock).toContain("Trusted cron event");
    expect(ownerBlock).not.toContain("Ordinary hook event");
    expect(peekSystemEvents(key)).toEqual(["Ordinary hook event"]);
    expect(drainSystemEvents(key)).toEqual(["Ordinary hook event"]);
  });

  it("keeps only the newest 20 queued events", () => {
    const key = "agent:main:test-max-events";
    for (let index = 1; index <= 22; index += 1) {
      enqueueSystemEvent(`event ${index}`, { sessionKey: key });
    }

    expect(peekSystemEvents(key)).toEqual(Array.from({ length: 20 }, (_, index) => `event ${index + 3}`));
  });

  it("shares queued events across duplicate module instances", async () => {
    const first = await importSystemEventsModule(`first-${Date.now()}`);
    const second = await importSystemEventsModule(`second-${Date.now()}`);
    const key = "agent:main:test-duplicate-module";

    first.resetSystemEventsForTest();
    second.enqueueSystemEvent("Node connected", { sessionKey: key, contextKey: "build:123" });

    expect(first.peekSystemEventEntries(key)).toEqual([
      expect.objectContaining({
        text: "Node connected",
        contextKey: "build:123",
      }),
    ]);
    expect(first.isSystemEventContextChanged(key, "build:123")).toBe(false);
    expect(first.drainSystemEvents(key)).toEqual(["Node connected"]);

    first.resetSystemEventsForTest();
  });

  it("filters sentry/noise lines, returning undefined", async () => {
    const key = "agent:main:test-sentry-filter";
    enqueueSystemEvent("Read HEARTBEAT.md before continuing", { sessionKey: key });
    enqueueSystemEvent("heartbeat poll: pending", { sessionKey: key });
    enqueueSystemEvent("reason periodic: 5m", { sessionKey: key });

    const result = await drainFormattedSystemEvents({
      cfg,
      sessionKey: key,
      isMainSession: false,
      isNewSession: false,
    });
    expect(result).toBeUndefined();
    expect(peekSystemEvents(key)).toEqual([]);
  });

  it("prefixes every line of a multi-line event", async () => {
    const key = "agent:main:test-multiline";
    enqueueSystemEvent("Post-compaction context:\nline one\nline two", { sessionKey: key });

    const result = await drainFormattedSystemEvents({
      cfg,
      sessionKey: key,
      isMainSession: false,
      isNewSession: false,
    });
    expect(result).toBeDefined();
    const lines = result!.split("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/^System:/);
    }
  });

  it("scrubs node last-input suffix", async () => {
    const key = "agent:main:test-node-scrub";
    enqueueSystemEvent("Node: Mac Studio · last input /tmp/secret.txt", { sessionKey: key });

    const result = await drainFormattedSystemEvents({
      cfg,
      sessionKey: key,
      isMainSession: false,
      isNewSession: false,
    });
    expect(result).toContain("Node: Mac Studio");
    expect(result).not.toContain("last input");
  });

  it("caps outside and inside queues independently so 25 outside wakes evict no operator event", () => {
    const key = "agent:main:test-per-class-cap";
    expect(resolveSystemEventOriginClass(undefined)).toBe("inside");
    expect(resolveSystemEventOriginClass("operator")).toBe("inside");
    expect(resolveSystemEventOriginClass("api")).toBe("outside");
    expect(resolveSystemEventOriginClass("hook")).toBe("outside");

    enqueueSystemEvent("Operator note 1", { sessionKey: key });
    enqueueSystemEvent("Operator note 2", { sessionKey: key, origin: "operator" });
    for (let i = 1; i <= 25; i += 1) {
      enqueueSystemEvent(`Software wake ${i}`, { sessionKey: key, origin: "api" });
    }

    const inside = peekSystemEventEntries(key, { originClass: "inside" });
    const outside = peekSystemEventEntries(key, { originClass: "outside" });
    expect(inside.map((event) => event.text)).toEqual(["Operator note 1", "Operator note 2"]);
    expect(outside).toHaveLength(20);
    expect(outside[0]?.text).toBe("Software wake 6");
    expect(outside.at(-1)?.text).toBe("Software wake 25");
  });

  it("includes origin class in consecutive duplicate suppression and context-change checks", () => {
    const key = "agent:main:test-class-dedupe";
    expect(enqueueSystemEvent("Same text", { sessionKey: key, contextKey: "ctx:1" })).toBe(true);
    expect(enqueueSystemEvent("Same text", { sessionKey: key, contextKey: "ctx:1", origin: "api" })).toBe(true);
    // Consecutive duplicate inside the same class is still skipped.
    expect(enqueueSystemEvent("Same text", { sessionKey: key, contextKey: "ctx:1", origin: "hook" })).toBe(false);
    // Outside event with a different contextKey does not disturb inside context-change tracking.
    expect(enqueueSystemEvent("Webhook ping", { sessionKey: key, contextKey: "hook:9", origin: "hook" })).toBe(true);
    expect(isSystemEventContextChanged(key, "ctx:1")).toBe(false);
    expect(isSystemEventContextChanged(key, "hook:9", { originClass: "outside" })).toBe(false);
  });

  it("supports allowDuplicate and explicit ts when moving events without dropping consecutive matches", () => {
    const key = "agent:main:test-allow-duplicate";
    const firstTs = 1_700_000_001_000;
    const secondTs = 1_700_000_002_000;

    expect(
      enqueueSystemEvent("Repeated alert", {
        sessionKey: key,
        contextKey: "hook:dup",
        origin: "hook",
        ts: firstTs,
      }),
    ).toBe(true);
    // Default behavior still skips consecutive duplicates within the same class/context/authority.
    expect(
      enqueueSystemEvent("Repeated alert", {
        sessionKey: key,
        contextKey: "hook:dup",
        origin: "hook",
      }),
    ).toBe(false);
    // allowDuplicate bypasses consecutive-duplicate suppression and preserves the supplied timestamp.
    expect(
      enqueueSystemEvent("Repeated alert", {
        sessionKey: key,
        contextKey: "hook:dup",
        origin: "hook",
        allowDuplicate: true,
        ts: secondTs,
      }),
    ).toBe(true);

    const entries = peekSystemEventEntries(key, { originClass: "outside" });
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => ({ text: entry.text, ts: entry.ts, origin: entry.origin }))).toEqual([
      { text: "Repeated alert", ts: firstTs, origin: "hook" },
      { text: "Repeated alert", ts: secondTs, origin: "hook" },
    ]);
  });

  it("drains inside and outside events separately without mixing classes", async () => {
    const key = "agent:main:test-class-drain";
    enqueueSystemEvent("Operator exec done", { sessionKey: key, origin: "operator" });
    enqueueSystemEvent("Software wake payload", { sessionKey: key, origin: "api" });
    enqueueSystemEvent("Webhook alert", { sessionKey: key, origin: "hook" });

    expect(hasSystemEvents(key, { originClass: "inside" })).toBe(true);
    expect(hasSystemEvents(key, { originClass: "outside" })).toBe(true);

    const insideBlock = await drainFormattedSystemEvents({
      cfg,
      sessionKey: key,
      isMainSession: true,
      isNewSession: false,
      originClass: "inside",
    });
    expect(insideBlock).toContain("System: ");
    expect(insideBlock).toContain("Operator exec done");
    expect(insideBlock).not.toContain("Software wake payload");
    expect(insideBlock).not.toContain("Webhook alert");
    expect(hasSystemEvents(key, { originClass: "inside" })).toBe(false);
    expect(hasSystemEvents(key, { originClass: "outside" })).toBe(true);

    const outsideBlock = await drainFormattedSystemEvents({
      cfg,
      sessionKey: key,
      isMainSession: true,
      isNewSession: false,
      originClass: "outside",
    });
    expect(outsideBlock).toBeDefined();
    for (const line of outsideBlock!.split("\n")) {
      expect(line.startsWith("System (untrusted): ")).toBe(true);
    }
    expect(outsideBlock).toContain("Software wake payload");
    expect(outsideBlock).toContain("Webhook alert");
    expect(hasSystemEvents(key)).toBe(false);
  });
});

describe("isCronSystemEvent", () => {
  it("returns false for empty entries", () => {
    expect(isCronSystemEvent("")).toBe(false);
    expect(isCronSystemEvent("   ")).toBe(false);
  });

  it("returns false for sentry ack markers", () => {
    expect(isCronSystemEvent("HEARTBEAT_OK")).toBe(false);
    expect(isCronSystemEvent("HEARTBEAT_OK 🦞")).toBe(false);
    expect(isCronSystemEvent("heartbeat_ok")).toBe(false);
    expect(isCronSystemEvent("HEARTBEAT_OK:")).toBe(false);
    expect(isCronSystemEvent("HEARTBEAT_OK, continue")).toBe(false);
  });

  it("returns false for sentry poll and wake noise", () => {
    expect(isCronSystemEvent("heartbeat poll: pending")).toBe(false);
    expect(isCronSystemEvent("heartbeat wake complete")).toBe(false);
  });

  it("returns false for exec completion events", () => {
    expect(isCronSystemEvent("Exec finished (gateway id=abc, code 0)")).toBe(false);
  });

  it("returns true for real cron reminder content", () => {
    expect(isCronSystemEvent("Reminder: Check Base Scout results")).toBe(true);
    expect(isCronSystemEvent("Send weekly status update to the team")).toBe(true);
  });
});
