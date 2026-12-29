/** @vitest-environment jsdom */
/**
 * A chat opens on a row that draws, however many rows that draw nothing it ends in.
 *
 * Each change of the tabs beside a chat writes a row for the agent alone (`panel-event`). The page took the last 50 rows
 * and dropped those afterwards, so a chat that ended in 50 of them had nothing to draw, took that for "still loading"
 * and never came off its loading cover. Driven through the real provider and thread, over a gateway that pages.
 */
import "fake-indexeddb/auto";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import Thread from "@/components/assistant-ui/thread";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import { GatewayContext } from "@/gateway/store";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

type Row = Record<string, unknown>;

/** A message the chat draws. */
const said = (seq: number): Row => ({
  role: "user",
  content: `Message ${seq}`,
  timestamp: 1_700_000_000_000 + seq * 1_000,
  __playerOne: { id: `row-${seq}`, seq },
});

/** The row a change of the tabs beside the chat writes, for the agent alone. */
const tabsChanged = (seq: number): Row => ({
  role: "user",
  content: "[system] The person switched tabs beside the chat.",
  timestamp: 1_700_000_000_000 + seq * 1_000,
  provenance: { kind: "internal_system" },
  playerOneSystem: { type: "panel-event", severity: "info", forwardToModel: true },
  __playerOne: { id: `row-${seq}`, seq },
});

/** `count` rows from `from`, each made by `make`. */
const rows = (from: number, count: number, make: (seq: number) => Row): Row[] =>
  Array.from({ length: count }, (_, index) => make(from + index));

const OPEN_LIMIT = 175;

/** A gateway holding one transcript, whose row n has seq n, and answering it by pages as the runtime does. */
class PagingGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://hidden-rows";
  snapshot = { bootedAtMs: 1_000 };
  serverInfo = null;
  features = {
    methods: ["sessions.messages.open", "chat.history.page", "chat.answerFailed"],
    events: ["session.message"],
  };
  /** The `before` of every older page asked for. */
  olderPages: number[] = [];
  /** The runtime can't read the chat's stored settings, and says so with its activity. */
  damaged = false;

  constructor(
    readonly sessionKey: string,
    readonly transcript: Row[],
  ) {}

  onStatus = () => () => {};
  on = () => () => {};

  private page(below: number, limit: number) {
    const end = below - 1;
    const start = Math.max(0, end - limit);
    const total = this.transcript.length;
    return {
      sessionId: "sess-hidden-rows",
      messages: this.transcript.slice(start, end),
      totalCount: total,
      latestSeq: total,
      throughSeq: total,
      hasMore: start > 0,
      rev: 1,
      lineage: "lin-1",
    };
  }

  private activity() {
    return {
      sessionKey: this.sessionKey,
      status: "stopped",
      activeRunId: null,
      queuedRunPending: false,
      acceptPending: null,
      autoContinuationPending: null,
      ...(this.damaged ? { settingsDamaged: { replaceable: true } } : {}),
      activity: {
        sessionKey: this.sessionKey,
        state: "stopped",
        active: false,
        compacting: false,
        awaitingUser: false,
        source: "session_status",
        status: "stopped",
        updatedAt: Date.now(),
      },
    };
  }

  request = async (method: string, params: Record<string, unknown> = {}) => {
    const total = this.transcript.length;
    if (method === "sessions.messages.open") {
      const {
        messages: _messages,
        hasMore: _hasMore,
        ...watermark
      } = this.page(total + 1, OPEN_LIMIT);
      return {
        ok: true,
        payload: {
          subscribed: true,
          key: this.sessionKey,
          history: this.page(total + 1, OPEN_LIMIT),
          activity: this.activity(),
          composerQueue: {
            sessionKey: this.sessionKey,
            paused: false,
            pauseReason: null,
            revision: 1,
            items: [],
          },
          watermark,
        },
      };
    }
    if (method === "chat.history.page") {
      if (typeof params.before === "number") {
        this.olderPages.push(params.before);
        return { ok: true, payload: this.page(params.before, Number(params.limit)) };
      }
      return { ok: true, payload: { ...this.page(total + 1, OPEN_LIMIT), messages: [] } };
    }
    if (method === "chat.activity") return { ok: true, payload: this.activity() };
    return { ok: true, payload: {} };
  };
}

let chats = 0;

function openChat(transcript: Row[], { damaged = false } = {}) {
  // A key of its own: the page keeps the last rows of a chat it showed, and a second test must not open on them.
  const sessionKey = `agent:main:aa:hidden-rows-${(chats += 1)}`;
  const gateway = new PagingGateway(sessionKey, transcript);
  gateway.damaged = damaged;
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <GatewayContext.Provider value={gateway as never}>
      <QueryClientProvider client={queryClient}>
        <VoiceSettingsProvider>
          <TooltipProvider>
            <MemoryRouter>
              <ProjectProvider>
                <SessionProvider>
                  <ChatModelProvider agentId="main">
                    <AgentRuntimeProvider agentName="main" sessionKey={sessionKey}>
                      <Thread placeholder="Write to Mai..." />
                    </AgentRuntimeProvider>
                  </ChatModelProvider>
                </SessionProvider>
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </VoiceSettingsProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>,
  );
  const cover = () => view.container.querySelector("[data-opened-chat-loading]");
  return { gateway, cover };
}

/** The numbers of the messages on screen, in order. */
const drawn = () =>
  screen
    .queryAllByText(/^Message \d+$/)
    .map((element) => Number(element.textContent?.split(" ")[1]));
const upTo = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

beforeEach(() => {
  // jsdom draws no canvas; the working animation behind the composer copes with a missing context.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  // jsdom has no scrollTo either; the thread calls it from animation frames, which can run after a test has ended, so it
  // stays in place for the whole file.
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
  // Nothing scrolls into view here, so no older page is asked for by scrolling: any that is, the chat asked for itself.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("opening a chat whose last rows draw nothing", () => {
  it("shows the messages before 67 changes of the tabs", async () => {
    const { gateway, cover } = openChat([...rows(1, 20, said), ...rows(21, 67, tabsChanged)]);
    await waitFor(() => expect(drawn()).toEqual(upTo(1, 20)));
    await waitFor(() => expect(cover()).toBeNull());
    expect(gateway.olderPages).toEqual([]);
  });

  it("pages back to the messages when the whole page it opened on draws nothing", async () => {
    const { gateway, cover } = openChat([...rows(1, 20, said), ...rows(21, 300, tabsChanged)]);
    await waitFor(() => expect(drawn()).toEqual(upTo(1, 20)));
    await waitFor(() => expect(cover()).toBeNull());
    // Rows 146 to 320 came with the open; two pages of 100 reach the messages, and it asks for no more.
    expect(gateway.olderPages).toEqual([146, 46]);
  });

  it("is an empty chat, not a loading one, when no row in it draws", async () => {
    const { gateway, cover } = openChat(rows(1, 200, tabsChanged));
    expect(await screen.findByText("No messages yet.")).toBeInTheDocument();
    await waitFor(() => expect(cover()).toBeNull());
    expect(gateway.olderPages).toEqual([26]);
  });

  it("shows a damaged chat's card at once, with no loading cover over it and no paging back", async () => {
    const { gateway, cover } = openChat([...rows(1, 20, said), ...rows(21, 300, tabsChanged)], {
      damaged: true,
    });
    expect(await screen.findByText("This chat's settings are damaged")).toBeInTheDocument();
    await waitFor(() => expect(cover()).toBeNull());
    expect(gateway.olderPages).toEqual([]);
  });
});

describe("a card whose message was not sent, in the real thread", () => {
  /** The card of a turn no account could answer, after a press that never got the message out. */
  const notSentCard = (seq: number): Row => ({
    ...tabsChanged(seq),
    playerOneSystem: {
      type: "rate-limit",
      severity: "warn",
      data: {
        modelFailure: {
          reason: "rate_limit",
          title: "Limit reached",
          message: "Limit reached.",
          action: { label: "Review providers", path: "/admin/accounts" },
          attempts: [],
          noAnswer: {
            accounts: [{ name: "Work", provider: "OpenAI", reason: "usage_limit" }],
            use: { name: "Sample Two", account: "Personal", bill: "cannot_bill" },
            mayHaveActed: false,
            ownMessage: true,
            pressed: { choice: "use", name: "Sample Two", account: "Personal", runId: "run-1", notSent: "open" },
          },
        },
      },
    },
  });

  const notice = (seq: number, type: string, data?: Row): Row => ({
    ...tabsChanged(seq),
    playerOneSystem: { type, severity: "warn", ...(data ? { data } : {}) },
  });

  it("has its buttons while the message waits, and none below a newer message", async () => {
    openChat([said(1), notSentCard(2)]);
    expect(await screen.findByText(/^This chat was switched to Sample Two .* You can try again\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use Sample Two" })).toBeInTheDocument();
    cleanup();

    openChat([said(1), notSentCard(2), said(3)]);
    expect(await screen.findByText("It was switched to your Personal account. Your message was not sent.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use Sample Two" })).toBeNull();
  });

  it("drops the buttons and retry line behind a restart, timer or another run's failure, and keeps them behind its own run's failure", async () => {
    for (const after of [
      notice(3, "gateway-restart"),
      notice(3, "timer-callback", { setBy: "person" }),
      notice(3, "api-error", { runId: "run-9" }),
    ]) {
      openChat([said(1), notSentCard(2), after]);
      expect(await screen.findByText("It was switched to your Personal account. Your message was not sent.")).toBeInTheDocument();
      expect(screen.queryByText(/You can try again\./)).toBeNull();
      expect(screen.queryByRole("button", { name: "Use Sample Two" })).toBeNull();
      cleanup();
    }

    openChat([said(1), notSentCard(2), notice(3, "gateway-restart", { runId: "run-1" })]);
    expect(await screen.findByText(/^This chat was switched to Sample Two .* You can try again\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use Sample Two" })).toBeInTheDocument();
  });
});

describe("the rows a chat opens on", () => {
  it("are the same with rows that draw nothing among them", async () => {
    const { cover } = openChat([
      ...rows(1, 20, said),
      ...rows(21, 5, tabsChanged),
      ...rows(26, 20, said),
    ]);
    await waitFor(() => expect(drawn()).toEqual([...upTo(1, 20), ...upTo(26, 45)]));
    await waitFor(() => expect(cover()).toBeNull());
  });

  it("are the last 50 of a long chat", async () => {
    const { cover } = openChat(rows(1, 120, said));
    await waitFor(() => expect(drawn()).toEqual(upTo(71, 120)));
    await waitFor(() => expect(cover()).toBeNull());
  });
});
