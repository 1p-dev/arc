/** @vitest-environment jsdom */

/**
 * An Inbox entry and its reply box as one width and one shape (Frank, 18 Dec 2026: "two floating containers really -
 * maybe at least same width?"; option C of the mockups). The real Thread and composer, mounted as the entry view mounts
 * them (`entrySheet`, the card as `emptyNotice` and in `leading`):
 * - before any reply the card and the box are one sheet: the card's bottom square, the box its foot with square top
 *   corners under a hairline, both in the card's column (`min(720, pane - 32)`);
 * - once there is a conversation they split: the card is its own card again (D-1217, the conversation never inside it)
 *   and the box is a card of the same column and the card's 16px corners;
 * - the avatars stay inside the column, even where a chat would hang them outside it (the panel);
 * - the control: the same Thread outside an entry keeps the chat's raised pill in its 795px column, and its avatars.
 */

import type { ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import { InboxEntryCard, InboxEntryLeading } from "@/components/inbox-unified/InboxEntryCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import type { EntryCard } from "@/lib/inbox/inbox-entry-thread";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const NO_MESSAGES: ThreadMessageLike[] = [];
const ONE_REPLY: ThreadMessageLike[] = [
  { id: "r1", role: "user", content: [{ type: "text", text: "Hold it until Monday, please." }], createdAt: new Date("2026-12-18T09:00:00Z") },
];

const CARD: EntryCard = {
  question: "Should couriers be ranked lower for declining jobs at launch?",
  oneLiner: "",
  description: "",
  body: { markdown: "Dex recommends no penalty at launch.", uiIds: [] },
  askedMs: null,
  updated: null,
  options: [],
  recommendation: "",
};

function Card({ joined }: { joined: boolean }) {
  return (
    <InboxEntryCard
      card={CARD}
      who={{ name: "Mai", avatarUrl: "https://example.test/mai.png", project: "" }}
      marks={{}}
      times={{ asked: "" }}
      canDismiss={false}
      canMarkUnread={false}
      onDismiss={() => {}}
      onMarkUnread={() => {}}
      joined={joined}
    />
  );
}

function Chat({ messages, children }: { messages: ThreadMessageLike[]; children: ReactNode }) {
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: false,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <AudioRecordingProvider onSendAudio={async () => {}} onSendAudioChunk={async () => {}}>
        {children}
      </AudioRecordingProvider>
    </AssistantRuntimeProvider>
  );
}

async function mount(messages: ThreadMessageLike[], inEntry: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const entryProps = inEntry
    ? {
        centerOnEmpty: true,
        emptyNotice: (
          <InboxEntryLeading conversation="none" messages={0} joined>
            <Card joined />
          </InboxEntryLeading>
        ),
        leading: (
          <InboxEntryLeading conversation="open" messages={messages.length}>
            <Card joined={false} />
          </InboxEntryLeading>
        ),
        entrySheet: true,
        openAtTop: true,
      }
    : {};
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceSettingsProvider>
          <TooltipProvider>
            <MemoryRouter>
              <ProjectProvider>
                <SessionProvider>
                  <ChatModelProvider agentId="planner">
                    <Chat messages={messages}>
                      <Thread placeholder="Ask Mai about this..." hideModelControls hideVoiceCall hideSpeakBack hideQuickActions {...entryProps} />
                    </Chat>
                  </ChatModelProvider>
                </SessionProvider>
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </VoiceSettingsProvider>
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

/** The composer's frame (the form the person types in) and the column it stands in. */
function box() {
  const root = document.querySelector<HTMLElement>("form.composer-root");
  expect(root).not.toBeNull();
  return root as HTMLElement;
}
const column = (root: HTMLElement) => root.closest<HTMLElement>(".relative.z-30");
const classes = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);

const originalScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTo");
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
beforeEach(() => {
  // jsdom has no scrollTo; the thread's viewport calls it from frame and observer callbacks.
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  // The panel's width: room enough that a chat hangs its avatars outside the 720 column.
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
});
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (originalScrollTo) Object.defineProperty(Element.prototype, "scrollTo", originalScrollTo);
  else delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
});

describe("an Inbox entry and its reply box, before any reply", () => {
  it("are one sheet: the card's bottom square, the box its foot under a hairline, both in the card's column", async () => {
    await mount(NO_MESSAGES, true);

    const card = screen.getByTestId("inbox-entry-card");
    expect(card).toHaveAttribute("data-joined");
    expect(classes(card)).toContain("rounded-b-none");
    // The card's column: the thread's 720 inside 16px each side, as the box's.
    expect(classes(screen.getByTestId("inbox-entry-leading"))).toContain("px-4");
    expect(classes(screen.getByTestId("inbox-entry-leading"))).not.toContain("pb-4");

    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["rounded-2xl", "rounded-t-none", "border-t-border", "shadow-surface"]));
    expect(classes(root)).not.toContain("rounded-[40px]");
    expect(classes(root)).not.toContain("shadow-raised");
    expect(classes(column(root))).toEqual(expect.arrayContaining(["px-4", "max-w-[752px]"]));
    expect(classes(column(root))).not.toContain("max-w-[795px]");
  });
});

describe("an Inbox entry and its reply box, once there is a conversation", () => {
  it("split: the card its own card again, the box a card of the same column and corners", async () => {
    await mount(ONE_REPLY, true);

    const card = screen.getByTestId("inbox-entry-card");
    expect(card).not.toHaveAttribute("data-joined");
    expect(classes(card)).not.toContain("rounded-b-none");
    // The conversation is never inside the card.
    expect(card.closest("[data-message-id]")).toBeNull();

    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["rounded-2xl", "shadow-surface"]));
    expect(classes(root)).not.toContain("rounded-t-none");
    expect(classes(root)).not.toContain("rounded-[40px]");
    expect(classes(column(root))).toContain("max-w-[752px]");
  });

  it("keeps the avatars inside the card's column, where a chat of the same width hangs them outside it", async () => {
    await mount(ONE_REPLY, true);
    expect(screen.getByText("Hold it until Monday, please.")).toBeInTheDocument();
    expect(document.querySelector('[class*="-mr-11"]')).toBeNull();
  });
});

describe("the control: the same Thread outside an entry", () => {
  it("keeps the chat's raised pill in its 795px column", async () => {
    await mount(NO_MESSAGES, false);
    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["rounded-[40px]", "shadow-raised"]));
    expect(classes(root)).not.toContain("rounded-2xl");
    expect(classes(column(root))).toContain("max-w-[795px]");
  });

  it("hangs the operator's avatar outside the column at the same width", async () => {
    await mount(ONE_REPLY, false);
    expect(screen.getByText("Hold it until Monday, please.")).toBeInTheDocument();
    expect(document.querySelector('[class*="-mr-11"]')).not.toBeNull();
  });
});
