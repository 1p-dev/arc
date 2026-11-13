/** @vitest-environment jsdom */

// Compaction › History (private-repo/1p/plans/session-compaction-strategies/sections/08-the-session-modal.md;
// Frank, 2026-11-13: "compaction -> settings and history"): the chat's finished compactions, read from the same
// report list the chat's own compaction result reads, on a page of their own, which owns the list's data. "Compact
// now" has its own test file (chat-settings-compact-now.test.tsx).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "agent:main:thread-1";

const fake = vi.hoisted(() => ({
  gateway: { status: "connected", request: vi.fn() },
  handler: null as null | ((event: { type: string; entityId: string }) => void),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => fake.gateway }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: { type: string; entityId: string }) => void) => {
    fake.handler = handler;
  },
}));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:thread-1" }),
}));

import { CompactionEpisodeCard } from "@/components/chat/CompactionEpisodeCard";
import CompactionHistoryPage from "@/components/chat-settings/compaction/CompactionHistoryPage";
import CompactionSettingsPage from "@/components/chat-settings/compaction/CompactionSettingsPage";

// What `sessions.compaction.get` answers, for the test that renders the Settings page.
const SETTINGS_ANSWER = {
  ok: true,
  key: "agent:main:thread-1",
  applies: true,
  defaults: { trigger: { percent: 95 }, summary: { tokens: 10_000 }, idle: { enabled: true, percent: 60 } },
  effective: { trigger: { percent: 95 }, summary: { tokens: 10_000 }, idle: { enabled: true, percent: 60 } },
  idle: { applies: true, cacheLifetime: 3_600_000, minimumCacheLifetimeMs: 1_800_000 },
};

type Report = Record<string, unknown>;

function report(n: number, over: Report = {}): Report {
  return {
    sessionKey: KEY,
    operationId: `op-${n}`,
    compactionEntryId: `entry-${n}`,
    coveredRange: { firstTurnNo: n * 10 - 9, lastTurnNo: n * 10, fromTs: null, toTs: null },
    report: `## Summary ${n}\n\nWhat happened in block ${n}.`,
    createdAt: `2026-11-${String(n).padStart(2, "0")}T10:00:00.000Z`,
    ...over,
  };
}

let reports: Report[];
let calls: string[];

beforeEach(() => {
  // The list gives the newest first.
  reports = [report(3), report(2), report(1)];
  calls = [];
  fake.handler = null;
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string) => {
    calls.push(method);
    if (method === "chat.reports.list") return { ok: true, payload: { sessionKey: KEY, reports, eventuallyConsistent: true } };
    if (method === "sessions.compaction.get") return { ok: true, payload: SETTINGS_ANSWER };
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function renderSection(readOnly = false) {
  const view = render(<CompactionHistoryPage sessionKey={KEY} readOnly={readOnly} />);
  await screen.findByRole("heading", { name: /Past compactions/ });
  return view;
}

const rowsShown = () => Array.from(document.querySelectorAll<HTMLElement>("[data-past-compaction]"));
/** The count beside the list's heading. */
const countShown = () => document.querySelector("[data-past-compactions-count]")?.textContent;

describe("the compaction pages", () => {
  it("puts the settings on Settings and the past compactions with Compact now on History, each reading only its own data", async () => {
    render(<CompactionSettingsPage sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByRole("heading", { name: "When to compact" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Compact at this percentage" })).toBeEnabled();
    expect(screen.queryByRole("heading", { name: /Past compactions/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Compact now/ })).not.toBeInTheDocument();
    expect(calls).toContain("sessions.compaction.get");
    expect(calls).not.toContain("chat.reports.list");
    cleanup();
    calls = [];

    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByRole("heading", { name: /Past compactions/ })).toBeInTheDocument();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "When to compact" })).not.toBeInTheDocument();
    expect(fake.gateway.request).toHaveBeenCalledWith("chat.reports.list", { sessionKey: KEY });
    expect(calls).not.toContain("sessions.compaction.get");
    // Compact now stands over the list, as the page's action.
    const compact = screen.getByRole("button", { name: "Compact now" });
    const list = screen.getByRole("heading", { name: /Past compactions/ });
    expect(compact.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("gives a read-only chat both pages to read, with no Compact now", async () => {
    render(<CompactionSettingsPage sessionKey={KEY} readOnly />);
    expect(await screen.findByRole("heading", { name: "When to compact" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Compact at this percentage" })).toBeDisabled();
    cleanup();

    render(<CompactionHistoryPage sessionKey={KEY} readOnly />);
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.queryByRole("button", { name: /Compact now/ })).not.toBeInTheDocument();
  });
});

describe("the list of past compactions", () => {
  it("lists each finished compaction, newest first, with when it was made and the turns it covers", async () => {
    await renderSection();

    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(rowsShown().map((row) => row.dataset.pastCompaction)).toEqual(["op-3", "op-2", "op-1"]);
    expect(countShown()).toBe("3");
    const newest = rowsShown()[0];
    expect(newest).toHaveTextContent("Turns 21–30");
    expect(newest).toHaveTextContent(/Nov/);
    expect(fake.gateway.request).toHaveBeenCalledWith("chat.reports.list", { sessionKey: KEY });
  });

  it("keeps the order the list gives, which is the runtime's newest first, and shows a row whose time is no use without one", async () => {
    reports = [report(2), report(3, { createdAt: "not a time" }), report(1, { createdAt: undefined })];
    await renderSection();

    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(rowsShown().map((row) => row.dataset.pastCompaction)).toEqual(["op-2", "op-3", "op-1"]);
    expect(rowsShown()[1]).toHaveTextContent("Turns 21–30");
    expect(rowsShown()[2]).toHaveTextContent("Turns 1–10");
  });

  it("opens a row to the summary and the range it covers, as the chat's own result does", async () => {
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));

    const row = rowsShown()[0];
    const toggle = within(row).getByRole("button");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveAttribute("aria-controls");
    expect(await within(row).findByRole("heading", { name: "Summary 3" })).toBeInTheDocument();
    expect(within(row).getByText("What happened in block 3.")).toBeInTheDocument();
    expect(within(row).getByRole("heading", { name: "Compaction history" })).toBeInTheDocument();
    // Nothing is made up for a compaction whose list row carries no sizes.
    expect(within(row).queryByText("Compaction result")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(within(row).queryByText("What happened in block 3.")).not.toBeInTheDocument();
  });

  it("shows what started a compaction and what it freed when the list carries them, and the same figures the chat's result shows", async () => {
    const sizes = { sourcePrefixTokens: 394_423, replacementTokens: 6_573, savingsTokens: 387_850 };
    reports = [report(2, { startedBy: "idle", sizes }), report(1)];
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(2));

    const [withFacts, without] = rowsShown();
    // What started it under the row's first line, and what it freed at the row's right, where every row's figures line up.
    expect(withFacts.querySelector("[data-past-compaction-starter]")).toHaveTextContent("Made while the chat was idle");
    expect(withFacts.querySelector("[data-past-compaction-sizes]")).toHaveTextContent("~394,423 → ~6,573 tokens");
    expect(without).not.toHaveTextContent("tokens");
    expect(without.querySelector("[data-past-compaction-sizes]")).toBeNull();
    fireEvent.click(within(withFacts).getByRole("button"));
    const result = await within(withFacts).findByText("Compaction result");
    const listFigures = result.closest("section")?.textContent;
    expect(listFigures).toContain("~394,423 → ~6,573 tokens");
    expect(listFigures).toContain("~387,850 tokens");

    // The chat's own pill for the same compaction opens the same figures and the same summary.
    cleanup();
    render(
      <CompactionEpisodeCard
        episode={{
          id: "entry-2",
          operationId: "op-2",
          state: "completed",
          phase: "completed",
          requestSource: "user",
          compactionEntryId: "entry-2",
          completion: { operationId: "op-2", reduction: sizes, reportStatus: "persisted", reportIndexed: true },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Context compacted/ }));
    const chatResult = await screen.findByText("Compaction result");
    for (const figure of ["~394,423 → ~6,573 tokens", "~387,850 tokens"]) {
      expect(chatResult.closest("section")?.textContent).toContain(figure);
    }
    expect(await screen.findByRole("heading", { name: "Summary 2" })).toBeInTheDocument();
    expect(screen.getByText("What happened in block 2.")).toBeInTheDocument();
  });

  it.each([
    ["operator", "You asked for it"],
    ["agent", "The agent asked for it"],
    ["trigger", "The conversation passed its compaction point"],
    ["idle", "Made while the chat was idle"],
    ["overflow", "A request did not fit"],
  ])("says a compaction started by %s in words", async (startedBy, text) => {
    reports = [report(1, { startedBy })];
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(1));
    expect(rowsShown()[0]).toHaveTextContent(text);
  });

  it("says an older compaction that recorded who asked and not what started it by who asked", async () => {
    reports = [
      report(4, { requestSource: "auto" }),
      report(3, { requestSource: "user" }),
      report(2, { requestSource: "agent" }),
      // What started it wins over who asked.
      report(1, { startedBy: "trigger", requestSource: "auto" }),
    ];
    await renderSection();

    await waitFor(() => expect(rowsShown()).toHaveLength(4));
    const [auto, user, agent, trigger] = rowsShown();
    expect(auto).toHaveTextContent("Made automatically");
    expect(user).toHaveTextContent("You asked for it");
    expect(agent).toHaveTextContent("The agent asked for it");
    expect(trigger).toHaveTextContent("The conversation passed its compaction point");
    expect(trigger).not.toHaveTextContent("Made automatically");
  });

  it("says nothing of what started a compaction that has no status entries", async () => {
    reports = [report(1)];
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(1));
    expect(rowsShown()[0]).not.toHaveTextContent(/asked|automatically|idle|did not fit|compaction point/);
  });

  it("lists only finished compactions: a row the list does not hold whole is dropped", async () => {
    reports = [report(3), { operationId: "op-x", compactionEntryId: "entry-x" }, report(2, { report: undefined }), report(1)];
    await renderSection();

    await waitFor(() => expect(rowsShown()).toHaveLength(2));
    expect(rowsShown().map((row) => row.dataset.pastCompaction)).toEqual(["op-3", "op-1"]);
  });

  it("shows ten and the rest on request", async () => {
    reports = Array.from({ length: 14 }, (_, index) => report(14 - index));
    await renderSection();

    await waitFor(() => expect(rowsShown()).toHaveLength(10));
    expect(rowsShown()[0].dataset.pastCompaction).toBe("op-14");
    fireEvent.click(screen.getByRole("button", { name: "Show all 14" }));
    expect(rowsShown()).toHaveLength(14);
    expect(screen.queryByRole("button", { name: /Show all/ })).not.toBeInTheDocument();
  });

  it("says there are none yet", async () => {
    reports = [];
    await renderSection();
    expect(await screen.findByText(/No compactions yet\./)).toBeInTheDocument();
    expect(countShown()).toBe("0");
  });

  it("says it could not load them, and tries again on request", async () => {
    fake.gateway.request.mockImplementation(async (method: string) => {
      calls.push(method);
      if (method === "sessions.compaction.get") return { ok: true, payload: SETTINGS_ANSWER };
      return method === "chat.reports.list" ? { ok: false, error: { code: "x", message: "no" } } : { ok: true, payload: {} };
    });
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The past compactions could not be loaded");
    fake.gateway.request.mockImplementation(async (method: string) => ({
      ok: true,
      payload: method === "chat.reports.list" ? { reports } : method === "sessions.compaction.get" ? SETTINGS_ANSWER : {},
    }));
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says it is loading while the list is on its way, once it is 300 ms late and not before", async () => {
    fake.gateway.request.mockImplementation((method: string) =>
      method === "chat.reports.list"
        ? new Promise(() => {})
        : Promise.resolve({ ok: true, payload: method === "sessions.compaction.get" ? SETTINGS_ANSWER : {} }),
    );
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    expect(screen.queryByText("Loading past compactions…")).not.toBeInTheDocument();
    expect(await screen.findByText("Loading past compactions…")).toBeInTheDocument();
  });
});
