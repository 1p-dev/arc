/** @vitest-environment jsdom */

/**
 * An Inbox entry and its reply box sit flat in one column (21 Dec 2026 rework):
 * - no card container (`rounded-2xl bg-card shadow-surface` dropped) and no vertical centring (`justify-start`);
 * - the scroll area (`flex-1 min-h-0`) ends above the `shrink-0` composer area so the composer never overlaps content;
 * - the reply box is a plain field (`rounded-xl border border-border bg-background shadow-none`) in the entry's column
 *   (centred `max-w-[752px]` in the modal, left-aligned `pl-10 pr-6 max-w-[784px]` on the page), even when preview tabs
 *   set `overrideHidden` behind the Inbox modal;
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
import { SIDEBAR_COLLAPSE_DEFAULT_VALUE } from "@/contexts/SidebarCollapseContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import type { EntryCard } from "@/lib/inbox/inbox-entry-thread";

const sidebarState = vi.hoisted(() => ({ overrideHidden: false, phone: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => sidebarState.phone }));
vi.mock("@/contexts/SidebarCollapseContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/SidebarCollapseContext")>();
  return {
    ...actual,
    useSidebarCollapse: () => ({ ...actual.SIDEBAR_COLLAPSE_DEFAULT_VALUE, overrideHidden: sidebarState.overrideHidden }),
  };
});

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

function Card({ align = "center" }: { align?: "left" | "center" }) {
  return (
    <InboxEntryCard
      card={CARD}
      who={{ name: "Mai", avatar: { id: "main", name: "Mai", identity: { avatarUrl: "https://example.test/mai.png" } }, project: "" }}
      marks={{}}
      times={{ asked: "" }}
      canDismiss={false}
      canMarkUnread={false}
      onDismiss={() => {}}
      onMarkUnread={() => {}}
      align={align}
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

async function mount(messages: ThreadMessageLike[], inEntry: boolean, entryAlign: "left" | "center" = "center") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const entryProps = inEntry
    ? {
        emptyNotice: (
          <InboxEntryLeading conversation="none" messages={0} align={entryAlign}>
            <Card align={entryAlign} />
          </InboxEntryLeading>
        ),
        leading: (
          <InboxEntryLeading conversation="open" messages={messages.length} align={entryAlign}>
            <Card align={entryAlign} />
          </InboxEntryLeading>
        ),
        entrySheet: true,
        entryAlign,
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
  sidebarState.overrideHidden = SIDEBAR_COLLAPSE_DEFAULT_VALUE.overrideHidden;
  sidebarState.phone = false;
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
  it("sit flat from the top with a plain hairline reply box in the same column, never overlapping the scroll area", async () => {
    await mount(NO_MESSAGES, true, "center");

    const card = screen.getByTestId("inbox-entry-card");
    expect(classes(card)).toContain("max-w-[720px]");
    expect(classes(card)).not.toContain("bg-card");
    expect(classes(card)).not.toContain("shadow-surface");
    expect(classes(card)).not.toContain("rounded-2xl");

    // Top-aligned, not vertically centred, with the scroll viewport ending above a shrink-0 composer area.
    const dropzone = document.querySelector<HTMLElement>(".dropzone-mesh");
    expect(classes(dropzone)).toContain("justify-start");
    expect(classes(dropzone)).not.toContain("justify-center");
    const transcriptRegion = document.querySelector<HTMLElement>("[data-chat-transcript-region]");
    expect(classes(transcriptRegion)).toEqual(expect.arrayContaining(["flex-1", "min-h-0"]));
    const viewport = transcriptRegion?.querySelector<HTMLElement>(".overflow-y-auto");
    expect(viewport).not.toBeNull();
    expect(viewport?.style.flexGrow).toBe("1");
    expect(classes(screen.getByTestId("inbox-entry-leading"))).toEqual(expect.arrayContaining(["shrink-0", "pb-4"]));
    const composerArea = document.querySelector<HTMLElement>("[data-thread-composer-area]");
    expect(classes(composerArea)).toContain("shrink-0");

    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["rounded-xl", "border", "border-border", "bg-background", "shadow-none", "relative", "z-[60]"]));
    expect(classes(root)).not.toContain("bg-transparent");
    expect(classes(root)).not.toContain("bg-card");
    expect(classes(root)).not.toContain("shadow-surface");
    expect(classes(root)).not.toContain("shadow-raised");
    expect(classes(root)).not.toContain("rounded-[40px]");
    expect(classes(column(root))).toEqual(expect.arrayContaining(["px-4", "max-w-[752px]", "mx-auto"]));
    expect(classes(column(root))).not.toContain("max-w-[795px]");
    const ribbon = document.querySelector<HTMLElement>('[data-thread-ribbon-band="thread-bottom"]');
    expect(classes(ribbon)).toContain("z-0");
  });

  it("uses a solid bg-background bar above the phone working animation on mobile", async () => {
    sidebarState.phone = true;
    await mount(NO_MESSAGES, true, "center");

    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["composer-root", "bg-background", "border-t", "border-border"]));
    expect(classes(root)).not.toContain("bg-transparent");
    expect(classes(root)).not.toContain("bg-card");
    expect(classes(column(root))).toEqual(expect.arrayContaining(["relative", "z-30", "px-0", "w-full"]));
    const ribbon = document.querySelector<HTMLElement>('[data-thread-ribbon-band="above-composer"]');
    expect(ribbon).not.toBeNull();
    expect(classes(ribbon)).toContain("z-0");
  });

  it("keeps the entry and composer left-aligned on the desktop page", async () => {
    await mount(NO_MESSAGES, true, "left");

    const card = screen.getByTestId("inbox-entry-card");
    expect(classes(card)).toContain("max-w-[720px]");
    expect(classes(card)).not.toContain("mx-auto");

    const root = box();
    expect(classes(column(root))).toEqual(expect.arrayContaining(["pl-10", "pr-6", "max-w-[784px]"]));
    expect(classes(column(root))).not.toContain("mx-auto");
  });

  it("keeps the composer in the entry column even when preview tabs hide the sidebar behind the modal", async () => {
    sidebarState.overrideHidden = true;
    await mount(NO_MESSAGES, true, "center");

    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["rounded-xl", "border-border", "bg-background", "shadow-none"]));
    expect(classes(root)).not.toContain("bg-transparent");
    expect(classes(root)).not.toContain("border-t");
    expect(classes(column(root))).toEqual(expect.arrayContaining(["px-4", "max-w-[752px]", "mx-auto"]));
    expect(classes(column(root))).not.toContain("px-0");
  });
});

describe("an Inbox entry and its reply box, once there is a conversation", () => {
  it("keeps both flat and aligned in the same column, with the conversation outside the entry", async () => {
    await mount(ONE_REPLY, true, "center");

    const card = screen.getByTestId("inbox-entry-card");
    expect(classes(card)).not.toContain("bg-card");
    expect(classes(card)).not.toContain("shadow-surface");
    // The conversation is never inside the entry section.
    expect(card.closest("[data-message-id]")).toBeNull();

    const root = box();
    expect(classes(root)).toEqual(expect.arrayContaining(["rounded-xl", "border", "border-border", "bg-background", "shadow-none"]));
    expect(classes(root)).not.toContain("bg-transparent");
    expect(classes(root)).not.toContain("rounded-t-none");
    expect(classes(root)).not.toContain("rounded-[40px]");
    expect(classes(column(root))).toContain("max-w-[752px]");
  });

  it("keeps the avatars inside the entry's column, where a chat of the same width hangs them outside it", async () => {
    await mount(ONE_REPLY, true, "center");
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
