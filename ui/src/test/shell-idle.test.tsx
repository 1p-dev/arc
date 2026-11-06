/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExamplePromptBox } from "@/components/chat-home/ExamplePromptBox";

/**
 * An idle page commits nothing (private-repo/1p/plans/ui-shell/ B50). The operator saw the
 * dev tab at 41% CPU with four infinite animations running on settled pages:
 * the new-chat page's chevron hint under an opacity-0 wrapper, the right
 * panel's first-open nudge, the Active page's spinner (pinned in
 * automations-project-scope.test.tsx) and the assist pill's shine. Each now
 * plays while it means something and then rests, with no resident
 * will-change. And the /search scope strip clears the bell (B39).
 */

const mocks = vi.hoisted(() => ({
  getExamplePrompts: vi.fn(),
  setText: vi.fn(),
}));

vi.mock("@/gateway/jobsApi", () => {
  const api = { getExamplePrompts: mocks.getExamplePrompts };
  return { useJobsApi: () => api };
});

vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({ composer: () => ({ setText: mocks.setText }) }),
}));

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const src = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(src, rel), "utf8");

/** The first rule whose selector is exactly `selector`, braces included. */
function rule(css: string, selector: string): string {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThan(-1);
  return css.slice(at, css.indexOf("}", at) + 1);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mocks.getExamplePrompts.mockReset();
});

async function renderPromptBox(agentId: string) {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", ResizeObserverMock);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(795);
  mocks.getExamplePrompts.mockResolvedValueOnce({ prompts: ["First prompt", "Second prompt", "Third prompt"] });
  const view = render(<ExamplePromptBox agentId={agentId} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return view;
}

const hint = (container: HTMLElement) => container.querySelector<HTMLElement>("[data-prompt-hint]")!;
const chevrons = (container: HTMLElement) => hint(container).firstElementChild as HTMLElement;
const centreCard = () => screen.getByRole("button", { name: /Use this prompt:/ });

describe("an idle page commits nothing (B50)", () => {
  it("streams the prompt hint's chevrons only while the centre card is hovered, through the fade out", async () => {
    const { container } = await renderPromptBox("idle-hover-agent");
    // At rest the hint is hidden and its chevrons are still: no animation
    // ticking the new-chat page under an opacity-0 wrapper.
    expect(hint(container)).toHaveClass("opacity-0");
    expect(chevrons(container)).not.toHaveClass("animate-chevron-stream");

    const centre = centreCard();
    fireEvent.mouseEnter(centre);
    expect(hint(container)).toHaveClass("opacity-100");
    expect(chevrons(container)).toHaveClass("animate-chevron-stream");

    fireEvent.mouseLeave(centre);
    expect(hint(container)).toHaveClass("opacity-0");
    // Still running through the 200ms fade, so it never snaps back in view.
    expect(chevrons(container)).toHaveClass("animate-chevron-stream");
    act(() => vi.advanceTimersByTime(200));
    expect(chevrons(container)).not.toHaveClass("animate-chevron-stream");
  });

  it("streams them for keyboard focus on the centre card, holds the train still, and ignores a click's focus", async () => {
    let keyboard = false;
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      if (selector === ":focus-visible") return keyboard && document.activeElement === this;
      return matches.call(this, selector);
    });
    const { container } = await renderPromptBox("idle-focus-agent");
    const centre = centreCard();

    // Chrome focuses a clicked button too; that focus is not the hint's cue,
    // or the chevrons would stream until the operator clicked elsewhere.
    act(() => centre.focus());
    expect(chevrons(container)).not.toHaveClass("animate-chevron-stream");
    act(() => centre.blur());

    keyboard = true;
    act(() => centre.focus());
    expect(hint(container)).toHaveClass("opacity-100");
    expect(chevrons(container)).toHaveClass("animate-chevron-stream");
    // A focused card never slides away from under the keyboard: the train
    // waits, as it does under the pointer.
    act(() => vi.advanceTimersByTime(5000));
    expect(centreCard()).toBe(centre);

    act(() => centre.blur());
    act(() => vi.advanceTimersByTime(200));
    expect(chevrons(container)).not.toHaveClass("animate-chevron-stream");
  });

  it("breathes the tabs toggle's nudge three times each time it appears, then rests on its ring", () => {
    const css = read("index.css");
    const host = rule(css, ".panel-nudge-pulse");
    const ring = rule(css, ".panel-nudge-pulse::after");
    expect(host).toMatch(/animation: pulse-soft 2\.4s ease-in-out 3;/);
    expect(ring).toMatch(/animation: pulse-soft-ring 2\.4s ease-in-out 3;/);
    for (const body of [host, ring]) {
      expect(body).not.toContain("infinite");
      // A running animation promotes its element while it plays; a resident
      // will-change would hold the layer for as long as the toggle is mounted.
      expect(body).not.toContain("will-change");
    }
    // It marks the tabs' toggle in the corner until the first open (private-repo/1p/plans/panels/ ruling 31; the divider flap
    // that carried it went in 149990730).
    expect(read("components/panels/PanelsToggle.tsx")).toContain('attention === "discover" && "panel-nudge-pulse');
    expect(read("components/chat-artifacts/ChatArtifactWorkspace.tsx")).toContain('!hasOpenedPanel ? "discover"');
  });

  it("shines the assist pill twice as the page arrives, then rests", () => {
    const css = read("index.css");
    const shine = rule(css, ".assist-shine::after");
    expect(shine).toMatch(/animation: assist-shine-sweep [\d.]+s ease-in-out 2;/);
    expect(shine).not.toContain("infinite");
    expect(shine).not.toContain("will-change");
    // At rest the sheen sits off the pill's left edge and invisible, which is
    // where the keyframes start and where an unfilled animation returns.
    expect(shine).toContain("transform: translateX(-160%) skewX(-18deg);");
    expect(shine).toContain("opacity: 0;");
  });
});

describe("the /search scope strip clears the bell (B39)", () => {
  const layout = read("components/Layout.tsx");
  const strip = layout.slice(layout.indexOf('aria-label="Search scope"'), layout.indexOf("data-shell-search-layer"));

  it("pads its right end by the corner's width once the centred measure's own margin runs out", () => {
    expect(strip).toContain('className="search-scope-strip ');
    // The measure the padding is computed against is the strip's max-w-3xl.
    expect(strip).toContain("max-w-3xl mx-auto");
    expect(read("index.css")).toMatch(
      /@media \(min-width: 768px\) \{\s*\.search-scope-strip \{\s*padding-right: clamp\(\s*0px,\s*calc\(2 \* var\(--shell-corner-w, 0px\) - \(100% - 48rem\)\),\s*var\(--shell-corner-w, 0px\)\s*\);/,
    );
  });

  it("sets the tabs and the filter in columns, so the filter never lies over the tabs", () => {
    expect(strip).toContain("md:grid md:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)]");
    expect(strip).toContain('className="flex items-stretch shrink-0 md:col-start-2 md:row-start-1"');
    expect(strip).toContain('className="self-center md:col-start-3 md:row-start-1 md:justify-self-end"');
    expect(strip).not.toContain("md:absolute");
  });
});
