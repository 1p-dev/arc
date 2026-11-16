/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VoiceSetupCard } from "@/components/voice/VoiceSetupCard";
import { VoiceSendProvider } from "@/contexts/VoiceSendContext";

// 2026-11-16: a tap on Voice call that found no provider connected, or no voice for the agent, sent "Set up voice
// calling" or "Pick a voice" into the chat as the operator's words. The card says what is missing, and only a click on
// its button sends the request.
describe("VoiceSetupCard", () => {
  afterEach(cleanup);

  it.each([
    {
      need: { kind: "connect" as const, agentId: "general" },
      button: "Set up voice calling",
      asked: "they asked you to set up voice calling",
      shown: "No voice provider is connected",
    },
    {
      need: { kind: "voice" as const, agentId: "general" },
      button: "Pick a voice",
      asked: "they asked you to pick a voice",
      shown: "general has no voice assigned.*Settings > Voice",
    },
  ])("sends the $button request only on a click, worded as the operator's ask", ({ need, button, asked, shown }) => {
    const send = vi.fn();
    const onDone = vi.fn();
    render(
      <VoiceSendProvider value={{ current: send }}>
        <VoiceSetupCard need={need} onDone={onDone} />
      </VoiceSendProvider>,
    );

    expect(screen.getByText(new RegExp(shown))).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(send).toHaveBeenCalledTimes(1);
    const [text, prompt, displayText] = send.mock.calls[0] as [string, string, string];
    expect(text).toBe(button);
    expect(displayText).toBe(button);
    expect(prompt).toContain(asked);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("names the agent in the voice request", () => {
    const send = vi.fn();
    render(
      <VoiceSendProvider value={{ current: send }}>
        <VoiceSetupCard need={{ kind: "voice", agentId: "support-agent" }} onDone={vi.fn()} />
      </VoiceSendProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pick a voice" }));
    expect(send.mock.calls[0][1]).toContain('agent "support-agent" has no voice assigned');
  });

  it("dismisses without sending anything", () => {
    const send = vi.fn();
    const onDone = vi.fn();
    render(
      <VoiceSendProvider value={{ current: send }}>
        <VoiceSetupCard need={{ kind: "connect" }} onDone={onDone} />
      </VoiceSendProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});
