/** @vitest-environment jsdom */
// The chat's controls beside the input (Frank, 2026-11-13; private-repo/1p/tasks/chat-controls-strip-beside-the-input.md):
// the real Thread, given controls, stands them in a strip just outside the input's right edge where the thread is wide
// enough for one beside the centred input, and folds them into one ⋮ above the input's right corner where it is not (a
// phone, the chat beside tabs, a narrow window), keeping the pills' room at the transcript's end while folded. The
// layout itself is measured in a browser (ui/e2e/chat-controls-strip.spec.ts, ui/e2e/mobile-chat-controls-fold.spec.ts);
// these pin the structure it rests on, and the copies of the composer's column it is laid over.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import {
  CHAT_STRIP_MIN_THREAD_PX,
  COMPOSER_COLUMN_MAX_PX,
  COMPOSER_FOOT,
  useChatControlsPlacement,
} from "@/components/assistant-ui/thread/chat-controls-placement";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

const surface = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => surface.mobile }));

const src = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(src, rel), "utf8");

const AT = new Date(Date.now() - 5 * 60_000);
const MESSAGES: ThreadMessageLike[] = [
  { id: "u1", role: "user", content: [{ type: "text", text: "Is the studio open on Thursday?" }], createdAt: AT },
  {
    id: "a1",
    role: "assistant",
    content: [{ type: "text", text: "No, the shop is closed on Thursday for kiln maintenance." }],
    createdAt: AT,
    status: { type: "complete", reason: "stop" },
  },
];

function Chat({ children }: { children: ReactNode }) {
  const runtime = useExternalStoreRuntime({
    messages: MESSAGES,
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

/** Stands in for ChatHeaderControls: says which form the dock gave it. */
function Controls() {
  return <div data-testid="controls">{useChatControlsPlacement()}</div>;
}

function renderThread({ squeezed = false, readOnly = false, topLeft }: { squeezed?: boolean; readOnly?: boolean; topLeft?: ReactNode } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <VoiceSettingsProvider>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <Chat>
                    <Thread
                      compact={surface.mobile}
                      squeezed={squeezed}
                      readOnly={readOnly}
                      topLeft={topLeft}
                      chatControls={<Controls />}
                      placeholder="Write to Mai..."
                    />
                  </Chat>
                </ChatModelProvider>
              </SessionProvider>
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </VoiceSettingsProvider>
    </QueryClientProvider>,
  );
}

/** The thread's composer area as `width` px wide (jsdom lays nothing out). */
function threadWidth(width: number) {
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-thread-composer-area")) return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 120, width, height: 120, toJSON: () => ({}) } as DOMRect;
    return real.call(this);
  });
}

function dock(): HTMLElement {
  const el = document.querySelector<HTMLElement>("[data-chat-controls-dock]");
  if (!el) throw new Error("no dock");
  return el;
}

/** The transcript's scroll viewport: the region's scrolling child. */
function viewport(): HTMLElement {
  const region = document.querySelector("[data-chat-transcript-region]");
  const el = region?.querySelector<HTMLElement>(".overflow-y-auto, .scrollbar-thin");
  if (!el) throw new Error("no thread viewport");
  return el;
}

beforeEach(() => {
  // jsdom draws no canvas; the working animation behind the composer copes with a missing context.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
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
  surface.mobile = false;
});

describe("the chat's controls beside the input", () => {
  it("stand in a strip on a wide desktop thread, laid over the composer's column with their foot on the input's foot", async () => {
    threadWidth(1168);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
    const el = dock();
    expect(el).toHaveAttribute("data-chat-controls-dock", "strip");
    // The composer's own centred column, so the strip's inner edge is the input's right edge.
    expect(el).toHaveClass("absolute", "inset-x-0", "px-3", "w-full", "max-w-[795px]", "mx-auto", "pointer-events-none");
    // Its foot on the input's foot: composer.tsx's bottom padding (jsdom drops a value with env(), so read the source).
    expect(read("components/assistant-ui/thread/ChatControlsDock.tsx")).toContain(
      "style={strip ? { bottom: readOnly ? READ_ONLY_NOTE_FOOT : COMPOSER_FOOT } : undefined}",
    );
    // Just outside that edge: 8px out, its foot on the column's foot.
    const strip = screen.getByTestId("controls").parentElement;
    expect(strip).toHaveClass("absolute", "bottom-0", "left-full", "ml-2");
    // In the composer's area, after the composer, and never inside it.
    const area = el.closest("[data-thread-composer-area]");
    expect(area).not.toBeNull();
    const composer = document.querySelector(".composer-root");
    expect(composer?.contains(el)).toBe(false);
    expect(composer?.compareDocumentPosition(el)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it(`fold into one ⋮ on a thread narrower than ${CHAT_STRIP_MIN_THREAD_PX}px, and stand in the strip from it`, async () => {
    threadWidth(CHAT_STRIP_MIN_THREAD_PX - 1);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("fold");
    cleanup();
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    threadWidth(CHAT_STRIP_MIN_THREAD_PX);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
  });

  it("fold above the input's right corner, in the pills' room, 12px in from the input's edge", async () => {
    threadWidth(752);
    renderThread();
    await screen.findByTestId("controls");
    const el = dock();
    expect(el).toHaveAttribute("data-chat-controls-dock", "fold");
    // Where ThreadNavigationPills stand: above the composer area, 8px clear.
    expect(el).toHaveClass("absolute", "inset-x-0", "bottom-full", "mb-2", "max-w-[795px]", "mx-auto", "px-3");
    expect(el.style.bottom).toBe("");
    expect(screen.getByTestId("controls").parentElement?.parentElement).toHaveClass("flex", "justify-end", "pr-3");
  });

  it("keep the pills' room at the transcript's end while folded on a desktop, and none beside the strip", async () => {
    threadWidth(752);
    renderThread();
    await screen.findByTestId("controls");
    expect(viewport().className).toMatch(/\bpb-12\b/);
    cleanup();
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    threadWidth(1168);
    renderThread();
    await screen.findByTestId("controls");
    expect(viewport().className).not.toMatch(/\bpb-12\b/);
  });

  it("fold on a phone, where the input runs edge to edge, whatever the width", async () => {
    surface.mobile = true;
    threadWidth(1200);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("fold");
    expect(dock()).toHaveClass("px-0", "w-full", "bottom-full", "mb-2");
    expect(dock()).not.toHaveClass("max-w-[795px]");
    expect(viewport().className).toMatch(/\bpb-12\b/);
  });

  it("fold in the narrow chat beside tabs, whatever its width", async () => {
    threadWidth(1200);
    renderThread({ squeezed: true });
    expect((await screen.findByTestId("controls")).textContent).toBe("fold");
  });

  it("stand beside a read-only chat's note, its foot on the note's line", async () => {
    threadWidth(1168);
    renderThread({ readOnly: true });
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
    expect(dock()).toHaveClass("px-3", "w-full", "max-w-[795px]", "mx-auto");
    expect(dock().style.bottom).toBe("0.75rem");
    // The note it stands beside: the same centred column, its one line over a pb-3.
    const note = screen.getByRole("note");
    expect(note).toHaveClass("mx-auto", "w-full", "max-w-[795px]", "px-3", "pb-3", "text-xs");
    // Folded, over the note's right edge, with no extra inset.
    cleanup();
    vi.restoreAllMocks();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    threadWidth(600);
    renderThread({ readOnly: true });
    expect((await screen.findByTestId("controls")).textContent).toBe("fold");
    expect(screen.getByTestId("controls").parentElement?.parentElement).not.toHaveClass("pr-3");
  });

  it("leave the conversation's top left to what its slot is given, and nothing at all when it is given nothing", async () => {
    threadWidth(1168);
    renderThread();
    await screen.findByTestId("controls");
    expect(document.querySelector("[data-thread-top-left]")).toBeNull();
    cleanup();
    renderThread({ topLeft: <div data-testid="live-call">Live call</div> });
    const corner = (await screen.findByTestId("live-call")).closest("[data-thread-top-left]");
    expect(corner).not.toBeNull();
    expect(corner?.contains(screen.getByTestId("controls"))).toBe(false);
  });
});

// The dock is laid over the composer's column and must stay its copy: the composer is not changed for it (Frank,
// 2026-11-13: "dont move ... any of the buttons in the chat-input").
describe("the dock's copies of the composer's column", () => {
  it("are composer.tsx's own: the centred 795px column, its 12px inset, its foot, and its rule for running edge to edge", () => {
    const composer = read("components/assistant-ui/thread/composer.tsx");
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(composer).toContain(`"px-3 w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] mx-auto"`);
    expect(composer).toContain(`\`${COMPOSER_FOOT}\``);
    expect(composer).toContain("const flat = sidebarHidden || squeezed || isMobile || (inSidekickPanel && !!started);");
    expect(thread).toContain(
      `const composerColumnClass = composerFlat ? "px-0 w-full" : compact ? "px-1 w-full" : "px-3 w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] mx-auto";`,
    );
    expect(thread).toContain("const composerFlat = sidebarHidden || !!squeezed || isMobile || (sidekickPanel && messageCount > 0);");
    // The read-only note's column, which the dock takes in a read-only chat.
    expect(thread).toContain(`"mx-auto w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] px-3 pb-3 text-center text-xs text-muted-foreground"`);
  });

  it("put the line at 875px: the column plus, on each side, the strip and its gap less the input's inset, and 12px clear", () => {
    expect(CHAT_STRIP_MIN_THREAD_PX).toBe(795 + 2 * (8 + 32 - 12 + 12));
    expect(CHAT_STRIP_MIN_THREAD_PX).toBe(875);
  });
});
