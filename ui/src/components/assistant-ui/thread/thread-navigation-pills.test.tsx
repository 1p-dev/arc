/** @vitest-environment jsdom */
/**
 * The thread's jump pills, "Start of reply" and "Scroll to end" (ThreadNavigationPills in Thread.tsx), in the real
 * Thread. jsdom lays nothing out, so the test gives the viewport and the reply the geometry Chrome would, then fires
 * the scroll the pills listen to.
 *
 * - They come and go by transform and opacity only, never by their size, padding or border (private-repo/1p/plans/panels/ B7):
 *   the shown and hidden states differ in nothing else, and only those two properties transition.
 * - Under reduced motion only the opacity changes: a hidden pill keeps its shown scale and place.
 * - They hide while the sidebar's chat navigation is pending. They sit outside the transcript region the pending
 *   rule hides, and "Scroll to end" stayed on the blank surface while the next chat loaded (measured live,
 *   2026-10-13).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

const AT = new Date(Date.now() - 5 * 60_000);
const MESSAGES: ThreadMessageLike[] = [
  { id: "u1", role: "user", content: [{ type: "text", text: "Tell me the whole story." }], createdAt: AT },
  {
    id: "a1",
    role: "assistant",
    content: [{ type: "text", text: "Once upon a time." }],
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

function renderThread() {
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
                    <Thread placeholder="Write to Mai..." />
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

/** jsdom 20 has no DOMRect constructor: the rect as `getBoundingClientRect` returns it. */
const rect = (top: number, height: number): DOMRect =>
  ({ x: 0, y: top, left: 0, top, width: 720, height, right: 720, bottom: top + height, toJSON: () => ({}) }) as DOMRect;

/**
 * The viewport 600 px tall over 3,000 px of thread, scrolled to `scrollTop`, and the reply 1,500 px tall from `replyTop`
 * on screen; then the scroll event the pills read the geometry on.
 */
function layOut(scrollTop: number, replyTop: number) {
  const viewport = document.querySelector<HTMLElement>("[data-thread-spacer]")?.parentElement;
  const reply = document.querySelector<HTMLElement>('[data-message-id="a1"]');
  if (!viewport || !reply) throw new Error("no thread");
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 3000 });
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 });
  Object.defineProperty(viewport, "scrollTop", { configurable: true, writable: true, value: scrollTop });
  viewport.getBoundingClientRect = () => rect(0, 600);
  reply.getBoundingClientRect = () => rect(replyTop, 1500);
  fireEvent.scroll(viewport);
}

const pills = () => document.querySelector<HTMLElement>("[data-thread-navigation-pills]");
const startOfReply = () => screen.getByText("Start of reply").closest("button") as HTMLButtonElement;
const toEnd = () => screen.getByText("Scroll to end").closest("button") as HTMLButtonElement;
const tokens = (element: Element) => new Set(element.className.split(/\s+/).filter(Boolean));

/** What a class may change between a pill's shown and hidden states: its transform, its opacity, and its presses. */
const MOTION_ONLY = /^(motion-reduce:)?(-?scale-|-?translate-[xy]-|opacity-|pointer-events-)/;

beforeEach(() => {
  // jsdom draws no canvas; the working animation behind the composer (CubeSwarm) copes with a missing context.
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
});

describe("the thread's jump pills", () => {
  it("show by geometry: both while the reader is part-way up a long reply, side by side", async () => {
    renderThread();
    await screen.findByText("Once upon a time.");
    act(() => layOut(1000, -200));
    expect(startOfReply()).toHaveAttribute("aria-hidden", "false");
    expect(toEnd()).toHaveAttribute("aria-hidden", "false");
    // One grid cell at the centre holds both, so neither box moves when the other comes or goes; side by side, each
    // moves by half its own width and 4 px, a transform, never a margin or a gap.
    expect(pills()).toHaveClass("grid", "justify-items-center");
    for (const button of [startOfReply(), toEnd()]) expect(button).toHaveClass("col-start-1", "row-start-1");
    expect(startOfReply()).toHaveClass("-translate-x-[calc(50%_+_4px)]");
    expect(toEnd()).toHaveClass("translate-x-[calc(50%_+_4px)]");
    expect(pills()?.className).not.toMatch(/\bgap-/);

    // At the end the jump pill goes and "Start of reply" stands alone, at the centre.
    act(() => layOut(2400, -1000));
    expect(toEnd()).toHaveAttribute("aria-hidden", "true");
    expect(startOfReply()).toHaveAttribute("aria-hidden", "false");
    expect(startOfReply().className).not.toMatch(/translate-x-/);
  });

  it("come and go by transform and opacity only, never by size, padding or border (private-repo/1p/plans/panels/ B7)", async () => {
    renderThread();
    await screen.findByText("Once upon a time.");
    act(() => layOut(2400, 2400));
    const hidden = [tokens(startOfReply()), tokens(toEnd())];
    act(() => layOut(1000, -200));
    const shown = [tokens(startOfReply()), tokens(toEnd())];
    for (const [i, button] of [startOfReply(), toEnd()].entries()) {
      const changed = [...hidden[i]].filter((t) => !shown[i].has(t)).concat([...shown[i]].filter((t) => !hidden[i].has(t)));
      expect(changed.length).toBeGreaterThan(0);
      for (const token of changed) expect(token, `${button.textContent}: ${token}`).toMatch(MOTION_ONLY);
      // Only transform and opacity transition, and a box never collapses to nothing.
      expect([...shown[i]].filter((t) => t.startsWith("transition-"))).toEqual(["transition-[transform,opacity]"]);
      expect(button.className).not.toMatch(/\b(max-w-0|px-0|border-0|transition-all)\b/);
    }
    expect(pills()).toHaveClass("pointer-events-none");
  });

  it("only fade under reduced motion: a hidden pill keeps its shown scale and place", async () => {
    renderThread();
    await screen.findByText("Once upon a time.");
    act(() => layOut(2400, 2400));
    for (const button of [startOfReply(), toEnd()]) {
      expect(button).toHaveAttribute("aria-hidden", "true");
      // The overshoot is the transform's; reduced motion drops the transform's transition and its hidden pose.
      expect(button).toHaveClass("motion-reduce:transition-opacity", "motion-reduce:scale-100", "motion-reduce:translate-y-0");
      expect(button.className).toContain("[transition-timing-function:cubic-bezier(0.34,1.56,0.64,1),cubic-bezier(0.22,1,0.36,1)]");
    }
  });

  it("hide while the sidebar's chat navigation is pending, though they sit outside the transcript region", async () => {
    renderThread();
    await screen.findByText("Once upon a time.");
    expect(pills()?.closest("[data-chat-transcript-region]")).toBeNull();
    const css = readFileSync(path.resolve(__dirname, "../../../index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = css.match(/([^{}]*)\{([^{}]*)\}/g)?.find((block) =>
      block.includes('html[data-sidebar-chat-navigation-pending="true"] [data-thread-navigation-pills]'),
    );
    expect(rule).toBeDefined();
    expect(rule).toMatch(/visibility:\s*hidden/);
    expect(rule).toMatch(/opacity:\s*0/);
  });
});
