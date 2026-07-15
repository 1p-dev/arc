/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  VoiceSessionProvider,
  useAnyVoiceSessionActive,
  useGlobalVoiceSession,
} from "@/contexts/VoiceSessionContext";

function VoiceControls() {
  const { voiceMode, onVoiceCall, onVoiceEnd } = useGlobalVoiceSession("mobile-chat");
  return (
    <>
      <span data-testid="owner-state">{voiceMode ? "active" : "idle"}</span>
      <button type="button" onClick={onVoiceCall}>Start voice</button>
      <button type="button" onClick={onVoiceEnd}>End voice</button>
    </>
  );
}

function VoiceActivity() {
  const active = useAnyVoiceSessionActive();
  return <span data-testid="global-state">{active ? "active" : "idle"}</span>;
}

describe("VoiceSessionContext", () => {
  it("reports whether any voice session is active", () => {
    render(
      <VoiceSessionProvider>
        <VoiceControls />
        <VoiceActivity />
      </VoiceSessionProvider>,
    );

    expect(screen.getByTestId("owner-state")).toHaveTextContent("idle");
    expect(screen.getByTestId("global-state")).toHaveTextContent("idle");

    fireEvent.click(screen.getByRole("button", { name: "Start voice" }));
    expect(screen.getByTestId("owner-state")).toHaveTextContent("active");
    expect(screen.getByTestId("global-state")).toHaveTextContent("active");

    fireEvent.click(screen.getByRole("button", { name: "End voice" }));
    expect(screen.getByTestId("owner-state")).toHaveTextContent("idle");
    expect(screen.getByTestId("global-state")).toHaveTextContent("idle");
  });
});
