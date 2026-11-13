/** @vitest-environment jsdom */

// The compaction tab's second section (private-repo/1p/plans/session-compaction-strategies/
// sections/08-the-session-modal.md): the chat's finished compactions, read from the same report list the
// chat's own compaction result reads, and "Compact now" with the compaction in progress until it ends.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import CompactionTab from "@/components/chat-settings/compaction/CompactionTab";
import { PastCompactions } from "@/components/chat-settings/compaction/PastCompactions";

// What `sessions.compaction.get` answers, for the test that renders the whole tab.
const SETTINGS_ANSWER = {
  ok: true,
  key: "agent:main:thread-1",
  applies: true,
  defaults: { trigger: { percent: 95 }, summary: { tokens: 10_000 }, idle: { enabled: true, percent: 40 } },
  effective: { trigger: { percent: 95 }, summary: { tokens: 10_000 }, idle: { enabled: true, percent: 40 } },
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
let compactAnswer: unknown;
let activity: { compacting: boolean; active: boolean };
let calls: string[];

function emit(type: string, entityId = KEY) {
  act(() => fake.handler?.({ type, entityId }));
}

beforeEach(() => {
  // The list gives the newest first.
  reports = [report(3), report(2), report(1)];
  compactAnswer = { ok: true, key: KEY, status: "started", episodeId: "ep-1" };
  activity = { compacting: false, active: false };
  calls = [];
  fake.handler = null;
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation(async (method: string) => {
    calls.push(method);
    if (method === "chat.reports.list") return { ok: true, payload: { sessionKey: KEY, reports, eventuallyConsistent: true } };
    if (method === "chat.compact") return { ok: true, payload: compactAnswer };
    if (method === "chat.activity") return { ok: true, payload: { sessionActivity: { ...activity, state: "idle" } } };
    if (method === "sessions.compaction.get") return { ok: true, payload: SETTINGS_ANSWER };
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function renderSection(readOnly = false) {
  const view = render(<PastCompactions sessionKey={KEY} readOnly={readOnly} />);
  await screen.findByRole("heading", { name: /Past compactions/ });
  return view;
}

const rowsShown = () => Array.from(document.querySelectorAll<HTMLElement>("[data-past-compaction]"));
const reads = () => calls.filter((method) => method === "chat.reports.list").length;
const sectionStatus = () => within(screen.getByRole("region", { name: /Past compactions/ })).getAllByRole("status")[0];
const pressCompact = () => fireEvent.click(screen.getByRole("button", { name: "Compact now" }));

describe("the compaction tab", () => {
  it("holds the settings and the past compactions, and gives both whether the chat is read-only", async () => {
    render(<CompactionTab sessionKey={KEY} readOnly={false} />);

    expect(await screen.findByRole("heading", { name: "When to compact" })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: /Past compactions/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Compact at this percentage" })).toBeEnabled();
    expect(fake.gateway.request).toHaveBeenCalledWith("sessions.compaction.get", { key: KEY });
    expect(fake.gateway.request).toHaveBeenCalledWith("chat.reports.list", { sessionKey: KEY });
    cleanup();

    render(<CompactionTab sessionKey={KEY} readOnly />);
    expect(await screen.findByRole("heading", { name: "When to compact" })).toBeInTheDocument();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.queryByRole("button", { name: /Compact now/ })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Compact at this percentage" })).toBeDisabled();
  });
});

describe("the list of past compactions", () => {
  it("lists each finished compaction, newest first, with when it was made and the turns it covers", async () => {
    await renderSection();

    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(rowsShown().map((row) => row.dataset.pastCompaction)).toEqual(["op-3", "op-2", "op-1"]);
    expect(screen.getByRole("heading", { name: /Past compactions/ })).toHaveTextContent("Past compactions3");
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
    expect(withFacts).toHaveTextContent("Made while the chat was idle · ~394,423 → ~6,573 tokens");
    expect(without).not.toHaveTextContent("tokens");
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
    expect(auto).toHaveTextContent("Automatic");
    expect(user).toHaveTextContent("You asked for it");
    expect(agent).toHaveTextContent("The agent asked for it");
    expect(trigger).toHaveTextContent("The conversation passed its compaction point");
    expect(trigger).not.toHaveTextContent("Automatic");
  });

  it("says nothing of what started a compaction that has no status entries", async () => {
    reports = [report(1)];
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(1));
    expect(rowsShown()[0]).not.toHaveTextContent(/asked|Automatic|idle|did not fit|compaction point/);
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
    expect(screen.getByRole("heading", { name: /Past compactions/ })).toHaveTextContent("Past compactions0");
  });

  it("says it could not load them, and tries again on request", async () => {
    fake.gateway.request.mockImplementation(async (method: string) => {
      calls.push(method);
      return method === "chat.reports.list" ? { ok: false, error: { code: "x", message: "no" } } : { ok: true, payload: {} };
    });
    render(<PastCompactions sessionKey={KEY} readOnly={false} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The past compactions could not be loaded");
    fake.gateway.request.mockImplementation(async (method: string) => ({
      ok: true,
      payload: method === "chat.reports.list" ? { reports } : {},
    }));
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says it is loading while the list is on its way", async () => {
    fake.gateway.request.mockImplementation((method: string) =>
      method === "chat.reports.list" ? new Promise(() => {}) : Promise.resolve({ ok: true, payload: {} }),
    );
    render(<PastCompactions sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByText("Loading past compactions…")).toBeInTheDocument();
  });
});

describe("Compact now", () => {
  it("asks the chat to compact, shows a compaction in progress, takes no second press and ends it with the chat's own signal", async () => {
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    const readsBefore = reads();

    pressCompact();

    const busy = await screen.findByRole("button", { name: "Compacting…" });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(fake.gateway.request).toHaveBeenCalledWith("chat.compact", { sessionKey: KEY });
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("Compacting this chat. This can take a few minutes."));

    // A second press while it shows is not a second request, and focus stays on the button.
    busy.focus();
    fireEvent.click(busy);
    expect(calls.filter((method) => method === "chat.compact")).toHaveLength(1);
    expect(busy).toHaveFocus();

    // The compaction ends: its row is read, and the button is back.
    reports = [report(4), ...reports];
    emit("chat.compaction.end");

    expect(await screen.findByRole("button", { name: "Compact now" })).not.toHaveAttribute("aria-disabled");
    await waitFor(() => expect(rowsShown()).toHaveLength(4));
    expect(rowsShown()[0].dataset.pastCompaction).toBe("op-4");
    expect(reads()).toBeGreaterThan(readsBefore);
    expect(sectionStatus()).toBeEmptyDOMElement();
  });

  it("says a compaction waits for the turn that is running, and shows it compacting once it starts", async () => {
    compactAnswer = { ok: true, key: KEY, status: "joined_turn" };
    await renderSection();

    pressCompact();

    expect(await screen.findByRole("button", { name: "Compacting…" })).toBeInTheDocument();
    await waitFor(() =>
      expect(sectionStatus()).toHaveTextContent("A turn is running, so the chat will compact at its next safe point."),
    );

    emit("chat.compaction.start");
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("Compacting this chat."));

    emit("chat.compaction.end");
    expect(await screen.findByRole("button", { name: "Compact now" })).toBeInTheDocument();
  });

  it("shows the same for a request that joined a compaction already under way", async () => {
    compactAnswer = { ok: true, key: KEY, status: "joined", episodeId: "ep-0" };
    await renderSection();

    pressCompact();

    expect(await screen.findByRole("button", { name: "Compacting…" })).toBeInTheDocument();
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("Compacting this chat."));
  });

  it("reads the list at once when the answer says it is done", async () => {
    compactAnswer = { ok: true, key: KEY, status: "compacted", episodeId: "ep-1", by: "cache_call" };
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    const readsBefore = reads();
    reports = [report(4), ...reports];

    pressCompact();

    await waitFor(() => expect(rowsShown()).toHaveLength(4));
    expect(reads()).toBeGreaterThan(readsBefore);
    expect(screen.getByRole("button", { name: "Compact now" })).not.toHaveAttribute("aria-disabled");
  });

  it("says when there was nothing to compact, and when it could not be done", async () => {
    compactAnswer = { ok: true, key: KEY, status: "not_compacted", reason: "too_small", benign: true };
    await renderSection();
    pressCompact();
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("There was nothing to compact yet."));
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();

    compactAnswer = { ok: true, key: KEY, status: "not_compacted", reason: "provider_failed" };
    pressCompact();
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("The chat could not be compacted. Try again in a moment."));

    fake.gateway.request.mockImplementation(async (method: string) =>
      method === "chat.compact" ? { ok: false, error: { code: "unavailable", message: "x" } } : { ok: true, payload: { reports } },
    );
    pressCompact();
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("The chat could not be compacted. Try again in a moment."));
    expect(screen.queryByText(/unavailable/)).not.toBeInTheDocument();

    fake.gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.compact") throw new Error("socket closed");
      return { ok: true, payload: { reports } };
    });
    pressCompact();
    await waitFor(() => expect(sectionStatus()).toHaveTextContent("The chat could not be compacted"));
  });

  it("is back to idle when the compaction ends before its answer is read", async () => {
    fake.gateway.request.mockImplementation(async (method: string) => {
      calls.push(method);
      if (method === "chat.compact") {
        emit("chat.compaction.end");
        return { ok: true, payload: compactAnswer };
      }
      return { ok: true, payload: method === "chat.reports.list" ? { reports } : {} };
    });
    await renderSection();

    pressCompact();

    await waitFor(() => expect(calls).toContain("chat.compact"));
    expect(await screen.findByRole("button", { name: "Compact now" })).not.toHaveAttribute("aria-disabled");
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Compacting…" })).not.toBeInTheDocument();
  });

  it("shows a compaction that started on its own, and one that was already under way when the tab opened", async () => {
    await renderSection();
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();

    emit("chat.compaction.start");
    expect(await screen.findByRole("button", { name: "Compacting…" })).toBeInTheDocument();
    emit("chat.compaction.end");
    expect(await screen.findByRole("button", { name: "Compact now" })).toBeInTheDocument();
    cleanup();

    activity = { compacting: true, active: false };
    render(<PastCompactions sessionKey={KEY} readOnly={false} />);
    expect(await screen.findByRole("button", { name: "Compacting…" })).toBeInTheDocument();
  });

  it("ignores another chat's compaction", async () => {
    await renderSection();

    emit("chat.compaction.start", "agent:main:another-chat");
    emit("chat.compaction.end", "agent:main:another-chat");
    await act(async () => {});

    expect(screen.getByRole("button", { name: "Compact now" })).not.toHaveAttribute("aria-disabled");
    expect(reads()).toBe(1);
  });

  it("gives a chat nobody can write in the list and no button", async () => {
    await renderSection(true);
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.queryByRole("button", { name: /Compact now|Compacting/ })).not.toBeInTheDocument();
  });

  describe("when the end is missed or a row is late", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    });

    const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

    it("checks the chat's own state and ends the compaction when it says none is under way", async () => {
      render(<PastCompactions sessionKey={KEY} readOnly={false} />);
      await settle();
      pressCompact();
      await settle();
      expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

      // Still compacting: it stays.
      activity = { compacting: true, active: true };
      await settle(10_000);
      expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

      // The end event never came, and the chat says it is not compacting.
      activity = { compacting: false, active: false };
      await settle(10_000);
      expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    });

    it("keeps a compaction that waits for a turn until the turn is over", async () => {
      compactAnswer = { ok: true, key: KEY, status: "joined_turn" };
      render(<PastCompactions sessionKey={KEY} readOnly={false} />);
      await settle();
      pressCompact();
      await settle();

      activity = { compacting: false, active: true };
      await settle(10_000);
      expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

      activity = { compacting: false, active: false };
      await settle(10_000);
      expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    });

    it("reads the list again a moment after a compaction ends, since its row can lag", async () => {
      render(<PastCompactions sessionKey={KEY} readOnly={false} />);
      await settle();
      expect(reads()).toBe(1);

      emit("chat.compaction.end");
      await settle();
      expect(reads()).toBe(2);

      reports = [report(4), ...reports];
      await settle(3_000);
      expect(reads()).toBe(3);
      expect(rowsShown()[0].dataset.pastCompaction).toBe("op-4");
    });

    it("stops checking once the tab is gone", async () => {
      const view = render(<PastCompactions sessionKey={KEY} readOnly={false} />);
      await settle();
      pressCompact();
      await settle();
      view.unmount();
      const before = calls.filter((method) => method === "chat.activity").length;

      await settle(30_000);

      expect(calls.filter((method) => method === "chat.activity").length).toBe(before);
    });
  });
});
