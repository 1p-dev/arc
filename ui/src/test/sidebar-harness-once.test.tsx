/** @vitest-environment jsdom */

/**
 * A harness chat is listed once, under the chat that started it, with its
 * harness named (operator, roll 41, 2026-11-13: "each harness chat shows twice,
 * flat with its badge and nested under its starter without one").
 *
 * A persistent harness chat is a chat of its own, so the list holds it; it is
 * also a helper of its starter, whose open team draws it as a row. The flat row
 * goes while a team draws the nested one, and the nested row carries the badge.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nestedHarnessKeys, withoutNestedHarnessRows } from "@/components/sidebar/recent-chats/nested-harness";
import { SidebarTeamRows } from "@/components/sidebar/recent-chats/SidebarTeamRows";
import type { SessionTeam, SessionTeamRow } from "@/hooks/useSessionTeam";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

beforeEach(() => installRowStubs());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LEAD_KEY = "agent:main:aa:lead";
const CLAUDE_KEY = "agent:claude:acp:11111111-1111-4111-8111-111111111111";
const CODEX_KEY = "agent:codex:acp:22222222-2222-4222-8222-222222222222";
const HELPER_KEY = "agent:main:subagent:a2a-1";

function member(over: Partial<SessionTeamRow> & { key: string }): SessionTeamRow {
  return {
    agentId: over.key.split(":")[1] ?? "main",
    depth: 1,
    childKeys: [],
    role: "child",
    rootKey: LEAD_KEY,
    parentKey: LEAD_KEY,
    lastActiveAt: "2026-11-13T09:00:00.000Z",
    messageCount: 4,
    ...over,
  };
}

const LEAD = member({ key: LEAD_KEY, displayName: "Lead chat", depth: 0, role: "root", parentKey: undefined });
const acp = (agent: string) => ({ agent, mode: "persistent", state: "idle" }) as const;
const CLAUDE = member({ key: CLAUDE_KEY, displayName: "Fix the build", acp: acp("claude") });
const CODEX = member({ key: CODEX_KEY, displayName: "Port the parser", acp: acp("codex") });
const HELPER = member({ key: HELPER_KEY, displayName: "Research" });

function team(active: SessionTeamRow[], moreCount = 0): SessionTeam {
  return {
    rootKey: LEAD_KEY,
    depthMax: 1,
    leads: [],
    current: LEAD,
    helpers: { active, moreCount },
    totalHelpers: active.length + moreCount,
  };
}

const FLAT = [
  chatSession(LEAD_KEY, "Lead chat"),
  chatSession(CLAUDE_KEY, "Fix the build", { harness: "claude" }),
  chatSession(CODEX_KEY, "Port the parser", { harness: "codex" }),
  chatSession("agent:main:aa:other", "Other chat"),
];

describe("which flat rows a team's nested rows replace", () => {
  it("names the harness chats the team draws, in lower case", () => {
    expect(nestedHarnessKeys([team([CLAUDE, HELPER, CODEX])])).toEqual(new Set([CLAUDE_KEY, CODEX_KEY]));
  });

  it("reads every team on screen: the open chat's, its root's and its lead's", () => {
    expect(nestedHarnessKeys([null, team([CLAUDE]), undefined, team([CODEX])])).toEqual(
      new Set([CLAUDE_KEY, CODEX_KEY]),
    );
  });

  it("drops only those flat rows, and leaves every other row where it is", () => {
    const kept = withoutNestedHarnessRows(FLAT, nestedHarnessKeys([team([CLAUDE])]));
    expect(kept.map((row) => row.key)).toEqual([LEAD_KEY, CODEX_KEY, "agent:main:aa:other"]);
  });

  it("matches a key whatever its case", () => {
    const kept = withoutNestedHarnessRows([chatSession(CLAUDE_KEY.toUpperCase(), "Fix the build")], new Set([CLAUDE_KEY]));
    expect(kept).toEqual([]);
  });

  it("keeps a harness chat no team draws: its flat row is the only place it is", () => {
    // Nothing open, or a harness chat the team folds into "More helpers".
    expect(withoutNestedHarnessRows(FLAT, nestedHarnessKeys([]))).toBe(FLAT);
    expect(withoutNestedHarnessRows(FLAT, nestedHarnessKeys([team([HELPER], 1)])).map((row) => row.key)).toContain(CLAUDE_KEY);
  });

  it("never drops a helper that is not a harness chat", () => {
    expect(nestedHarnessKeys([team([HELPER])]).size).toBe(0);
  });
});

describe("the list and the open lead's team together", () => {
  function renderBoth(rows: typeof FLAT, openTeam: SessionTeam) {
    const flat = withoutNestedHarnessRows(rows, nestedHarnessKeys([openTeam]));
    render(
      <MemoryRouter>
        <ChatRowsHarness rows={flat} activeKey={LEAD_KEY} />
        <SidebarTeamRows team={openTeam} onOpen={vi.fn()} />
      </MemoryRouter>,
    );
  }

  it("draws each harness chat once, nested under its starter, with its badge", () => {
    renderBoth(FLAT, team([CLAUDE, CODEX, HELPER]));

    expect(screen.getAllByText("Fix the build")).toHaveLength(1);
    expect(screen.getAllByText("Port the parser")).toHaveLength(1);
    const claudeRow = screen.getByText("Fix the build").closest("[data-testid='team-row-helper']") as HTMLElement;
    expect(claudeRow.querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Claude Code");
    const codexRow = screen.getByText("Port the parser").closest("[data-testid='team-row-helper']") as HTMLElement;
    expect(codexRow.querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Codex");
  });

  it("gives a nested helper that is not a harness chat no badge", () => {
    renderBoth(FLAT, team([CLAUDE, HELPER]));

    const helperRow = screen.getByText("Research").closest("[data-testid='team-row-helper']") as HTMLElement;
    expect(helperRow.querySelector("[data-sidebar-chat-harness]")).toBeNull();
  });

  it("keeps the badged flat row for a harness chat whose starter is not open", () => {
    renderBoth(FLAT, team([HELPER]));

    expect(screen.getAllByText("Fix the build")).toHaveLength(1);
    expect(screen.getByTitle("Fix the build").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Claude Code");
  });
});
