/** @vitest-environment jsdom */

/**
 * Pictures inside the Inbox are capped, and only there (Frank, 18 Dec 2026, 11:27-11:28: "im not sure i wanted every
 * picture (even in regular chats) capped like that?" ... "ok, cap inside inbox only"):
 * - a picture in an entry's own text (its description and body): at most 480 tall and the column's width;
 * - a picture in an entry's conversation: a thumbnail of at most 320 by 240;
 * - a picture in an ordinary chat: drawn as before, uncapped.
 * And the entry view's sheet: the card joins its reply box before any reply on a page or the panel, not once there is
 * a conversation, not on a read-only entry, and not on a phone, where the card runs edge to edge with replies.
 *
 * The entry view is real; Thread is stubbed to draw what it is handed (as inbox-entry-view.test.tsx) plus one reply
 * picture of its own, under the providers the view puts around it.
 */

import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  thread: null as null | Record<string, unknown>,
  inboxEntry: undefined as undefined | { messages?: unknown[] },
  threadProps: null as null | Record<string, unknown>,
  phone: false,
}));

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "t",
  signedUrl: async (url: string) => url,
  request: vi.fn(async (method: string) => {
    if (method === "operator.inboxThread" || method === "operator.inboxThreadAll") return { ok: true, payload: state.thread };
    if (method === "sessions.active") return { ok: true, payload: { ts: 0, runs: [], queue: {}, resources: null } };
    return { ok: true, payload: {} };
  }),
  on: vi.fn(() => () => {}),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useFeatures: () => null }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.phone }));
vi.mock("@/contexts/ChatModelContext", () => ({ ChatModelProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ inboxEntry, children }: { inboxEntry: { messages?: unknown[] }; children: ReactNode }) => {
    state.inboxEntry = inboxEntry;
    return children;
  },
}));
vi.mock("@/components/assistant-ui/thread", async () => {
  const { MarkdownText } = await import("@/components/assistant-ui/thread/markdown");
  function StubThread(props: Record<string, unknown>) {
    state.threadProps = props;
    const empty = (state.inboxEntry?.messages ?? []).length === 0;
    return (
      <div data-testid="thread">
        {empty ? (props.emptyNotice as ReactNode) : (props.leading as ReactNode)}
        {/* A reply in the conversation, with a picture, drawn where the thread draws its rows. */}
        <div data-testid="reply-row">
          <MarkdownText text="![Reply shot](https://example.test/reply.png)" />
        </div>
      </div>
    );
  }
  return { default: StubThread };
});
vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null, canRun: () => true }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "planner", name: "Mai" }] }));
vi.mock("@/components/ui-cards/chat/UiCardEntry", () => ({ UiCardEntry: () => null }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { InboxEntryView } from "@/components/inbox-unified/InboxEntryView";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

const OPEN_ENTRY = {
  status: "pending",
  question: "Which phone layout?",
  options: ["A", "B"],
  inboxKind: "question",
  source: { kind: "agent", agentId: "planner", displayName: "Mai", sessionKey: "agent:planner:main" },
  createdAt: "2026-12-18T09:00:00.000Z",
};

function threadOf(over: Record<string, unknown> = {}, request: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    revision: 1,
    unread: false,
    body: { markdown: "The list at phone width:\n\n![Body shot](https://example.test/body.png)" },
    messages: [],
    replyTarget: { agentId: "planner", agentName: "Mai", live: true },
    request: { id: "req-1", ...OPEN_ENTRY, ...request },
    ...over,
  };
}

const REPLY = { id: "m1", role: "operator", parts: [{ type: "text", text: "Hold it." }], at: "2026-12-18T09:05:00.000Z" };

function mount(form: "panel" | "page" | "phone" = "panel", from: "waiting" | "others" = "waiting") {
  render(
    <InboxEntryView entryId="req-1" allProjects={false} from={from} row={null} form={form} onBack={vi.fn()} onChanged={vi.fn()} onTitle={vi.fn()} />,
  );
}

const classes = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);

beforeEach(() => {
  state.thread = threadOf();
  state.inboxEntry = undefined;
  state.threadProps = null;
  state.phone = false;
});
afterEach(() => cleanup());

describe("pictures inside the Inbox are capped", () => {
  it("a picture in the entry's body: at most 480 tall and the column's width", async () => {
    mount();
    const body = await screen.findByRole("button", { name: "Open Body shot" });
    expect(classes(body)).toEqual(expect.arrayContaining(["max-h-[480px]", "max-w-full", "w-auto", "h-auto"]));
  });

  it("a picture in the entry's conversation: a 320 by 240 thumbnail, which still opens the viewer", async () => {
    mount();
    const reply = await screen.findByRole("button", { name: "Open Reply shot" });
    expect(classes(reply)).toEqual(expect.arrayContaining(["max-h-[240px]", "max-w-[min(100%,320px)]", "w-auto", "h-auto"]));
    expect(classes(reply)).not.toContain("max-h-[480px]");
  });

  it("the same on the phone's page", async () => {
    state.phone = true;
    mount("page");
    expect(classes(await screen.findByRole("button", { name: "Open Body shot" }))).toContain("max-h-[480px]");
    expect(classes(await screen.findByRole("button", { name: "Open Reply shot" }))).toContain("max-h-[240px]");
  });
});

describe("the control: a picture in an ordinary chat", () => {
  it("is drawn as before, with no cap", async () => {
    render(<MarkdownText text="![Chat shot](https://example.test/chat.png)" />);
    const picture = await screen.findByRole("button", { name: "Open Chat shot" });
    expect(classes(picture)).toEqual(["cursor-zoom-in"]);
  });
});

describe("the entry sits flat on the surface, with no card frame or phone inset", () => {
  it("the view asks the Thread for the entry's column without vertical centring", async () => {
    mount();
    await screen.findByTestId("inbox-entry-card");
    expect(state.threadProps?.entrySheet).toBe(true);
    expect(state.threadProps?.centerOnEmpty).toBeUndefined();
  });

  it("left-aligns on the desktop page and centres in the modal, with no card frame", async () => {
    mount("page");
    const pageCard = await screen.findByTestId("inbox-entry-card");
    expect(pageCard).toHaveAttribute("data-align", "left");
    expect(classes(pageCard)).not.toContain("mx-auto");
    expect(classes(pageCard)).not.toContain("bg-card");
    expect(classes(pageCard)).not.toContain("shadow-surface");
    expect(classes(pageCard)).not.toContain("rounded-2xl");
    expect(state.threadProps?.entryAlign).toBe("left");
    cleanup();

    mount("panel");
    const panelCard = await screen.findByTestId("inbox-entry-card");
    expect(panelCard).toHaveAttribute("data-align", "center");
    expect(classes(panelCard)).toContain("mx-auto");
    expect(classes(panelCard)).not.toContain("bg-card");
    expect(classes(panelCard)).not.toContain("shadow-surface");
    expect(state.threadProps?.entryAlign).toBe("center");
  });

  it("drops the phone -mx-[10px] inset with and without a conversation", async () => {
    state.phone = true;
    mount("page");
    const before = await screen.findByTestId("inbox-entry-card");
    expect(classes(before)).not.toContain("bg-card");
    expect(classes(screen.getByTestId("inbox-entry-leading"))).toContain("pb-4");
    expect(classes(before.parentElement)).not.toContain("-mx-[10px]");
    cleanup();

    state.thread = threadOf({ messages: [REPLY] });
    mount("page");
    await waitFor(() => expect((state.inboxEntry?.messages ?? []).length).toBe(1));
    const card = screen.getByTestId("inbox-entry-card");
    expect(classes(card.parentElement)).not.toContain("-mx-[10px]");
  });

  it("on the desktop with a conversation, the entry stays flat in the thread's column", async () => {
    state.thread = threadOf({ messages: [REPLY] });
    mount();
    await waitFor(() => expect((state.inboxEntry?.messages ?? []).length).toBe(1));
    expect(classes(screen.getByTestId("inbox-entry-card").parentElement)).not.toContain("-mx-[10px]");
  });
});
