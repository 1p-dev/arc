/** @vitest-environment jsdom */

// "Compact now" in the Compaction tab (private-repo/1p/plans/session-compaction-strategies/
// sections/05-outside-a-live-turn.md and 08-the-session-modal.md). `chat.compact` answers once the request is
// placed and never says how it ends; the chat's own events do: `chat.compaction.start` when an episode
// latches, whoever asked, and one `chat.compaction.end` for it with { sessionKey, episodeId, completed, benign?,
// reason? }. These tests send only the answers and the events the runtime sends (runtime/src/agents/
// compaction-activity.ts, compaction-request.ts and gateway/server-methods/chat-compact.ts): `started` and
// `joined` name an episode (a `joined` one can name none, an empty string), `joined_turn` names none and the start
// that follows carries an id `chat.compact` never gave, and a chat with no transcript is answered `no_session`
// with no events at all. Every event names its chat as the entity and as `sessionKey`. The button and its line
// stand at the top of Compaction › History, as its action, and the page owns the list a compaction that ends reads
// again, so these render the whole page.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "agent:main:thread-1";

type Handler = (event: { type: string; entityId: string; payload?: Record<string, unknown> }) => void;

const fake = vi.hoisted(() => ({
  gateway: { status: "connected", request: vi.fn() },
  handler: null as null | ((event: { type: string; entityId: string; payload?: Record<string, unknown> }) => void),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => fake.gateway }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: Handler) => {
    fake.handler = handler;
  },
}));

import CompactionHistoryPage from "@/components/chat-settings/compaction/CompactionHistoryPage";

function report(n: number): Record<string, unknown> {
  return {
    sessionKey: KEY,
    operationId: `op-${n}`,
    compactionEntryId: `entry-${n}`,
    coveredRange: { firstTurnNo: n * 10 - 9, lastTurnNo: n * 10, fromTs: null, toTs: null },
    report: `## Summary ${n}\n\nWhat happened in block ${n}.`,
    createdAt: `2026-11-${String(n).padStart(2, "0")}T10:00:00.000Z`,
  };
}

let reports: Record<string, unknown>[];
let answer: unknown;
let activity: { compacting: boolean; active: boolean };
let calls: string[];
/** When set, `chat.compact` waits for it, so an event can come while the press is waiting for its answer. */
let holdAnswer: boolean;
let release: (payload?: unknown) => void;

/** An event as the runtime publishes it: the chat's key is the entity and is in the payload too. */
function emit(type: "chat.compaction.start" | "chat.compaction.end", payload: Record<string, unknown> = {}, entityId = KEY) {
  act(() => fake.handler?.({ type, entityId, payload: { sessionKey: entityId, ...payload } }));
}
const end = (episodeId: string, over: Record<string, unknown> = {}) =>
  emit("chat.compaction.end", { episodeId, completed: true, ...over });
const start = (episodeId?: string) => emit("chat.compaction.start", episodeId ? { episodeId } : {});

beforeEach(() => {
  reports = [report(3), report(2), report(1)];
  answer = { ok: true, key: KEY, status: "started", episodeId: "ep-1" };
  activity = { compacting: false, active: false };
  calls = [];
  holdAnswer = false;
  fake.handler = null;
  fake.gateway.request.mockReset();
  fake.gateway.request.mockImplementation((method: string) => {
    calls.push(method);
    if (method === "chat.reports.list") return Promise.resolve({ ok: true, payload: { sessionKey: KEY, reports } });
    if (method === "chat.activity") {
      return Promise.resolve({ ok: true, payload: { sessionActivity: { ...activity, state: "idle" } } });
    }
    if (method === "chat.compact") {
      if (!holdAnswer) return Promise.resolve({ ok: true, payload: answer });
      return new Promise((resolve) => {
        release = (payload = answer) => resolve({ ok: true, payload });
      });
    }
    return Promise.resolve({ ok: true, payload: {} });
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
const reads = () => calls.filter((method) => method === "chat.reports.list").length;
const presses = () => calls.filter((method) => method === "chat.compact").length;
// The line under "Compact now" at the top of the tab that says how a compaction is going.
const status = () => {
  const line = document.querySelector<HTMLElement>("[data-compact-now-status]");
  if (!line) throw new Error("no Compact now status line");
  return line;
};
const pressCompact = () => fireEvent.click(screen.getByRole("button", { name: "Compact now" }));
const busyButton = () => screen.findByRole("button", { name: "Compacting…" });
const idleButton = () => screen.findByRole("button", { name: "Compact now" });

describe("a press", () => {
  it("asks the chat to compact, shows the compaction in progress, takes no second press, and ends with the chat's own end", async () => {
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    const readsBefore = reads();

    pressCompact();

    const busy = await busyButton();
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(fake.gateway.request).toHaveBeenCalledWith("chat.compact", { sessionKey: KEY });
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat. This can take a few minutes."));

    // A second press while it shows is not a second request, and focus stays on the button.
    busy.focus();
    fireEvent.click(busy);
    expect(presses()).toBe(1);
    expect(busy).toHaveFocus();

    // Its start, and then its end: the row is read and the button is back.
    start("ep-1");
    expect(await busyButton()).toBeInTheDocument();
    reports = [report(4), ...reports];
    end("ep-1");

    expect(await idleButton()).not.toHaveAttribute("aria-disabled");
    await waitFor(() => expect(rowsShown()).toHaveLength(4));
    expect(rowsShown()[0].dataset.pastCompaction).toBe("op-4");
    expect(reads()).toBeGreaterThan(readsBefore);
    expect(status()).toBeEmptyDOMElement();
  });

  it("joins a compaction already under way, and ends with that episode's end", async () => {
    answer = { ok: true, key: KEY, status: "joined", episodeId: "ep-0" };
    await renderSection();

    pressCompact();
    expect(await busyButton()).toBeInTheDocument();
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat."));

    end("ep-0");
    expect(await idleButton()).toBeInTheDocument();
  });

  it("joins a compaction under way that the runtime names with no episode, and ends with any end", async () => {
    // The service answers an empty id when the compaction in flight was latched without one.
    answer = { ok: true, key: KEY, status: "joined", episodeId: "" };
    await renderSection();

    pressCompact();
    expect(await busyButton()).toBeInTheDocument();
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat."));

    end("ep-under-way");
    expect(await idleButton()).toBeInTheDocument();
  });

  it("says a compaction waits for the turn that is running, and shows it compacting once it starts", async () => {
    answer = { ok: true, key: KEY, status: "joined_turn" };
    await renderSection();

    pressCompact();

    expect(await busyButton()).toBeInTheDocument();
    await waitFor(() => expect(status()).toHaveTextContent("Compacting at the next step."));
    // An end for an earlier compaction is not this one's.
    end("ep-earlier");
    expect(status()).toHaveTextContent("Compacting at the next step.");

    // The start names an episode `chat.compact` never gave (the turn's seam or the run queued behind it); it is
    // this chat's, so it is the one the press waits for.
    start("cmp-run-scoped-1");
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat."));
    end("ep-earlier");
    expect(status()).toHaveTextContent("Compacting this chat.");
    end("cmp-run-scoped-1");
    expect(await idleButton()).toBeInTheDocument();
  });

  it("does not take another chat's start for the one a press waits on a turn for", async () => {
    answer = { ok: true, key: KEY, status: "joined_turn" };
    await renderSection();
    pressCompact();
    await busyButton();

    emit("chat.compaction.start", { episodeId: "cmp-other-1" }, "agent:main:another-chat");
    await act(async () => {});

    expect(status()).toHaveTextContent("Compacting at the next step.");
  });

  it("tells a compaction that made nothing from one that failed, from the end's own words", async () => {
    await renderSection();

    pressCompact();
    await busyButton();
    start("ep-1");
    end("ep-1", { completed: false, benign: true, reason: "nothing_to_compact" });
    await idleButton();
    expect(status()).toHaveTextContent("There was nothing to compact yet.");

    pressCompact();
    await busyButton();
    expect(status()).not.toHaveTextContent("nothing to compact");
    end("ep-1", { completed: false, reason: "provider_failed" });
    await idleButton();
    expect(status()).toHaveTextContent("The chat could not be compacted. Try again in a moment.");
    // The runtime's own wording is not shown.
    expect(screen.queryByText(/provider_failed/)).not.toBeInTheDocument();

    // The runtime's own needless skip reason, which it marks benign.
    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, benign: true, reason: "no_real_history" });
    await idleButton();
    expect(status()).toHaveTextContent("There was nothing to compact yet.");
  });

  it("words a refusal that no retry changes by its reason, as the chat's own card does, and never shows the reason", async () => {
    await renderSection();

    // A refusal the compactor made with the history intact: `declined`, with a reason and no `benign`.
    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, declined: true, reason: "base_prompt_exceeds_model_window" });
    await idleButton();
    expect(status()).toHaveTextContent("Start a new chat or pick a model with a bigger window");
    expect(status()).not.toHaveTextContent("Try again in a moment");
    expect(screen.queryByText(/base_prompt_exceeds_model_window/)).not.toBeInTheDocument();

    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, declined: true, reason: "keep_recent_consumed_history" });
    await idleButton();
    expect(status()).toHaveTextContent("nothing older is left to compact");
    expect(status()).not.toHaveTextContent("Try again in a moment");

    // A refusal that can pass on a retry, and a failure, say to try again.
    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, declined: true, reason: "marker preparation failed" });
    await idleButton();
    expect(status()).toHaveTextContent("Try again in a moment");

    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, reason: "interrupted" });
    await idleButton();
    expect(status()).toHaveTextContent("Try again in a moment");
  });

  it.each([
    ["declined with no benign, as the runtime ended it (roll 35)", { completed: false, declined: true, reason: "nothing to compact" }],
    ["declined and benign, as the runtime is moving to end it", { completed: false, declined: true, benign: true, reason: "nothing to compact" }],
    ["the underscored spelling", { completed: false, declined: true, reason: "nothing_to_compact" }],
    ["the words the thread gives for no conversation yet", { completed: false, declined: true, reason: "no real conversation messages" }],
    ["no_real_history, with or without benign", { completed: false, declined: true, reason: "no_real_history" }],
  ])("says there was nothing to compact for an end that is %s, as the thread says it was not needed", async (_label, over) => {
    await renderSection();

    pressCompact();
    await busyButton();
    end("ep-1", over);
    await idleButton();

    expect(status()).toHaveTextContent("There was nothing to compact yet.");
    expect(status()).not.toHaveTextContent("could not be compacted");
    expect(status()).not.toHaveTextContent("Try again in a moment");
  });

  it("still says a refusal that is not a needless skip could not be compacted, or says why", async () => {
    await renderSection();

    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, declined: true, reason: "marker preparation failed" });
    await idleButton();

    expect(status()).toHaveTextContent("The chat could not be compacted. Try again in a moment.");
  });

  it("reads the list again when a compaction ends without making anything", async () => {
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    const readsBefore = reads();

    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, benign: true });
    await idleButton();

    expect(reads()).toBeGreaterThan(readsBefore);
  });

  it("clears what the last press said when the next one starts", async () => {
    await renderSection();
    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, reason: "provider_failed" });
    await idleButton();
    expect(status()).toHaveTextContent("could not be compacted");

    pressCompact();
    await busyButton();

    expect(status()).not.toHaveTextContent("could not be compacted");
  });
});

describe("an end for another compaction", () => {
  it("is ignored while the compaction on screen has its own episode", async () => {
    answer = { ok: true, key: KEY, status: "started", episodeId: "ep-2" };
    await renderSection();

    pressCompact();
    await busyButton();
    end("ep-1");
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    end("ep-2");
    expect(await idleButton()).toBeInTheDocument();
  });

  it("is ignored when it arrives while the press waits for its answer, and the answer's own episode ends it", async () => {
    holdAnswer = true;
    await renderSection();

    pressCompact();
    await busyButton();
    // An earlier compaction ends while the answer is on its way.
    end("ep-0");
    release({ ok: true, key: KEY, status: "started", episodeId: "ep-1" });
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat."));
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    end("ep-1");
    expect(await idleButton()).toBeInTheDocument();
  });

  it("ends the compaction at once when the end that came while the press waited was its own", async () => {
    holdAnswer = true;
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    const readsBefore = reads();

    pressCompact();
    await busyButton();
    end("ep-1", { completed: false, reason: "provider_failed" });
    release({ ok: true, key: KEY, status: "started", episodeId: "ep-1" });

    expect(await idleButton()).toBeInTheDocument();
    expect(status()).toHaveTextContent("The chat could not be compacted.");
    expect(reads()).toBeGreaterThan(readsBefore);
  });

  it("does not take the place of the press's own compaction when its start comes late, so its own end is still said", async () => {
    // A compaction that ended just before the press announces its start and its end after the answer.
    answer = { ok: true, key: KEY, status: "started", episodeId: "ep-2" };
    await renderSection();
    pressCompact();
    await busyButton();

    start("ep-1");
    end("ep-1");
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    end("ep-2", { completed: false, reason: "provider_failed" });
    expect(await idleButton()).toBeInTheDocument();
    expect(status()).toHaveTextContent("The chat could not be compacted. Try again in a moment.");
  });

  it("is taken when its payload names the chat, as the runtime's events do", async () => {
    await renderSection();
    pressCompact();
    await busyButton();

    emit("chat.compaction.end", { sessionKey: KEY, episodeId: "ep-1", completed: true }, "agent:main:an-alias");

    expect(await idleButton()).toBeInTheDocument();
  });

  it("is ignored from another chat", async () => {
    await renderSection();
    pressCompact();
    await busyButton();

    emit("chat.compaction.end", { episodeId: "ep-1", completed: true }, "agent:main:another-chat");
    await act(async () => {});

    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();
  });
});

describe("a press that places nothing", () => {
  it("says there was nothing to compact for a chat with no transcript, as the runtime answers it, with no event to wait for", async () => {
    answer = { ok: true, key: KEY, status: "not_compacted", reason: "no_session", benign: true };
    await renderSection();

    pressCompact();

    // No start and no end follow, so the answer alone settles it.
    await waitFor(() => expect(status()).toHaveTextContent("There was nothing to compact yet."));
    expect(screen.getByRole("button", { name: "Compact now" })).not.toHaveAttribute("aria-disabled");
  });

  it("says it could not be compacted for a refusal, a failure to ask, and an answer that is not one", async () => {
    await renderSection();
    const failed = () => expect(status()).toHaveTextContent("The chat could not be compacted. Try again in a moment.");

    fake.gateway.request.mockImplementation((method: string) =>
      Promise.resolve(
        method === "chat.compact"
          ? { ok: false, error: { code: "unavailable", message: "The compaction could not be started." } }
          : { ok: true, payload: { reports } },
      ),
    );
    pressCompact();
    await waitFor(failed);
    expect(screen.queryByText(/could not be started/)).not.toBeInTheDocument();

    fake.gateway.request.mockImplementation((method: string) => {
      if (method === "chat.compact") return Promise.reject(new Error("socket closed"));
      return Promise.resolve({ ok: true, payload: { reports } });
    });
    pressCompact();
    await waitFor(failed);

    fake.gateway.request.mockImplementation((method: string) =>
      Promise.resolve({ ok: true, payload: method === "chat.compact" ? { status: "something-else" } : { reports } }),
    );
    pressCompact();
    await waitFor(failed);
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
  });

  it("is not a compaction in progress: no second press is refused afterwards", async () => {
    answer = { ok: true, key: KEY, status: "not_compacted", reason: "no_session", benign: true };
    await renderSection();

    pressCompact();
    await waitFor(() => expect(status()).toHaveTextContent("nothing to compact"));
    pressCompact();

    await waitFor(() => expect(presses()).toBe(2));
  });
});

describe("a compaction the press did not start", () => {
  it("shows a compaction the trigger, idle or an agent started from its start event, and says nothing of how it ended", async () => {
    await renderSection();
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();

    start("ep-9");
    expect(await busyButton()).toBeInTheDocument();
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat."));
    // Another episode's end does not end it.
    end("ep-8");
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    end("ep-9", { completed: false, reason: "provider_failed" });
    expect(await idleButton()).toBeInTheDocument();
    expect(status()).toBeEmptyDOMElement();
  });

  it("reads the list again when it ends, so the row it made appears", async () => {
    await renderSection();
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    start("ep-9");
    await busyButton();
    reports = [report(4), ...reports];

    end("ep-9");

    await waitFor(() => expect(rowsShown()).toHaveLength(4));
    expect(rowsShown()[0].dataset.pastCompaction).toBe("op-4");
  });

  it("shows one that was already under way when the tab opened, and ends it with any end", async () => {
    activity = { compacting: true, active: false };
    await renderSection();
    expect(await busyButton()).toBeInTheDocument();

    end("ep-7");

    expect(await idleButton()).toBeInTheDocument();
  });

  it("shows a start that names no episode, and any end ends it", async () => {
    await renderSection();

    start();
    expect(await busyButton()).toBeInTheDocument();
    end("ep-3");

    expect(await idleButton()).toBeInTheDocument();
  });

  it("takes the next compaction for the one a press waits for, when a turn is running", async () => {
    answer = { ok: true, key: KEY, status: "joined_turn" };
    await renderSection();
    pressCompact();
    await busyButton();

    start("ep-5");
    await waitFor(() => expect(status()).toHaveTextContent("Compacting this chat."));
    end("ep-5", { completed: false, reason: "provider_failed" });

    // The press asked for it, so how it ended is said.
    expect(await idleButton()).toBeInTheDocument();
    expect(status()).toHaveTextContent("The chat could not be compacted.");
  });
});

describe("a chat nobody can write in", () => {
  it("shows the list and no button", async () => {
    await renderSection(true);
    await waitFor(() => expect(rowsShown()).toHaveLength(3));
    expect(screen.queryByRole("button", { name: /Compact now|Compacting/ })).not.toBeInTheDocument();
  });
});

describe("when the end is missed or a row is late", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });

  const settle = (ms = 0) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it("checks the chat's own state and ends the compaction when it says none is under way", async () => {
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    pressCompact();
    await settle();
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    // Still compacting: it stays.
    activity = { compacting: true, active: true };
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    // The end event never came, and the chat says it is not compacting: once is not enough, twice in a row is.
    activity = { compacting: false, active: false };
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
  });

  it("does not finish a press on a quiet reading that comes just before its end, which then says how it ended", async () => {
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    pressCompact();
    await settle();

    // The chat has cleared its compacting flag, and the end is still on its way to the tab.
    activity = { compacting: false, active: false };
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    end("ep-1", { completed: false, benign: true, reason: "no_real_history" });
    await settle();
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    expect(status()).toHaveTextContent("There was nothing to compact yet.");
  });

  it("starts counting quiet readings again when the chat is seen compacting between them", async () => {
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    pressCompact();
    await settle();

    activity = { compacting: false, active: false };
    await settle(10_000);
    activity = { compacting: true, active: false };
    await settle(10_000);
    activity = { compacting: false, active: false };
    await settle(10_000);

    // Two readings apart, not two in a row: it is still shown.
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();
  });

  it("keeps a compaction that waits for a turn until the turn is over", async () => {
    answer = { ok: true, key: KEY, status: "joined_turn" };
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    pressCompact();
    await settle();

    activity = { compacting: false, active: true };
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    // The turn is over and nothing compacts: the runtime queues a run that only compacts straight after a turn,
    // and its start is a moment behind, so one quiet reading is not the end of the wait.
    activity = { compacting: false, active: false };
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
  });

  it("waits through a gap after the turn for the queued run, and shows it from its start", async () => {
    answer = { ok: true, key: KEY, status: "joined_turn" };
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    pressCompact();
    await settle();

    activity = { compacting: false, active: false };
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();

    // The queued run's start arrives before the second quiet reading would give the wait up.
    start("ep-6");
    activity = { compacting: true, active: false };
    await settle();
    await settle(10_000);
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeInTheDocument();
    expect(status()).toHaveTextContent("Compacting this chat.");
    end("ep-6", { completed: false, reason: "failed" });
    await settle();
    expect(screen.getByRole("button", { name: "Compact now" })).toBeInTheDocument();
    expect(status()).toHaveTextContent("The chat could not be compacted.");
  });

  it("reads the list again a moment after a compaction ends, since its row can lag", async () => {
    render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    expect(reads()).toBe(1);

    start("ep-9");
    await settle();
    end("ep-9");
    await settle();
    expect(reads()).toBe(2);

    reports = [report(4), ...reports];
    await settle(3_000);
    expect(reads()).toBe(3);
    expect(rowsShown()[0].dataset.pastCompaction).toBe("op-4");
  });

  it("stops checking once the tab is gone", async () => {
    const view = render(<CompactionHistoryPage sessionKey={KEY} readOnly={false} />);
    await settle();
    pressCompact();
    await settle();
    view.unmount();
    const before = calls.filter((method) => method === "chat.activity").length;

    await settle(30_000);

    expect(calls.filter((method) => method === "chat.activity").length).toBe(before);
  });
});
