/** @vitest-environment jsdom */
/**
 * The audio viewer says what it is doing until it can play. It heard only `ready`, so a file that was slow, or that
 * could not be downloaded or decoded, showed an empty wave over greyed buttons, with nothing to tell the two apart and
 * no way to try again.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VIEWER_LOADER_DELAY_MS } from "@/components/workspace/viewers/ViewerLoading";

type Handler = (value?: unknown) => void;

/** Every player made, in order: the test plays the library's part by emitting its events. */
const players = vi.hoisted(
  () =>
    [] as Array<{
      url: string;
      destroyed: boolean;
      emit: (event: string, value?: unknown) => void;
    }>,
);

vi.mock("wavesurfer.js", () => ({
  default: {
    create: ({ url }: { url: string }) => {
      const handlers = new Map<string, Set<Handler>>();
      const player = {
        url,
        destroyed: false,
        emit: (event: string, value?: unknown) => {
          for (const handler of [...(handlers.get(event) ?? [])]) handler(value);
        },
      };
      players.push(player);
      return {
        on: (event: string, handler: Handler) => {
          const set = handlers.get(event) ?? new Set<Handler>();
          set.add(handler);
          handlers.set(event, set);
          return () => set.delete(handler);
        },
        destroy: () => {
          player.destroyed = true;
        },
        getDuration: () => 90,
        getCurrentTime: () => 0,
        getMediaElement: () => document.createElement("audio"),
        isPlaying: () => false,
      };
    },
  },
}));

import AudioPlayer from "@/components/workspace/viewers/AudioPlayer";

const URL_A = "https://files.example.test/take-a.wav";
const URL_B = "https://files.example.test/take-b.wav";

const show = (url = URL_A) =>
  render(<AudioPlayer src="" directUrl={url} visualiserEnabled={false} />);
const emit = (event: string, value?: unknown) =>
  act(() => players[players.length - 1].emit(event, value));
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
/** The first button after the wave is Play; it has no name of its own. */
const disabledButtons = () =>
  screen.getAllByRole("button").filter((button) => (button as HTMLButtonElement).disabled);

beforeEach(() => {
  vi.useFakeTimers();
  players.length = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the audio viewer while the file loads", () => {
  it("says it is loading, and how much has arrived", () => {
    show();
    pass(VIEWER_LOADER_DELAY_MS);
    expect(screen.getByRole("status", { name: "Loading audio" })).toBeInTheDocument();
    expect(screen.getByText("Loading audio…")).toBeInTheDocument();
    emit("loading", 42);
    expect(screen.getByText("Loading audio… 42%")).toBeInTheDocument();
  });

  it("gives no percentage when the size is not known", () => {
    show();
    pass(VIEWER_LOADER_DELAY_MS);
    emit("loading", Number.POSITIVE_INFINITY);
    expect(screen.getByText("Loading audio…")).toBeInTheDocument();
  });

  it("shows nothing for a file that is ready at once", () => {
    show();
    pass(VIEWER_LOADER_DELAY_MS - 1);
    expect(screen.queryByText(/Loading audio/)).toBeNull();
    emit("ready");
    pass(VIEWER_LOADER_DELAY_MS);
    expect(screen.queryByText(/Loading audio/)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(disabledButtons()).toHaveLength(0);
  });
});

describe("the audio viewer when the file cannot be loaded", () => {
  it("says so, with Retry", () => {
    show();
    pass(VIEWER_LOADER_DELAY_MS);
    emit("error", new Error("Failed to fetch"));
    expect(screen.getByRole("alert")).toHaveTextContent("The audio couldn't be loaded.");
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.queryByText(/Loading audio/)).toBeNull();
  });

  it("asks for the file again on Retry, and plays when it comes", () => {
    show();
    emit("error", new Error("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(players.map((player) => [player.url, player.destroyed])).toEqual([
      [URL_A, true],
      [URL_A, false],
    ]);
    expect(screen.queryByRole("alert")).toBeNull();
    pass(VIEWER_LOADER_DELAY_MS);
    expect(screen.getByText("Loading audio…")).toBeInTheDocument();
    emit("ready");
    expect(screen.queryByText(/Loading audio/)).toBeNull();
    expect(disabledButtons()).toHaveLength(0);
  });

  it("does not carry one file's failure over to the next", () => {
    const view = show(URL_A);
    emit("error", new Error("Failed to fetch"));
    view.rerender(<AudioPlayer src="" directUrl={URL_B} visualiserEnabled={false} />);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(players[players.length - 1].url).toBe(URL_B);
  });
});

describe("the audio viewer controls layout and disabled volume state", () => {
  it("dims and disables the volume control while loading or failed, then restores it when ready", () => {
    show();
    const slider = screen.getByRole("slider");
    const volumeBox = slider.closest(".rounded-lg") as HTMLElement;

    // While loading: slider and its volume pill both carry the disabled state and matching opacity-40 style.
    expect(slider.hasAttribute("data-disabled")).toBe(true);
    expect(volumeBox.hasAttribute("data-disabled")).toBe(true);
    expect(volumeBox.className).toContain("data-[disabled]:opacity-40");
    expect(volumeBox.className).toContain("data-[disabled]:pointer-events-none");

    // When failed: still visibly disabled.
    emit("error", new Error("Failed to fetch"));
    expect(slider.hasAttribute("data-disabled")).toBe(true);
    expect(volumeBox.hasAttribute("data-disabled")).toBe(true);

    // Retry and settle ready: disabled attribute clears so volume looks and acts usable again.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    emit("ready");
    expect(slider.hasAttribute("data-disabled")).toBe(false);
    expect(volumeBox.hasAttribute("data-disabled")).toBe(false);
  });

  it("stacks and centres Play above speed and volume on narrow widths while keeping the wide row on desktop", () => {
    const { container } = show();
    const player = container.firstElementChild as HTMLElement;
    const play = container.querySelector("button.rounded-full.bg-primary") as HTMLElement;
    const controls = play.parentElement?.parentElement as HTMLElement;
    const spacer = controls.firstElementChild as HTMLElement;

    expect(player.className).toContain("[container-name:audio-player]");
    expect(player.className).toContain("[container-type:inline-size]");
    expect(controls.className).toContain("flex-col");
    expect(controls.className).toContain("items-center");
    expect(controls.className).toContain("[@container_audio-player_(min-width:36rem)]:flex-row");
    expect(spacer.className).toContain("hidden");
    expect(spacer.className).toContain("[@container_audio-player_(min-width:36rem)]:block");
  });
});
