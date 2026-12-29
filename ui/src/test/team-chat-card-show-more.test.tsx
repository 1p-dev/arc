/** @vitest-environment jsdom */

// A long teammate card shows three lines of its rendered markdown, two whole and
// the third fading out (operator, 2026-10-13; it was five), and a small
// "Show more" under them; a click opens the rest at once, exactly as the
// card drew it before (operator, 2026-10-02). A short card has no link. Only
// teammate cards fold: the agent's own long reply and the operator's own long
// message are drawn whole, as they always were.
//
// jsdom lays nothing out, so heights come from a stub: an element holding more
// than LONG_TEXT_CHARS characters of text is TALL_PX high, anything else
// SHORT_PX. The cut is three lines of the body's line height (about 72 px), so
// a tall body runs past it and a short one fits. The stub is blind to the clamp,
// which makes it fair for the agent's reply too: were that reply ever wrapped,
// it would fold here.
//
// Rendered through the real `UserMessage`, `AssistantMessage`,
// `TeamChatMessageCard` and markdown. Mocks follow `a2a-shared-chat-rows.test.tsx`
// and `assistant-message-steps-only-row.test.tsx`.

import type { ComponentType, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <span data-message-content />,
  },
  useMessage: () => testState.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) =>
    selector({ thread: { isRunning: false }, message: testState.message }),
}));

vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:main", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Mai" },
    { id: "general", name: "General" },
  ],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

// The overflow menu acts on the message runtime, which these rows do not have.
// The copy button stays real: it is what copies the card's text.
vi.mock("@/components/assistant-ui/thread/message-parts", async () => {
  const actual = await vi.importActual<typeof import("@/components/assistant-ui/thread/message-parts")>(
    "@/components/assistant-ui/thread/message-parts",
  );
  return {
    ...actual,
    MessageOverflowMenu: () => <button type="button">Message actions</button>,
  };
});

import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

const LONG_TEXT_CHARS = 200;
const TALL_PX = 640;
const SHORT_PX = 48;

/** Every kind of markdown the clamp has to cut through, with a link on each side of the cut. */
const LONG_MARKDOWN = [
  "## Findings",
  "",
  "Here is what I found in the [launch notes](https://example.com/notes).",
  "",
  "- The copy reads well",
  "- Two links are broken",
  "- The pricing table is out of date",
  "",
  "```ts",
  "const launch = { date: \"2026-10-09\", ready: false };",
  "```",
  "",
  "| Item | State |",
  "| --- | --- |",
  "| Copy | Done |",
  "| Links | Broken |",
  "",
  "![Launch chart](https://example.com/chart.png)",
  "",
  "The rest is in [the full report](https://example.com/report).",
].join("\n");

const SHORT_TEXT = "Done, the copy reads well.";

let heightOverride: ((element: HTMLElement) => number | undefined) | null = null;
const offsetHeightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
const resizeCallbacks = new Set<() => void>();
const OriginalResizeObserver = globalThis.ResizeObserver;

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      const forced = heightOverride?.(this);
      if (forced !== undefined) return forced;
      return (this.textContent ?? "").length > LONG_TEXT_CHARS ? TALL_PX : SHORT_PX;
    },
  });
  // A ResizeObserver this file can fire, standing in for a new width or a picture that loaded.
  globalThis.ResizeObserver = class {
    private readonly fire: () => void;
    constructor(callback: ResizeObserverCallback) {
      this.fire = () => callback([], this as unknown as ResizeObserver);
    }
    observe() {
      resizeCallbacks.add(this.fire);
    }
    unobserve() {
      resizeCallbacks.delete(this.fire);
    }
    disconnect() {
      resizeCallbacks.delete(this.fire);
    }
  } as unknown as typeof ResizeObserver;
});

afterAll(() => {
  if (offsetHeightDescriptor) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeightDescriptor);
  globalThis.ResizeObserver = OriginalResizeObserver;
});

beforeEach(() => {
  heightOverride = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

let seq = 0;

/** A teammate's message into this chat, as chat.history returns it, through the real converter. */
function teammateRow(text: string) {
  seq += 1;
  const [row] = convertToThreadMessages(
    mapRawChatMessages([
      {
        role: "user",
        content: text,
        // A distinct time per row: the open state is kept per card, across tests too.
        timestamp: Date.UTC(2026, 9, 2, 9, 0, seq),
        provenance: { kind: "inter_session", sourceSessionKey: "agent:general:main" },
        teamChat: {
          threadId: "thread-1",
          fromAgentId: "general",
          fromSessionKey: "agent:general:main",
          toAgentId: "main",
          toSessionKey: "agent:main:main",
          deliveryMode: "wake",
          direction: "incoming",
        },
        __playerOne: { seq },
      },
    ]),
  );
  return row as unknown as Record<string, unknown>;
}

function renderRow(message: Record<string, unknown>, Row: ComponentType = UserMessage) {
  testState.message = { isLast: false, status: { type: "complete", reason: "stop" }, ...message };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <Row />
    </MemoryRouter>,
  );
}

function body(container: HTMLElement): HTMLElement {
  const box = container.querySelector<HTMLElement>("[data-show-more]");
  expect(box).not.toBeNull();
  return box!;
}

describe("a long teammate card", () => {
  it("shows its first lines with Show more, and opens to the whole card at once", () => {
    const { container } = renderRow(teammateRow(LONG_MARKDOWN));

    // It is the teammate's card, under their name.
    expect(screen.getByRole("button", { name: "General" })).toBeInTheDocument();
    const box = body(container);
    const content = box.firstElementChild as HTMLElement;
    const drawn = content.innerHTML;
    expect(box).toHaveAttribute("data-show-more", "folded");
    expect(box.style.maxHeight).toMatch(/^\d+px$/);
    expect(Number.parseInt(box.style.maxHeight, 10)).toBeLessThan(TALL_PX);
    expect(box.className).toContain("overflow-clip");
    const toggle = screen.getByRole("button", { name: "Show more" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls", box.id);
    // At the end of the third line, not under the body: inside the clipped box,
    // at its bottom right, after an ellipsis, on the card's own opaque fill
    // (operator 2026-10-13: "put the show more at the end of the 3rd line").
    expect(box.contains(toggle)).toBe(true);
    expect(toggle.className).toContain("absolute");
    expect(toggle.className).toContain("bottom-0");
    expect(toggle.className).toContain("right-0");
    expect(toggle.className).toContain("bg-[color-mix(");
    expect(toggle.textContent).toBe("\u2026Show more");
    // No fade: the words are cut, not masked.
    expect(box.className).not.toContain("mask-image");
    // The whole markdown is rendered and stays in the DOM under the cut, so a
    // screen reader reaches all of it and nothing re-renders on opening.
    expect(screen.getByRole("heading", { name: "Findings" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(content.querySelector("pre")).not.toBeNull();
    expect(screen.getByRole("link", { name: "the full report" })).toBeInTheDocument();

    fireEvent.click(toggle);

    expect(box).toHaveAttribute("data-show-more", "expanded");
    expect(box.style.maxHeight).toBe("");
    expect(box.className).not.toContain("overflow-clip");
    expect(box.className).not.toContain("mask-image");
    // The same nodes, drawn the same: opening only lifts the limit.
    expect(box.firstElementChild).toBe(content);
    expect(content.innerHTML).toBe(drawn);
    const less = screen.getByRole("button", { name: "Show less" });
    expect(less).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(less);

    expect(box).toHaveAttribute("data-show-more", "folded");
    expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute("aria-expanded", "false");
  });

  it("opens and folds on a press anywhere on the card, but not on its links or buttons (operator 2026-10-13)", () => {
    const { container } = renderRow(teammateRow(LONG_MARKDOWN));
    const box = body(container);
    const card = container.querySelector<HTMLElement>("[data-team-chat-body]")!;
    expect(card.style.cursor).toBe("pointer");

    // A link inside the card is its own press.
    fireEvent.click(screen.getByRole("link", { name: "launch notes" }));
    expect(box).toHaveAttribute("data-show-more", "folded");
    // So is the copy button. jsdom has no clipboard, so give the press one.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn() } });
    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    expect(box).toHaveAttribute("data-show-more", "folded");

    // Anywhere else on the card, its padding included, opens it, and again folds it.
    fireEvent.click(card);
    expect(box).toHaveAttribute("data-show-more", "expanded");
    fireEvent.click(screen.getByRole("heading", { name: "Findings" }));
    expect(box).toHaveAttribute("data-show-more", "folded");
  });

  it("leaves a short card alone: a press on it does nothing and it has no pointer", () => {
    const { container } = renderRow(teammateRow(SHORT_TEXT));
    const card = container.querySelector<HTMLElement>("[data-team-chat-body]")!;
    expect(card.style.cursor).toBe("");
    fireEvent.click(card);
    expect(body(container)).toHaveAttribute("data-show-more", "fits");
  });

  it("copies the whole message while it is folded", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { container } = renderRow(teammateRow(LONG_MARKDOWN));
    expect(body(container)).toHaveAttribute("data-show-more", "folded");

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));

    expect(writeText).toHaveBeenCalledWith(LONG_MARKDOWN);
  });

  it("stays open when the thread re-renders and when the row remounts", () => {
    const row = teammateRow(LONG_MARKDOWN);
    const first = renderRow(row);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(body(first.container)).toHaveAttribute("data-show-more", "expanded");

    // A new message streams in: the thread hands the row a fresh object.
    testState.message = { ...testState.message, metadata: { ...(row.metadata as object) } };
    first.rerender(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );
    expect(body(first.container)).toHaveAttribute("data-show-more", "expanded");

    // The row is dropped and drawn again, as a moving message window does.
    first.unmount();
    const second = renderRow(row);
    expect(body(second.container)).toHaveAttribute("data-show-more", "expanded");
    expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument();
  });

  it("opens when keyboard focus moves to a link under the cut, and not for one above it", () => {
    const { container } = renderRow(teammateRow(LONG_MARKDOWN));
    const box = body(container);
    const above = screen.getByRole("link", { name: "launch notes" });
    const below = screen.getByRole("link", { name: "the full report" });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const bottom = this === box ? 220 : this === below ? 610 : 60;
      return { top: bottom - 20, bottom, left: 0, right: 300, width: 300, height: 20, x: 0, y: bottom - 20 } as DOMRect;
    });

    act(() => above.focus());
    expect(box).toHaveAttribute("data-show-more", "folded");

    act(() => below.focus());
    expect(box).toHaveAttribute("data-show-more", "expanded");
  });

  it("measures again when its width changes or a picture loads", () => {
    const { container } = renderRow(teammateRow(LONG_MARKDOWN));
    const box = body(container);
    expect(box).toHaveAttribute("data-show-more", "folded");

    // Wider: the same words now fit in three lines.
    heightOverride = (element) => (element.parentElement === box ? SHORT_PX : undefined);
    act(() => resizeCallbacks.forEach((fire) => fire()));
    expect(box).toHaveAttribute("data-show-more", "fits");
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).not.toBeInTheDocument();

    // A picture loads and pushes the body past the cut again.
    heightOverride = null;
    act(() => resizeCallbacks.forEach((fire) => fire()));
    expect(box).toHaveAttribute("data-show-more", "folded");
    expect(screen.getByRole("button", { name: "Show more" })).toBeInTheDocument();
  });
});

describe("where the cut falls", () => {
  it("does not fold a body that runs past three lines by a sliver, and folds one a whole line longer", () => {
    const { container } = renderRow(teammateRow(LONG_MARKDOWN));
    const box = body(container);
    const cut = Number.parseInt(box.style.maxHeight, 10);
    const line = cut / 3;

    // Three lines and the gaps between two paragraphs: "Show more" would reveal nothing.
    heightOverride = (element) => (element.parentElement === box ? cut + Math.floor(line / 4) : undefined);
    act(() => resizeCallbacks.forEach((fire) => fire()));
    expect(box).toHaveAttribute("data-show-more", "fits");

    heightOverride = (element) => (element.parentElement === box ? cut + Math.ceil(line) : undefined);
    act(() => resizeCallbacks.forEach((fire) => fire()));
    expect(box).toHaveAttribute("data-show-more", "folded");
  });
});

describe("cards and replies that do not fold", () => {
  it("a short teammate card has no Show more", () => {
    const { container } = renderRow(teammateRow(SHORT_TEXT));

    expect(screen.getByText(SHORT_TEXT)).toBeInTheDocument();
    expect(body(container)).toHaveAttribute("data-show-more", "fits");
    expect(body(container).style.maxHeight).toBe("");
    expect(body(container).className).not.toContain("overflow-clip");
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).not.toBeInTheDocument();
  });

  it("the agent's own long reply is drawn whole", () => {
    const [reply] = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "assistant",
          content: [{ type: "text", text: LONG_MARKDOWN }],
          model: "gpt-6-sol",
          provider: "openai",
          timestamp: Date.UTC(2026, 9, 2, 10, 0, 0),
          __playerOne: { seq: 900 },
        },
      ]),
    );

    const { container } = renderRow(reply as unknown as Record<string, unknown>, AssistantMessage);

    expect(screen.getByRole("heading", { name: "Findings" })).toBeInTheDocument();
    expect(container.querySelector("[data-show-more]")).toBeNull();
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).not.toBeInTheDocument();
  });

  it("the operator's own long message is drawn whole", () => {
    const [own] = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: LONG_MARKDOWN, timestamp: Date.UTC(2026, 9, 2, 10, 1, 0), __playerOne: { seq: 901 } },
      ]),
    );

    const { container } = renderRow(own as unknown as Record<string, unknown>);

    // The operator's bubble, its words drawn by the message primitive as always.
    expect(screen.getAllByText("Operator").length).toBeGreaterThan(0);
    expect(container.querySelector("[data-message-content]")).not.toBeNull();
    expect(container.querySelector("[data-show-more]")).toBeNull();
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).not.toBeInTheDocument();
  });
});
