/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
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

afterEach(cleanup);

describe("assistant audio rendering", () => {
  it("keeps the audio frame mounted while streamed text grows", () => {
    const audioMarkup = '<audio controls src="https://media.example.test/reply.mp3" data-compact="1" data-caption="A spoken reply."></audio>';
    const { container, rerender } = render(<MarkdownText text={audioMarkup} />);

    const frame = screen.getByRole("group", { name: "audio with transcript" });
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();

    rerender(<MarkdownText text={`${audioMarkup}\n\nMore text arrives.`} />);

    expect(screen.getByRole("group", { name: "audio with transcript" })).toBe(frame);
    expect(container.querySelector("audio")).toBe(audio);
  });

  it("shows normal-sized assistant text above the controls", () => {
    const { container } = render(
      <CompactAudio
        src="https://media.example.test/layout.mp3"
        caption="Read this first."
        variant="assistant"
      />,
    );

    const frame = screen.getByRole("group", { name: "audio with transcript" });
    const transcript = screen.getByText("Read this first.");
    const audio = container.querySelector("audio");

    expect(transcript).toHaveClass("text-base", "font-normal");
    expect(transcript).not.toHaveClass("text-xs", "italic");
    expect(frame.firstElementChild).toBe(transcript);
    expect(frame.lastElementChild).toContainElement(audio);
  });

  it("preserves the full frame while the signed media URL is pending", () => {
    const { container, rerender } = render(
      <CompactAudio caption="Ready before the player." variant="assistant" />,
    );

    const frame = screen.getByRole("group", { name: "audio with transcript" });
    expect(frame.firstElementChild).toHaveTextContent("Ready before the player.");
    expect(screen.getByLabelText("loading audio")).toBe(frame.lastElementChild);
    expect(container.querySelector("audio")).toBeNull();

    rerender(
      <CompactAudio
        src="https://media.example.test/signed.mp3"
        caption="Ready before the player."
        variant="assistant"
      />,
    );

    expect(screen.getByRole("group", { name: "audio with transcript" })).toBe(frame);
    expect(screen.queryByLabelText("loading audio")).not.toBeInTheDocument();
    expect(container.querySelector("audio")).not.toBeNull();
  });
});
