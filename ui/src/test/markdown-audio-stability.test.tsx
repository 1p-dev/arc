/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { CompactAudio } from "@/components/chat/AudioMessagePart";
import { AUDIO_PLAYBACK_RATE_STORAGE_KEY } from "@/lib/audio-playback-rate";

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "test-token",
  signedUrl: vi.fn(async (url: string) => url),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("assistant audio rendering", () => {
  it("keeps the audio frame mounted while streamed text grows", () => {
    const audioMarkup = '<audio controls data-audio-say-result="1" src="https://media.example.test/reply.mp3" data-compact="1" data-caption="A spoken reply."></audio>';
    const { container, rerender } = render(<MarkdownText text={audioMarkup} />);

    const frame = screen.getByRole("group", { name: "voice reply" });
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();

    rerender(<MarkdownText text={`${audioMarkup}\n\nMore text arrives.`} />);

    expect(screen.getByRole("group", { name: "voice reply" })).toBe(frame);
    expect(container.querySelector("audio")).toBe(audio);
  });

  it("primes the audio output before speaker-button playback", async () => {
    const source = {
      buffer: null as AudioBuffer | null,
      connect: vi.fn(),
      onended: null as ((event: Event) => void) | null,
      start: vi.fn(),
      stop: vi.fn(),
    };
    class MockAudioContext {
      static instance: MockAudioContext | null = null;

      state: AudioContextState = "suspended";
      sampleRate = 48_000;
      destination = {} as AudioDestinationNode;
      createBuffer = vi.fn(() => ({} as AudioBuffer));
      createBufferSource = vi.fn(() => source as unknown as AudioBufferSourceNode);
      resume = vi.fn(async () => { this.state = "running"; });
      suspend = vi.fn(async () => { this.state = "suspended"; });

      constructor() {
        MockAudioContext.instance = this;
      }
    }
    vi.stubGlobal("AudioContext", MockAudioContext);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const { container } = render(
      <CompactAudio
        src="https://media.example.test/layout.mp3"
        caption="Read this first."
        variant="assistant"
      />,
    );

    const playButton = screen.getByRole("button", { name: "Play voice reply" });
    const disclosure = screen.getByRole("button", { name: "Show playback controls" });
    const frame = screen.getByRole("group", { name: "voice reply" });
    const controlsId = disclosure.getAttribute("aria-controls");
    const controls = controlsId ? document.getElementById(controlsId) : null;
    const audio = container.querySelector("audio");

    expect(screen.queryByText("Read this first.")).not.toBeInTheDocument();
    expect(playButton).toHaveClass("h-11", "w-11");
    expect(disclosure).toHaveClass("h-11", "w-11");
    expect(frame).toHaveClass("align-middle", "ring-1", "ring-inset", "ring-border");
    expect(frame).not.toHaveClass("border");
    expect(frame).toHaveClass("max-w-[94px]");
    expect(controls).toHaveClass("hidden");
    expect(audio).toHaveProperty("controls", true);
    expect(audio).toHaveClass("compact-chat-audio", "h-11", "bg-transparent");

    fireEvent.click(playButton);
    await waitFor(() => expect(source.start).toHaveBeenCalledOnce());
    expect(MockAudioContext.instance!.resume).toHaveBeenCalledOnce();
    expect(MockAudioContext.instance!.createBuffer).toHaveBeenCalledWith(1, 12_000, 48_000);
    expect(play).not.toHaveBeenCalled();

    source.onended?.(new Event("ended"));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());

    fireEvent.play(audio!);
    expect(screen.getByRole("button", { name: "Pause voice reply" })).toHaveClass(
      "voice-playback-active",
    );

    fireEvent.pause(audio!);
    expect(screen.getByRole("button", { name: "Play voice reply" })).not.toHaveClass(
      "voice-playback-active",
    );

    fireEvent.click(disclosure);
    expect(screen.getByRole("button", { name: "Hide playback controls" })).toBe(disclosure);
    expect(screen.queryByRole("button", { name: "Play voice reply" })).toBeNull();
    expect(frame).toHaveClass("min-w-[350px]", "max-w-[416px]");
    expect(controls).not.toHaveClass("hidden");
    expect(controls).toHaveClass("h-11", "bg-transparent");
    expect(controls).toHaveClass(
      "animate-in",
      "slide-in-from-left-4",
      "motion-reduce:animate-none",
    );
    expect(frame.lastElementChild).toBe(disclosure);
    expect(disclosure.querySelector("svg")).toHaveClass("rotate-180");

    const speed = screen.getByRole("button", { name: "Playback speed 1×" });
    expect(speed).toHaveClass("h-11");
    fireEvent.click(speed);
    expect(audio).toHaveProperty("playbackRate", 1.25);
    expect(screen.getByRole("button", { name: "Playback speed 1.25×" })).toBe(speed);

    fireEvent.click(disclosure);
    expect(screen.getByRole("button", { name: "Play voice reply" })).toBeVisible();
    expect(frame).toHaveClass("max-w-[94px]");
    expect(controls).toHaveClass("hidden");
  });

  it("remembers the playback speed for the clips on the page, the next clip and the next visit", () => {
    const { container } = render(
      <>
        <CompactAudio src="https://media.example.test/speed-first.mp3" variant="assistant" />
        <CompactAudio src="https://media.example.test/speed-second.mp3" variant="assistant" />
      </>,
    );
    const [first, second] = Array.from(container.querySelectorAll("audio"));

    fireEvent.click(screen.getAllByRole("button", { name: "Show playback controls" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Playback speed 1×" }));
    expect(first).toHaveProperty("playbackRate", 1.25);
    expect(second).toHaveProperty("playbackRate", 1.25);
    expect(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)).toBe("1.25");

    // A speed picked from the native controls' menu counts the same.
    second.playbackRate = 1.5;
    fireEvent(second, new Event("ratechange"));
    expect(first).toHaveProperty("playbackRate", 1.5);
    expect(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)).toBe("1.5");

    // Speak back's next reply, or a reload, starts at the remembered speed,
    // including when it autoplays, and keeps it when the source loads.
    const next = render(
      <CompactAudio src="https://media.example.test/speed-next.mp3" variant="assistant" />,
    ).container.querySelector("audio");
    expect(next).toHaveProperty("playbackRate", 1.5);
    expect(next).toHaveProperty("defaultPlaybackRate", 1.5);
  });

  it("preserves the compact frame while the signed media URL is pending", () => {
    const { container, rerender } = render(
      <CompactAudio caption="Ready before the player." variant="assistant" />,
    );

    const frame = screen.getByRole("group", { name: "voice reply" });
    expect(frame).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Play voice reply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Show playback controls" })).toBeDisabled();
    expect(screen.queryByText("Ready before the player.")).not.toBeInTheDocument();
    expect(container.querySelector("audio")).toBeNull();

    rerender(
      <CompactAudio
        src="https://media.example.test/signed.mp3"
        caption="Ready before the player."
        variant="assistant"
      />,
    );

    expect(screen.getByRole("group", { name: "voice reply" })).toBe(frame);
    expect(frame).not.toHaveAttribute("aria-busy");
    expect(screen.getByRole("button", { name: "Play voice reply" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Show playback controls" })).toBeEnabled();
    expect(container.querySelector("audio")).not.toBeNull();
  });

  it("uses the compact player for operator recordings and drops the pending spinner", () => {
    const { container, rerender } = render(
      <CompactAudio
        src="https://media.example.test/operator.mp3"
        variant="operator"
        pendingTranscription
      />,
    );

    const frame = screen.getByRole("group", { name: "voice recording" });
    expect(screen.getByRole("button", { name: "Play voice recording" })).toHaveClass(
      "h-11",
      "w-11",
    );
    expect(screen.getByRole("button", { name: "Show playback controls" })).toHaveClass(
      "h-11",
      "w-11",
    );
    expect(screen.getByRole("status", { name: "Transcribing voice recording" })).toBeVisible();
    expect(frame.querySelectorAll("button")).toHaveLength(2);
    expect(container.querySelector("audio")).not.toBeNull();

    rerender(
      <CompactAudio
        src="https://media.example.test/operator.mp3"
        variant="operator"
      />,
    );

    expect(screen.getByRole("group", { name: "voice recording" })).toBe(frame);
    expect(screen.queryByRole("status", { name: "Transcribing voice recording" })).toBeNull();
    expect(frame.querySelectorAll("button")).toHaveLength(2);
  });
});
