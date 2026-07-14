/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { CompactAudio } from "@/components/chat/AudioMessagePart";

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

  it("uses a speaker button and expands the native controls without a player title", () => {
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
    const controlsId = disclosure.getAttribute("aria-controls");
    const controls = controlsId ? document.getElementById(controlsId) : null;
    const audio = container.querySelector("audio");

    expect(screen.queryByText("Read this first.")).not.toBeInTheDocument();
    expect(playButton).toHaveClass("h-11", "w-11");
    expect(disclosure).toHaveClass("h-11", "w-11");
    expect(controls).toHaveClass("hidden");
    expect(audio).toHaveProperty("controls", true);

    fireEvent.click(playButton);
    expect(play).toHaveBeenCalledOnce();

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
    expect(controls).not.toHaveClass("hidden");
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

  it("keeps operator voice-note transcripts below their native player", () => {
    const { container } = render(
      <CompactAudio
        src="https://media.example.test/operator.mp3"
        caption="Operator transcript."
        variant="operator"
      />,
    );

    const frame = screen.getByRole("group", { name: "audio with transcript" });
    expect(frame.firstElementChild).toContainElement(container.querySelector("audio"));
    expect(frame.lastElementChild).toHaveTextContent("Operator transcript.");
  });
});
