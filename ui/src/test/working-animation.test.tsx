/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SWARM_DRAWN_HALF_PX } from "@/components/animations/cube-swarm/cubeSwarmGL";
import { ThreadRibbonBand } from "@/components/assistant-ui/thread/RibbonBand";
import {
  WORKING_ANIMATION_HOVER_CLOSE_MS,
  WORKING_ANIMATION_HOVER_OPEN_MS,
} from "@/components/assistant-ui/thread/WorkingAnimationHover";
import AllChatsDisplayPage from "@/components/chat-settings/all-chats/AllChatsDisplayPage";
import {
  WORKING_ANIMATION_STORAGE_KEY,
  readWorkingAnimationOn,
  setWorkingAnimationOn,
} from "@/lib/working-animation";

vi.mock("@/components/animations/cube-swarm/CubeSwarm", () => ({
  default: ({ active }: { active: boolean }) => <div data-testid="swarm" data-active={String(active)} />,
}));
vi.mock("@/components/assistant-ui/thread/useCurrentReplySteps", () => ({ useCurrentReplySteps: () => 0 }));
// The All chats page writes the text size through the gateway; nothing here needs it to answer.
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ status: "connected", request: vi.fn(async () => ({ ok: true, payload: {} })), on: () => () => {} }),
}));

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

/** A thread 1,000 px wide: the band along its bottom 160 px, the composer card centred within it. */
function renderThread(active = true) {
  const view = render(
    <div data-testid="thread">
      <ThreadRibbonBand active={active} placement="thread-bottom" />
      <div className="composer-root" data-testid="composer">
        <button type="button" data-testid="send">Send</button>
      </div>
    </div>,
  );
  const band = view.container.querySelector("[data-thread-ribbon-band]") as HTMLElement;
  vi.spyOn(band, "getBoundingClientRect").mockReturnValue(rect(0, 640, 1000, 160));
  vi.spyOn(screen.getByTestId("composer"), "getBoundingClientRect").mockReturnValue(rect(200, 690, 600, 100));
  return view;
}

const move = (target: Element, clientX: number, clientY: number, pointerType = "mouse") => {
  const event = new MouseEvent("pointermove", { bubbles: true, clientX, clientY });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  act(() => {
    target.dispatchEvent(event);
  });
};
const popup = () => document.querySelector("[data-working-animation-popup]");
/** Rest the pointer on a spot long enough for the pop-up to open. */
const rest = (target: Element, clientX: number, clientY: number, pointerType = "mouse") => {
  move(target, clientX, clientY, pointerType);
  act(() => {
    vi.advanceTimersByTime(WORKING_ANIMATION_HOVER_OPEN_MS + 20);
  });
};
const swarmActive = () => screen.getByTestId("swarm").getAttribute("data-active");

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  setWorkingAnimationOn(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the working-animation setting", () => {
  it("is on unless turned off, kept in this browser", () => {
    expect(readWorkingAnimationOn()).toBe(true);
    setWorkingAnimationOn(false);
    expect(window.localStorage.getItem(WORKING_ANIMATION_STORAGE_KEY)).toBe("off");
    expect(readWorkingAnimationOn()).toBe(false);
    setWorkingAnimationOn(true);
    expect(window.localStorage.getItem(WORKING_ANIMATION_STORAGE_KEY)).toBeNull();
  });

  it("stops the swarm while it is off, and starts it again when it comes back on", () => {
    renderThread();
    expect(swarmActive()).toBe("true");
    act(() => setWorkingAnimationOn(false));
    expect(swarmActive()).toBe("false");
    act(() => setWorkingAnimationOn(true));
    expect(swarmActive()).toBe("true");
  });

  it("follows a change made in another tab of this browser", () => {
    renderThread();
    window.localStorage.setItem(WORKING_ANIMATION_STORAGE_KEY, "off");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: WORKING_ANIMATION_STORAGE_KEY }));
    });
    expect(swarmActive()).toBe("false");
  });
});

describe("the pop-up over the animation", () => {
  it("opens when the pointer has rested on the animation beside the chat input for 400 ms", () => {
    renderThread();
    move(screen.getByTestId("thread"), 100, 720);
    act(() => {
      vi.advanceTimersByTime(WORKING_ANIMATION_HOVER_OPEN_MS - 50);
    });
    expect(popup()).toBeNull();
    move(screen.getByTestId("thread"), 104, 722);
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(popup()).not.toBeNull();
    expect(screen.getByRole("switch", { name: "Working animation" })).toBeChecked();
  });

  it("does not open for a pointer just passing over it", () => {
    renderThread();
    move(screen.getByTestId("thread"), 100, 720);
    act(() => {
      vi.advanceTimersByTime(WORKING_ANIMATION_HOVER_OPEN_MS / 2);
    });
    // On over the input before the 400 ms are up.
    move(screen.getByTestId("composer"), 500, 720);
    act(() => {
      vi.advanceTimersByTime(WORKING_ANIMATION_HOVER_OPEN_MS * 3);
    });
    expect(popup()).toBeNull();
  });

  it("never opens over the chat input, over a control, for a touch, or above the band", () => {
    renderThread();
    rest(screen.getByTestId("composer"), 500, 720);
    rest(screen.getByTestId("send"), 100, 720);
    rest(screen.getByTestId("thread"), 100, 720, "touch");
    // Above the band, over the transcript.
    rest(screen.getByTestId("thread"), 100, 400);
    expect(popup()).toBeNull();
  });

  it("only counts the strip where the cubes draw, not the band's empty space above and below", () => {
    renderThread();
    // The band's top is at 640 and the swarm's axis 90 px below it, at 730.
    rest(screen.getByTestId("thread"), 100, 730 - SWARM_DRAWN_HALF_PX - 6);
    rest(screen.getByTestId("thread"), 100, 730 + SWARM_DRAWN_HALF_PX + 6);
    expect(popup()).toBeNull();
    rest(screen.getByTestId("thread"), 100, 730 + SWARM_DRAWN_HALF_PX - 6);
    expect(popup()).not.toBeNull();
  });

  it("never opens while nothing is running", () => {
    renderThread(false);
    rest(screen.getByTestId("thread"), 100, 720);
    expect(popup()).toBeNull();
  });

  it("does not take the caret out of the chat input", () => {
    renderThread();
    const input = document.createElement("textarea");
    document.body.appendChild(input);
    input.focus();
    rest(screen.getByTestId("thread"), 900, 720);
    expect(popup()).not.toBeNull();
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("closes a moment after the pointer leaves the animation, but not while it is over the pop-up", () => {
    renderThread();
    rest(screen.getByTestId("thread"), 100, 720);
    expect(popup()).not.toBeNull();
    // On to the pop-up: it stays.
    move(screen.getByTestId("composer"), 500, 720);
    fireEvent.pointerEnter(popup()!);
    act(() => {
      vi.advanceTimersByTime(WORKING_ANIMATION_HOVER_CLOSE_MS * 3);
    });
    expect(popup()).not.toBeNull();
    // Off it and away: it goes.
    fireEvent.pointerLeave(popup()!);
    act(() => {
      vi.advanceTimersByTime(WORKING_ANIMATION_HOVER_CLOSE_MS + 50);
    });
    expect(popup()).toBeNull();
  });

  it("turns the animation off from its switch, and then has nothing left to show", () => {
    renderThread();
    rest(screen.getByTestId("thread"), 100, 720);
    fireEvent.click(screen.getByRole("switch", { name: "Working animation" }));
    expect(readWorkingAnimationOn()).toBe(false);
    expect(swarmActive()).toBe("false");
    expect(popup()).toBeNull();
    rest(screen.getByTestId("thread"), 100, 720);
    expect(popup()).toBeNull();
  });

  it("is a desktop affordance: the phone band offers no pop-up", () => {
    const { container, getByTestId } = render(
      <div data-testid="thread">
        <ThreadRibbonBand active placement="above-composer" />
      </div>,
    );
    const band = container.querySelector("[data-thread-ribbon-band]") as HTMLElement;
    vi.spyOn(band, "getBoundingClientRect").mockReturnValue(rect(0, 640, 400, 120));
    rest(getByTestId("thread"), 20, 700);
    expect(popup()).toBeNull();
  });
});

// Its switch was on Admin > User until 2026-11-13, and is in Chat settings with the other settings for every chat.
describe("Chat settings › All chats › Display", () => {
  it("shows the setting and turns it back on", () => {
    setWorkingAnimationOn(false);
    render(<AllChatsDisplayPage sessionKey="agent:main:thread-1" readOnly={false} />);
    const sw = screen.getByTestId("working-animation-switch");
    expect(sw).not.toBeChecked();
    fireEvent.click(sw);
    expect(readWorkingAnimationOn()).toBe(true);
    expect(sw).toBeChecked();
  });
});
