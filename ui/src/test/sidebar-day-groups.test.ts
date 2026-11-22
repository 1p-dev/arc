import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { latestNestedActivity } from "@/components/sidebar/recent-chats/nested-harness";
import { groupByDay } from "@/components/sidebar/recent-chats/session-rows";
import type { TaggedSessionRow } from "@/monitors/hooks";

/**
 * Every day a chat was active keeps its heading in the sidebar (#161). A harness chat the open team draws under its
 * starter is not in the flat list, and the starter's own row (or a stand-in for it) is drawn at the top of the first
 * group whatever its day, so on a harness chat's page a day's heading could vanish and two days merge. The row a
 * nested chat hangs under groups by the nested chat's activity too, and a stand-in joins its own day's group.
 */

const NOW = new Date(2026, 10, 22, 10, 0, 0).getTime();
const at = (daysAgo: number, hour: number) => new Date(2026, 10, 22 - daysAgo, hour, 0, 0).getTime();

function row(key: string, updatedAt: number | null): TaggedSessionRow {
  return { key, kind: "direct", updatedAt, isPinned: false, unread: false, unreadAgentCount: 0, pinLabel: null } as TaggedSessionRow;
}

const labels = (groups: ReturnType<typeof groupByDay>) => groups.map((group) => group.label);
const keys = (groups: ReturnType<typeof groupByDay>) => groups.map((group) => group.sessions.map((session) => session.key));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("the day groups without a nested chat or a stand-in", () => {
  it("group consecutive rows by day, newest first, and keep a row with no time under Older", () => {
    const groups = groupByDay([row("a", at(0, 9)), row("b", at(0, 8)), row("c", at(1, 9)), row("d", null)]);

    expect(labels(groups)).toEqual(["Today", "Yesterday", "Older"]);
    expect(keys(groups)).toEqual([["a", "b"], ["c"], ["d"]]);
    expect(groups.every((group) => group.standIn === undefined)).toBe(true);
  });

  it("leave the rows they were given as they were", () => {
    const given = [row("a", at(0, 9)), row("c", at(1, 9))];
    const copy = [...given];

    groupByDay(given, { activity: new Map([["c", at(0, 11)]]) });

    expect(given).toEqual(copy);
  });
});

describe("the open chat is a harness chat nested under its starter", () => {
  it("keeps the Today heading when the only chat from today is nested, and the starter is the stand-in", () => {
    // Codex's page: the Codex chat from today hangs under main's chat (a stand-in, last active yesterday); the Codex
    // list holds only an older chat from yesterday.
    const standIn = row("agent:main:aa:lead", at(1, 9));

    const groups = groupByDay([row("agent:codex:acp:old", at(1, 14))], {
      activity: new Map([["agent:main:aa:lead", at(0, 2)]]),
      standIn,
    });

    expect(labels(groups)).toEqual(["Today", "Yesterday"]);
    expect(groups.map((group) => group.standIn === true)).toEqual([true, false]);
    expect(keys(groups)).toEqual([[], ["agent:codex:acp:old"]]);
  });

  it("keeps the Yesterday heading when the stand-in is from today and the nested chat is from yesterday", () => {
    // Claude Code's page, mirrored: the stand-in is from today and the chat nested under it is from yesterday, so
    // the days of the chats in the list below it still have their own headings.
    const standIn = row("agent:main:aa:lead", at(0, 9));

    const groups = groupByDay([row("a", at(1, 15)), row("b", at(2, 15))], {
      activity: new Map([["agent:main:aa:lead", at(1, 20)]]),
      standIn,
    });

    expect(labels(groups)).toEqual(["Today", "Yesterday", "Fri, Nov 20"]);
    expect(groups[0]?.standIn).toBe(true);
    expect(keys(groups)).toEqual([[], ["a"], ["b"]]);
  });

  it("puts a stand-in in the group of its own day, never the first group whatever its day", () => {
    const groups = groupByDay([row("a", at(0, 9)), row("b", at(2, 9))], { standIn: row("lead", at(2, 20)) });

    expect(labels(groups)).toEqual(["Today", "Fri, Nov 20"]);
    expect(groups.map((group) => group.standIn === true)).toEqual([false, true]);
  });

  it("makes the stand-in's day a group of its own, in its place by date, when the list has none from that day", () => {
    const groups = groupByDay([row("a", at(0, 9)), row("b", at(3, 9))], { standIn: row("lead", at(1, 9)) });

    expect(labels(groups)).toEqual(["Today", "Yesterday", "Thu, Nov 19"]);
    expect(groups.map((group) => group.standIn === true)).toEqual([false, true, false]);
  });

  it("draws nothing extra when the list is empty: the stand-in stays under Recent, where the list draws it", () => {
    expect(groupByDay([], { standIn: row("lead", at(0, 9)) })).toEqual([]);
  });

  it("moves the starter's own listed row up to the day of its newest nested chat", () => {
    // main's chat is listed, last active yesterday; the Claude chat nested under it was active today.
    const groups = groupByDay([row("other", at(0, 9)), row("main", at(1, 9)), row("old", at(2, 9))], {
      activity: new Map([["main", at(0, 11)]]),
    });

    expect(labels(groups)).toEqual(["Today", "Fri, Nov 20"]);
    expect(keys(groups)).toEqual([["main", "other"], ["old"]]);
  });

  it("leaves a starter whose nested chats are older than itself where it is", () => {
    const groups = groupByDay([row("main", at(0, 9)), row("old", at(2, 9))], { activity: new Map([["main", at(1, 9)]]) });

    expect(keys(groups)).toEqual([["main"], ["old"]]);
  });

  it("matches the starter's key whatever its case", () => {
    const groups = groupByDay([row("A:Main", at(1, 9)), row("b", at(0, 9))], { activity: new Map([["a:main", at(0, 11)]]) });

    expect(keys(groups)).toEqual([["A:Main", "b"]]);
  });
});

describe("the newest activity among the chats drawn nested", () => {
  const rows = [
    { key: "agent:codex:acp:1", updatedAt: at(0, 2) },
    { key: "agent:claude:acp:2", updatedAt: at(1, 5) },
    { key: "agent:main:aa:other", updatedAt: at(0, 9) },
  ];

  it("is the latest of the nested ones only, whatever the case of their keys", () => {
    expect(latestNestedActivity(rows, new Set(["agent:codex:acp:1", "agent:claude:acp:2"]))).toBe(at(0, 2));
    expect(latestNestedActivity([{ key: "AGENT:CODEX:ACP:1", updatedAt: at(0, 2) }], new Set(["agent:codex:acp:1"]))).toBe(at(0, 2));
  });

  it("is null when no row is nested, or the nested ones carry no time", () => {
    expect(latestNestedActivity(rows, new Set())).toBeNull();
    expect(latestNestedActivity([{ key: "agent:codex:acp:1", updatedAt: null }], new Set(["agent:codex:acp:1"]))).toBeNull();
  });
});
