/** @vitest-environment jsdom */
// Share and the Chat settings gear beside the input (Frank, 2026-11-13: "lets move the info and the 3 dots back to the
// top left bar, and leave this new control just for share and settings"; private-repo/1p/tasks/
// chat-controls-strip-beside-the-input.md): the real Thread, given the chat's controls in its top-left slot, lays a
// target for their strip just outside the input's right edge and says, through ChatControlsDockContext, whether the
// thread is wide enough for a strip beside the centred input (`strip`) or not (`menu`: a phone, the chat beside tabs, a
// narrow window, where Share and the gear are the ⋮'s items). The layout itself is measured in a browser
// (ui/e2e/chat-controls-strip.spec.ts, ui/e2e/mobile-chat-controls-menu.spec.ts); these pin the structure it rests
// on, and the copies of the composer's column it is laid over.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import {
  CHAT_DOCK_HEIGHT_VAR,
  CHAT_STRIP_MIN_THREAD_PX,
  COMPOSER_COLUMN_MAX_PX,
  COMPOSER_FOOT,
  useChatControlsDock,
} from "@/components/assistant-ui/thread/chat-controls-placement";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";
import { closeInbox, openInbox, resetInboxPanelForTests } from "@/lib/inbox/inbox-open";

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

/**
 * Stands in for ChatHeaderControls in the top-left slot: says where the dock puts Share and the gear, and portals a
 * stand-in for the strip into the dock's target, as the real controls do.
 */
function Controls() {
  const dock = useChatControlsDock();
  return (
    <div data-testid="controls">
      {dock?.placement ?? "no dock"}
      {dock?.target ? createPortal(<span data-testid="strip" />, dock.target) : null}
    </div>
  );
}

function renderThread({ squeezed = false, readOnly = false }: { squeezed?: boolean; readOnly?: boolean } = {}) {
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
                      topLeft={<Controls />}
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

/** The thread's composer area as `width` px wide (jsdom lays nothing out); `resize` changes it later. */
const area = { width: 0, input: 0 };
function threadWidth(width: number) {
  area.width = width;
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute("data-thread-composer-area")) {
      const w = area.width;
      return { x: 0, y: 0, left: 0, top: 0, right: w, bottom: 120, width: w, height: 120, toJSON: () => ({}) } as DOMRect;
    }
    if (area.input > 0 && this.classList.contains("composer-root")) {
      const h = area.input;
      return { x: 0, y: 0, left: 0, top: 0, right: 700, bottom: h, width: 700, height: h, toJSON: () => ({}) } as DOMRect;
    }
    return real.call(this);
  });
}

/** The observers watching the composer area (useRoomForChatStrip): told the area is now `width` px wide. */
const observers: Array<{ callback: ResizeObserverCallback; targets: Element[] }> = [];
function resize(width: number) {
  area.width = width;
  act(() => {
    for (const o of observers) {
      if (o.targets.some((el) => el.hasAttribute("data-thread-composer-area"))) o.callback([], {} as ResizeObserver);
    }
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
  observers.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
      constructor(callback: ResizeObserverCallback) {
        this.entry = { callback, targets: [] };
        observers.push(this.entry);
      }
      observe(el: Element) {
        this.entry.targets.push(el);
      }
      unobserve() {}
      disconnect() {
        this.entry.targets = [];
      }
    },
  );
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
  resetInboxPanelForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  surface.mobile = false;
});

/** Render again from nothing at another width. */
function again(width: number, options?: Parameters<typeof renderThread>[0]) {
  cleanup();
  vi.restoreAllMocks();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  threadWidth(width);
  return renderThread(options);
}

describe("Share and the gear beside the input", () => {
  it("stand in a strip on a wide desktop thread, laid over the composer's column centred on the input's height, the dock's foot on the input's foot", async () => {
    threadWidth(1168);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
    const el = dock();
    expect(el).toHaveAttribute("data-chat-controls-dock", "strip");
    // The composer's own centred column, so the strip's inner edge is the input's right edge.
    expect(el).toHaveClass("absolute", "inset-x-0", "z-30", "px-3", "w-full", "max-w-[795px]", "mx-auto", "pointer-events-none");
    expect(el).not.toHaveClass("hidden");
    // Its foot on the input's foot: composer.tsx's bottom padding (jsdom drops a value with env(), so read the source).
    expect(read("components/assistant-ui/thread/ChatControlsDock.tsx")).toContain(
      "style={{ bottom: readOnly ? READ_ONLY_NOTE_FOOT : COMPOSER_FOOT, height: `var(${CHAT_DOCK_HEIGHT_VAR}, 0px)` }}",
    );
    // Just outside that edge: 8px out, centred on the dock, which is as tall as the input. The controls' strip lands in it.
    const strip = screen.getByTestId("strip");
    expect(strip.parentElement).toHaveAttribute("data-chat-controls-dock-target");
    expect(strip.parentElement).toHaveClass("absolute", "top-1/2", "-translate-y-1/2", "left-full", "ml-2");
    expect(el.contains(strip)).toBe(true);
    // In the composer's area, after the composer, and never inside it.
    expect(el.closest("[data-thread-composer-area]")).not.toBeNull();
    const composer = document.querySelector(".composer-root");
    expect(composer?.contains(el)).toBe(false);
    expect(composer?.compareDocumentPosition(el)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("leave the controls themselves at the conversation's top left, only their strip going beside the input", async () => {
    threadWidth(1168);
    renderThread();
    const controls = await screen.findByTestId("controls");
    const corner = controls.closest("[data-thread-top-left]");
    expect(corner).not.toBeNull();
    expect(corner?.contains(screen.getByTestId("strip"))).toBe(false);
    // The thread keeps its clear band under the top-left pill, as before the strip.
    expect(viewport().className).toMatch(/\bpt-16\b/);
  });

  it(`go in the menu on a thread narrower than ${CHAT_STRIP_MIN_THREAD_PX}px, and stand in the strip from it`, async () => {
    threadWidth(CHAT_STRIP_MIN_THREAD_PX - 1);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("menu");
    again(CHAT_STRIP_MIN_THREAD_PX);
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
  });

  it("go in the menu under the line with the dock still mounted, unseen, and no room kept at the thread's end", async () => {
    threadWidth(752);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("menu");
    const el = dock();
    expect(el).toHaveAttribute("data-chat-controls-dock", "menu");
    expect(el).toHaveClass("hidden");
    // The target is there, so the gear the controls keep in it stays mounted for its modal.
    expect(screen.getByTestId("strip").parentElement).toHaveAttribute("data-chat-controls-dock-target");
    // Nothing stands above the input any more: the thread's end keeps no room for it.
    expect(viewport().className).not.toMatch(/\bpb-12\b/);
  });

  // The gear owns the Chat settings modal: were its place in the tree to change as a window or a sidebar crosses the
  // line, an open modal would be unmounted and drawn again.
  it("keep one target as the thread crosses the line either way, so what the controls put in it stays mounted", async () => {
    threadWidth(1168);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
    const strip = screen.getByTestId("strip");
    resize(752);
    expect(screen.getByTestId("controls").textContent).toBe("menu");
    expect(dock()).toHaveClass("hidden");
    expect(screen.getByTestId("strip")).toBe(strip);
    resize(1168);
    expect(screen.getByTestId("controls").textContent).toBe("strip");
    expect(dock()).not.toHaveClass("hidden");
    expect(screen.getByTestId("strip")).toBe(strip);
  });

  it("go in the menu on a phone, where the input runs edge to edge, whatever the width", async () => {
    surface.mobile = true;
    threadWidth(1200);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("menu");
    expect(dock()).toHaveClass("px-0", "w-full", "hidden");
    expect(dock()).not.toHaveClass("max-w-[795px]");
  });

  it("keep the dock as tall as the input as it grows, so the centred strip stays centred on it", async () => {
    area.input = 88;
    threadWidth(1168);
    renderThread();
    await screen.findByTestId("controls");
    expect(dock().style.getPropertyValue(CHAT_DOCK_HEIGHT_VAR)).toBe("88px");
    // Three lines typed: the input's observer fires and the dock follows in the same step, with no render.
    area.input = 128;
    act(() => {
      for (const o of observers) if (o.targets.some((el) => el.classList.contains("composer-root"))) o.callback([], {} as ResizeObserver);
    });
    expect(dock().style.getPropertyValue(CHAT_DOCK_HEIGHT_VAR)).toBe("128px");
    area.input = 0;
  });

  it("go in the menu in the narrow chat beside tabs, whatever its width", async () => {
    threadWidth(1200);
    renderThread({ squeezed: true });
    expect((await screen.findByTestId("controls")).textContent).toBe("menu");
  });

  it("hides the gear dock while the Inbox modal is open and restores it on close, keeping the gear mounted", async () => {
    threadWidth(1168);
    renderThread();
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
    const strip = screen.getByTestId("strip");
    expect(dock()).not.toHaveClass("hidden");

    act(() => openInbox());
    expect(dock()).toHaveClass("hidden");
    expect(screen.getByTestId("strip")).toBe(strip);

    act(() => openInbox("req-1"));
    expect(dock()).toHaveClass("hidden");

    act(() => closeInbox());
    expect(dock()).not.toHaveClass("hidden");
    expect(screen.getByTestId("strip")).toBe(strip);
  });

  it("stand beside a read-only chat's note, centred on the note's line", async () => {
    threadWidth(1168);
    renderThread({ readOnly: true });
    expect((await screen.findByTestId("controls")).textContent).toBe("strip");
    expect(dock()).toHaveClass("px-3", "w-full", "max-w-[795px]", "mx-auto");
    expect(dock().style.bottom).toBe("0.75rem");
    // The note it stands beside: the same centred column, its one line over a pb-3.
    const note = screen.getByRole("note");
    expect(note).toHaveClass("mx-auto", "w-full", "max-w-[795px]", "px-3", "pb-3", "text-xs");
    again(600, { readOnly: true });
    expect((await screen.findByTestId("controls")).textContent).toBe("menu");
  });
});

// The dock is laid over the composer's column and must stay its copy: the composer is not changed for it (Frank,
// 2026-11-13: "dont move ... any of the buttons in the chat-input").
describe("the dock's copies of the composer's column", () => {
  it("are composer.tsx's own: the centred 795px column, its 12px inset, its foot, and its rule for running edge to edge", () => {
    const composer = read("components/assistant-ui/thread/composer.tsx");
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(composer).toContain(`"px-3 w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] mx-auto"`);
    expect(composer).toContain(`"${COMPOSER_FOOT}"`);
    expect(composer).toContain("const flat = sheet ? isMobile : sidebarHidden || squeezed || isMobile || (inSidekickPanel && !!started);");
    // An Inbox entry's reply box takes the entry's column in both, from the shared constants.
    expect(composer).toContain(`: sheet ? sheetColumnClass : "px-3 w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] mx-auto"`);
    expect(thread).toContain(
      `const composerColumnClass = composerFlat ? "px-0 w-full" : compact ? "px-1 w-full" : entrySheet ? entryColumnClass : "px-3 w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] mx-auto";`,
    );
    expect(thread).toContain("const composerFlat = entrySheet ? isMobile : sidebarHidden || !!squeezed || isMobile || (sidekickPanel && messageCount > 0);");
    // The read-only note's column, which the dock takes in a read-only chat.
    expect(thread).toContain(`"mx-auto w-full max-w-[${COMPOSER_COLUMN_MAX_PX}px] px-3 pb-3 text-center text-xs text-muted-foreground"`);
  });

  // The strip is one button wide whatever it holds, so the line for two buttons is the line it was for four.
  it("put the line at 875px: the column plus, on each side, the one-button strip and its gap less the input's inset, and 12px clear", () => {
    expect(CHAT_STRIP_MIN_THREAD_PX).toBe(795 + 2 * (8 + 32 - 12 + 12));
    expect(CHAT_STRIP_MIN_THREAD_PX).toBe(875);
  });
});
