/** @vitest-environment jsdom */
// The chat thread's clear bands on a phone (planning/ui-cards/DECISIONS.md 97, lane shell-phone). The layout itself is
// measured in a browser by ui/e2e/mobile-thread-bands.spec.ts; these pin the structure that layout rests on, fast:
//
// - the real Thread, given corner controls: on a phone they sit in a band of their own in flow above the transcript
//   (so the viewport starts under them), the band steps aside while the composer's field has focus and comes back
//   when it lets go, and the transcript keeps the pill row's room at its end; on the desktop the corners float as they
//   always have and nothing of the band is drawn;
// - the reply footer's model and usage: a line of pieces that each carry their own separator, so a piece the line
//   leaves out takes its "·" with it, in the order model, input, output, cached, calls; the model's name cut with an
//   ellipsis rather than left out, and the input in a column of its own, so both tooltips stay in reach;
// - `.fit-line` and `.footer-meta`, the CSS that leaves out what does not fit whole and keeps both triggers shown.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Thread from "@/components/assistant-ui/thread";
import { AssistantMessageFooterMetadata } from "@/components/assistant-ui/thread/AssistantMessageFooterMetadata";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { ProjectProvider } from "@/contexts/ProjectContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

const surface = vi.hoisted(() => ({ mobile: true }));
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
                    <Thread
                      compact={surface.mobile}
                      topLeft={<div data-testid="corner-controls">controls</div>}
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

beforeEach(() => {
  // jsdom draws no canvas; the composer's ribbons (FlowingRope) cope with a missing context.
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
  surface.mobile = true;
});

/** The transcript's scroll viewport: the region's scrolling child. */
function viewport(): HTMLElement {
  const region = document.querySelector("[data-chat-transcript-region]");
  const el = region?.querySelector<HTMLElement>(".overflow-y-auto, .scrollbar-thin");
  if (!el) throw new Error("no thread viewport");
  return el;
}

describe("the corner controls on a phone", () => {
  it("sit in a band of their own in flow above the transcript", async () => {
    renderThread();
    const controls = await screen.findByTestId("corner-controls");
    const band = controls.closest("[data-thread-corner-band]");
    expect(band, "the controls are in the band").not.toBeNull();
    expect(band?.className).not.toMatch(/\babsolute\b/);
    // In flow before the transcript region: the viewport starts under the band.
    const region = document.querySelector("[data-chat-transcript-region]");
    expect(band?.compareDocumentPosition(region as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(band?.parentElement).toBe(region?.parentElement);
  });

  it("step aside while the composer's field has focus, and come back when it lets go", async () => {
    renderThread();
    const band = (await screen.findByTestId("corner-controls")).closest("[data-thread-corner-band]") as HTMLElement;
    const field = document.querySelector<HTMLTextAreaElement>(".composer-root textarea");
    expect(field).not.toBeNull();
    expect(band.className).not.toMatch(/\bhidden\b/);
    await act(async () => {
      field?.focus();
    });
    expect(band.className).toMatch(/\bhidden\b/);
    // Still mounted, so the controls keep their state.
    expect(within(band).getByTestId("corner-controls")).toBeInTheDocument();
    await act(async () => {
      field?.blur();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(band.className).not.toMatch(/\bhidden\b/);
  });

  it("do not step aside for a press on one of the composer's buttons", async () => {
    renderThread();
    const band = (await screen.findByTestId("corner-controls")).closest("[data-thread-corner-band]") as HTMLElement;
    const button = document.querySelector<HTMLButtonElement>(".composer-root button");
    expect(button).not.toBeNull();
    fireEvent.focus(button as HTMLButtonElement);
    expect(band.className).not.toMatch(/\bhidden\b/);
  });

  it("leave the pill row's room at the transcript's end", async () => {
    renderThread();
    await screen.findByTestId("corner-controls");
    expect(viewport().className).toMatch(/\bpb-12\b/);
  });
});

describe("the corner controls on the desktop", () => {
  it("float over the thread's top corner as before, with no band", async () => {
    surface.mobile = false;
    renderThread();
    const controls = await screen.findByTestId("corner-controls");
    expect(document.querySelector("[data-thread-corner-band]")).toBeNull();
    expect(controls.parentElement?.className).toContain("absolute top-2 left-3");
    expect(viewport().className).not.toMatch(/\bpb-12\b/);
  });
});

describe("the pill row's room", () => {
  it("covers the pills' float and height with room to spare", () => {
    // ThreadNavigationPills: `bottom-full mb-2` above the composer, `py-1.5` around a `text-xs` (16 px) line, with a
    // 1 px border on "Start of reply". The phone's room (THREAD_PILL_ROOM_CLASS) must stay above 8 + 30 px.
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(thread).toContain('"pointer-events-none absolute inset-x-0 bottom-full mb-2 flex justify-center px-2 z-20"');
    expect(thread.match(/rounded-full border-border bg-background py-1\.5 text-xs/)).not.toBeNull();
    const room = thread.match(/const THREAD_PILL_ROOM_CLASS = "pb-(\d+)";/);
    expect(Number(room?.[1]) * 4).toBeGreaterThanOrEqual(8 + 6 + 16 + 6 + 2 + 8);
  });
});

describe("the reply footer's model and usage", () => {
  const usage = { input: 1_000, output: 600, cacheRead: 9_000, cacheWrite: 400, calls: 3 };
  const usageAccounting = {
    version: 1 as const,
    epoch: 0,
    sinceCompaction: { input: 2_000, output: 1_200, cacheRead: 18_000, cacheWrite: 800 },
  };

  function renderMeta(withUsage = true) {
    render(
      withUsage ? (
        <AssistantMessageFooterMetadata provider="anthropic" model="claude-opus-4-8" usage={usage} usageAccounting={usageAccounting} />
      ) : (
        <AssistantMessageFooterMetadata provider="anthropic" model="claude-opus-4-8" />
      ),
    );
    const meta = document.querySelector<HTMLElement>("[data-reply-footer-meta]");
    if (!meta) throw new Error("no footer meta");
    return meta;
  }

  it("is the footer line's three columns: the model, the input, and the rest as a line of whole pieces", () => {
    const meta = renderMeta();
    expect(meta.classList.contains("footer-meta")).toBe(true);
    const [model, chip] = [...meta.children] as HTMLElement[];
    expect(model.classList.contains("footer-meta-model")).toBe(true);
    // The usage spans the input's column and the rest's: the input piece on its own, then the rest as a fit-line.
    expect(chip).toBe(screen.getByLabelText(/token usage/i));
    expect(chip.classList.contains("footer-meta-usage")).toBe(true);
    const [input, rest] = [...chip.children] as HTMLElement[];
    expect(input.textContent).toBe("·1.4k in");
    expect(rest.classList.contains("fit-line")).toBe(true);
    expect(rest.classList.contains("fit-line-after")).toBe(true);
    expect(rest.textContent).toBe("·600 out·87% cached·3 calls");
  });

  it("cuts a long model name with an ellipsis rather than leaving it out", () => {
    renderMeta();
    const trigger = screen.getByLabelText(/model details/i);
    expect(trigger.className).toContain("truncate");
    expect(trigger.className).toContain("min-w-0");
    expect(trigger.tabIndex).toBe(0);
  });

  it("puts the gap after the model in its own margin, so a footer with no usage ends on the name", () => {
    expect(renderMeta(true).firstElementChild?.classList.contains("mr-1")).toBe(true);
    cleanup();
    const alone = renderMeta(false);
    expect(alone.children).toHaveLength(1);
    expect(alone.firstElementChild?.classList.contains("mr-1")).toBe(false);
  });

  it("gives every piece its own separator, in the order model, input, output, cached, calls", () => {
    const meta = renderMeta();
    const separators = [...meta.querySelectorAll('[aria-hidden="true"]')].filter((el) => el.textContent === "·");
    expect(separators).toHaveLength(5);
    const pieces = separators.map((dot) => {
      const piece = dot.parentElement as HTMLElement;
      // The separator leads its piece, and the piece holds nothing but it and its words.
      expect(piece.firstElementChild).toBe(dot);
      expect(piece.children).toHaveLength(2);
      return (piece.lastElementChild?.textContent ?? "").trim();
    });
    expect(pieces).toEqual(["opus 4.8", "1.4k in", "600 out", "87% cached", "3 calls"]);
  });

  it("draws no separator outside a piece", () => {
    const meta = renderMeta();
    for (const child of meta.children) expect(child.textContent?.trim().startsWith("·")).toBe(true);
    expect([...meta.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim())).toEqual([]);
  });
});

describe(".fit-line", () => {
  const css = read("index.css");
  const rule = (selector: string) => css.match(new RegExp(`${selector.replace(/[.:]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";

  it("wraps what does not fit to lines it clips away", () => {
    const line = rule(".fit-line");
    expect(line).toMatch(/flex-wrap:\s*wrap;/);
    expect(line).toMatch(/align-content:\s*flex-start;/);
    expect(line).toMatch(/overflow:\s*hidden;/);
    expect(line).toMatch(/min-width:\s*0;/);
  });

  it("holds the first line with a zero-width strut whose margin cancels the gap after it", () => {
    const line = rule(".fit-line");
    const strut = rule(".fit-line::before");
    expect(strut).toMatch(/width:\s*0;/);
    expect(strut).toMatch(/height:\s*100%;/);
    const gap = line.match(/column-gap:\s*([\d.]+rem);/)?.[1];
    expect(gap).toBeTruthy();
    expect(strut).toContain(`margin-right: -${gap};`);
  });

  it("keeps the gap before its first piece when it continues another line", () => {
    expect(rule(".fit-line-after::before")).toMatch(/margin-right:\s*0;/);
  });
});

describe(".footer-meta", () => {
  const css = read("index.css");
  const rule = (selector: string) => css.match(new RegExp(`${selector.replace(/[.:]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";

  it("gives the input a column of its whole width, the model what is left up to its whole name, the rest the remainder", () => {
    const meta = rule(".footer-meta");
    expect(meta).toMatch(/display:\s*grid;/);
    expect(meta).toMatch(/grid-template-columns:\s*minmax\(0, max-content\) max-content minmax\(0, 1fr\);/);
    expect(meta).toMatch(/overflow:\s*hidden;/);
    expect(meta).toMatch(/min-width:\s*0;/);
    // No column gap: an empty column costs nothing, the pieces carry their own.
    expect(meta).not.toMatch(/gap/);
  });

  it("puts the model in the first column and spreads the usage over the other two as a subgrid", () => {
    expect(rule(".footer-meta-model")).toMatch(/grid-column:\s*1;/);
    expect(rule(".footer-meta-model")).toMatch(/min-width:\s*0;/);
    const usageRule = rule(".footer-meta-usage");
    expect(usageRule).toMatch(/grid-column:\s*2 \/ span 2;/);
    expect(usageRule).toMatch(/grid-template-columns:\s*subgrid;/);
  });
});
