/** @vitest-environment jsdom */
// The chat thread's clear bands on a phone (private-repo/1p/plans/ui-cards/decisions/2026-oct/01-scope-and-standard.md 97, lane shell-phone). The layout itself is
// measured in a browser by ui/e2e/mobile-thread-bands.spec.ts; these pin the structure that layout rests on, fast:
//
// - the real Thread, given corner controls: on a phone inside the shell they stand in the floating lane's slot
//   (private-repo/1p/plans/ui-shell/ B48), so the thread draws no band of its own and they stay while the composer's field has
//   focus; outside the shell (no lane: the Bootstrap gate) they sit in a band of their own in flow above the
//   transcript (so the viewport starts under them), the band steps aside while the composer's field has focus and
//   comes back when it lets go; the transcript keeps the pill row's room at its end; on the desktop the corners float
//   as they always have, lane or not, and nothing of the band is drawn;
// - the reply footer's model and usage: a line of pieces that each carry their own separator, so a piece the line
//   leaves out takes its "·" with it, in the order model, input, output, cached, calls; the model's name cut with an
//   ellipsis rather than left out, and the input in a column of its own, so both tooltips stay in reach;
// - `.fit-line` and `.footer-meta`, the CSS that leaves out what does not fit whole and keeps both triggers shown.

import { readFileSync } from "node:fs";
import path from "node:path";
import { useState, type ReactNode } from "react";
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
import { SIDEBAR_HIDDEN_STORAGE_KEY, SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { PhoneLaneSlotContext } from "@/components/shell/phone-lane";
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

function Chat({ children, messages = MESSAGES }: { children: ReactNode; messages?: ThreadMessageLike[] }) {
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

/** Layout's phone lane, reduced to what Thread reads of it: the slot the chat's controls stand in (B48). */
function LaneShell({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <PhoneLaneSlotContext.Provider value={slot}>
      <div ref={setSlot} data-testid="lane-slot" />
      {children}
    </PhoneLaneSlotContext.Provider>
  );
}

const Bare = ({ children }: { children: ReactNode }) => <>{children}</>;

function renderThread(
  messages = MESSAGES,
  {
    sidebar = false,
    lane = false,
    squeezed = false,
    tabsSide,
  }: { sidebar?: boolean; lane?: boolean; squeezed?: boolean; tabsSide?: "left" | "right" } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The shell's sidebar state, when a test asks for it; otherwise the context's default (pinned).
  const Shell = sidebar ? SidebarCollapseProvider : Bare;
  // The phone's lane, when a test asks for it; otherwise none, as outside Layout.
  const Lane = lane ? LaneShell : Bare;
  return render(
    <Lane>
    <Shell>
    <QueryClientProvider client={queryClient}>
      <VoiceSettingsProvider>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <SessionProvider>
                <ChatModelProvider agentId="main">
                  <Chat messages={messages}>
                    <Thread
                      compact={surface.mobile}
                      squeezed={squeezed}
                      tabsSide={tabsSide}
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
    </QueryClientProvider>
    </Shell>
    </Lane>,
  );
}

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
  surface.mobile = true;
});

/** The transcript's scroll viewport: the region's scrolling child. */
function viewport(): HTMLElement {
  const region = document.querySelector("[data-chat-transcript-region]");
  const el = region?.querySelector<HTMLElement>(".overflow-y-auto, .scrollbar-thin");
  if (!el) throw new Error("no thread viewport");
  return el;
}

describe("the chat controls on a phone in the shell's lane (B48)", () => {
  it("stand in the lane's slot, and the thread draws no band of its own", async () => {
    renderThread(MESSAGES, { lane: true });
    const controls = await screen.findByTestId("corner-controls");
    expect(controls.closest("[data-testid=lane-slot]"), "the controls are in the lane").not.toBeNull();
    expect(controls.closest("[data-thread-top-left]")?.className).not.toMatch(/\babsolute\b/);
    expect(document.querySelector("[data-thread-corner-band]"), "no second row for them").toBeNull();
    // Nothing of the thread is laid out above its transcript region: the thread starts right under the lane.
    const region = document.querySelector("[data-chat-transcript-region]");
    expect(region?.previousElementSibling).toBeNull();
  });

  it("stay in the lane while the composer's field has focus", async () => {
    renderThread(MESSAGES, { lane: true });
    const controls = await screen.findByTestId("corner-controls");
    const field = document.querySelector<HTMLTextAreaElement>(".composer-root textarea");
    expect(field).not.toBeNull();
    await act(async () => {
      field?.focus();
    });
    expect(screen.getByTestId("corner-controls")).toBe(controls);
    for (let el: HTMLElement | null = controls; el; el = el.parentElement) expect(el.className).not.toMatch(/\bhidden\b/);
  });

  it("leave the pill row's room at the transcript's end", async () => {
    renderThread(MESSAGES, { lane: true });
    await screen.findByTestId("corner-controls");
    expect(viewport().className).toMatch(/\bpb-12\b/);
  });
});

describe("the corner controls on a phone outside the shell (no lane: the Bootstrap gate)", () => {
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
    // The floating row's 10px top inset, 16px in while the sidebar is pinned (the mock's .chat-controls, B34 and B32).
    expect(controls.parentElement?.className).toContain("absolute top-2.5 left-4");
    expect(viewport().className).not.toMatch(/\bpb-12\b/);
  });

  it("float as before with a lane in context: the lane is the phone's alone", async () => {
    surface.mobile = false;
    renderThread(MESSAGES, { lane: true });
    const controls = await screen.findByTestId("corner-controls");
    expect(controls.closest("[data-testid=lane-slot]")).toBeNull();
    expect(controls.parentElement?.className).toContain("absolute top-2.5 left-4");
  });

  it("stand right of the sidebar icon while the sidebar is hidden, and at the page's inset while it is pinned (B34)", async () => {
    surface.mobile = false;
    try {
      localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
      renderThread(MESSAGES, { sidebar: true });
      const hidden = (await screen.findByTestId("corner-controls")).parentElement!;
      // The mock's 50px: the icon 12px in and 30px wide, then an 8px gap.
      expect(hidden.className).toContain("absolute top-2.5 left-[50px]");
      expect(hidden.className).not.toMatch(/\bleft-4\b/);
      cleanup();

      localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
      renderThread(MESSAGES, { sidebar: true });
      const pinned = (await screen.findByTestId("corner-controls")).parentElement!;
      expect(pinned.className).toContain("absolute top-2.5 left-4");
      expect(pinned.className).not.toContain("left-[50px]");
    } finally {
      localStorage.removeItem(SIDEBAR_HIDDEN_STORAGE_KEY);
    }
  });
});

describe("the chat controls in the narrow chat beside tabs (private-repo/1p/plans/panels/ ruling 24)", () => {
  it("stand centred in a band of their own in flow, the tabs band's height, so the transcript starts under them", async () => {
    surface.mobile = false;
    renderThread(MESSAGES, { squeezed: true });
    const controls = await screen.findByTestId("corner-controls");
    const band = controls.closest("[data-thread-corner-band]");
    expect(band, "the controls are in the band").not.toBeNull();
    // As tall as the tabs band, the pages' header strip and its 1px border, so both sides line up.
    expect(band?.className).toContain("h-[calc(var(--subtab-height)+1px)]");
    expect(band?.className).toContain("justify-center");
    expect(band?.className).not.toMatch(/\babsolute\b/);
    expect(controls.parentElement?.className).not.toMatch(/\babsolute\b/);
    const region = document.querySelector("[data-chat-transcript-region]");
    expect(band?.compareDocumentPosition(region as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    // No floating clear band on top, and the pill row's room at the end (the 2026-10-13 shell live check, S6).
    expect(viewport().className).not.toMatch(/\bpt-16\b/);
    expect(viewport().className).toMatch(/\bpb-12\b/);
  });
});

describe("the narrow chat with the tabs on its left (the person's setting, 2026-11-18)", () => {
  it("keeps the corner's width clear on its right, where the bell and the tabs' toggle float over it", async () => {
    surface.mobile = false;
    renderThread(MESSAGES, { squeezed: true, tabsSide: "left" });
    const band = (await screen.findByTestId("corner-controls")).closest("[data-thread-corner-band]");
    expect(band?.className).toContain("pr-[calc(var(--shell-corner-w,44px)+8px)]");
    expect(band?.className).toContain("justify-center");
  });

  it("asks nothing of the right edge with the tabs on the right, where the corner is over the tabs' band", async () => {
    surface.mobile = false;
    renderThread(MESSAGES, { squeezed: true, tabsSide: "right" });
    const band = (await screen.findByTestId("corner-controls")).closest("[data-thread-corner-band]");
    expect(band?.className).not.toContain("--shell-corner-w");
  });
});

describe("the pill row's room", () => {
  it("covers the pills' float and height with room to spare", () => {
    // ThreadNavigationPills: `bottom-full mb-2` above the composer, `py-1.5` around a `text-xs` (16 px) line, with a
    // 1 px border on "Start of reply". The phone's room (THREAD_PILL_ROOM_CLASS) must stay above 8 + 30 px.
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(thread).toContain('"pointer-events-none absolute inset-x-0 bottom-full mb-2 grid justify-items-center px-2 z-20"');
    expect(thread.match(/rounded-full border border-border bg-background px-3 py-1\.5 text-xs/)).not.toBeNull();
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

describe("the reply footer's actions trigger (live phone check SHELL-11)", () => {
  // The reply carries a transcript entry, so its footer holds the real actions menu (fork, rewind, delete, link).
  const WITH_MENU = MESSAGES.map((m) =>
    m.role === "assistant" ? { ...m, metadata: { custom: { transcriptSeqs: [2], entryLocators: [{ entryId: "entry-a1", turnNo: 1 }] } } } : m,
  );
  const css = read("index.css");
  /** The declarations of a rule inside the stylesheet's coarse-pointer block. */
  const coarse = (selector: string) => {
    const block = css.slice(css.indexOf("@media (pointer: coarse) {"));
    return block.match(new RegExp(`${selector.replace(/[.:[\]()]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
  };

  it("never gives way to the line before it: it does not shrink, and its row clips across only", async () => {
    renderThread(WITH_MENU);
    const trigger = await screen.findByRole("button", { name: "Message actions" });
    expect(trigger.closest("[data-progress-slot]")).not.toBeNull();
    // At 320 a full footer squeezed it to its 16 px icon, a 16 by 28 press, beside 53 px of empty line.
    expect(trigger).toHaveClass("shrink-0", "w-7", "h-7", "relative", "footer-actions-trigger");
    const row = trigger.parentElement as HTMLElement;
    expect(row).toHaveClass("overflow-x-clip", "whitespace-nowrap", "min-w-0", "flex-1");
    expect(row).not.toHaveClass("overflow-hidden");
  });

  it("keeps its 28 px circle wherever its press is wider: the fill on hover and while open is the circle's", async () => {
    renderThread(WITH_MENU);
    const trigger = await screen.findByRole("button", { name: "Message actions" });
    const circle = trigger.firstElementChild as HTMLElement;
    expect(circle).toHaveClass("w-7", "h-7", "rounded-full", "group-hover/actions:bg-muted", "group-data-[state=open]/actions:bg-muted");
    expect(trigger).toHaveClass("group/actions");
    expect(trigger.className.split(/\s+/).filter((c) => /bg-muted/.test(c))).toEqual([]);
  });

  it("on a touch screen is 44 px wide and takes the press 8 px over and under itself, and 3 px back into its gap", () => {
    expect(coarse("[data-progress-slot] .footer-actions-trigger")).toMatch(/width:\s*2\.75rem;/);
    const layer = coarse("[data-progress-slot] button.footer-actions-trigger::before");
    expect(layer).toMatch(/content:\s*"";/);
    expect(layer).toMatch(/position:\s*absolute;/);
    const inset = layer.match(/inset:\s*-0\.5rem 0 -0\.5rem -(\d+)px;/);
    expect(inset).not.toBeNull();
    // 28 px tall in a 30 px slot: 8 px over and under make 44.
    expect(28 + 8 + 8).toBe(44);
    // Back into the row's gap (gap-1, 4 px, between the usage's box and the trigger: the line's -mr-0.5 gives back
    // its pr-0.5), a pixel short of the usage: the phone's overlay scrollbar takes the row end's last 2 or 3 px.
    const back = Number(inset?.[1]);
    const thread = read("components/assistant-ui/thread/AssistantMessage.tsx");
    expect(thread).toMatch(/flex-1 items-center gap-1 overflow-x-clip/);
    expect(read("components/assistant-ui/thread/AssistantMessageFooterMetadata.tsx")).toMatch(/className="footer-meta -mr-0\.5 h-5 pr-0\.5"/);
    expect(back).toBe(3);
    expect(4 - back).toBeGreaterThanOrEqual(1);
  });

  it("holds the same width before it appears, so the footer does not move when it fades in", () => {
    expect(read("components/assistant-ui/thread/message-parts.tsx")).toMatch(/<span className="footer-actions-trigger w-7 h-7 shrink-0" aria-hidden \/>/);
  });
});
