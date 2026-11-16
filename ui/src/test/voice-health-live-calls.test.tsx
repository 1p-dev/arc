/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Voice Health's connections check (Admin, Voice, Health): a voice provider
// connected with an endpoint of its own speaks replies there but takes no live
// call, so the check warns with the runtime's own sentence rather than passing.

const state = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request }, providers: [] as Array<Record<string, unknown>> };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

// The Health tab registers its help panel; this test draws the checks alone.
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
import { VoiceHealthSection } from "@/components/settings/VoiceHealthSection";

const SENTENCE = "OpenAI's connection names an endpoint of its own, and live calls reach OpenAI only at its public address.";

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockImplementation(async (method: string) => {
    if (method === "voice.tunnel.status") {
      return { ok: true, payload: { configured: true, connected: true, voiceBotUrl: "https://voice.example", gatewayId: "gw-1" } };
    }
    if (method === "voice.tunnel.ping") return { ok: true, payload: { ok: true, latencyMs: 12 } };
    if (method === "voice.connections") return { ok: true, payload: { providers: state.providers } };
    return { ok: true, payload: {} };
  });
});

async function runConnectionsCheck(): Promise<HTMLElement> {
  render(<VoiceHealthSection />);
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  const label = screen.getByText("Voice provider connections");
  await waitFor(() => expect(label.closest("div.rounded-lg")).toHaveTextContent("Connected:"));
  return label.closest("div.rounded-lg") as HTMLElement;
}

describe("Voice Health's connections check", () => {
  it("passes when every connected voice provider takes live calls", async () => {
    state.providers = [
      { provider: "elevenlabs", connected: true, liveCalls: true },
      { provider: "openai", connected: true, liveCalls: true },
    ];
    const row = await runConnectionsCheck();
    expect(row).toHaveTextContent("Connected: ElevenLabs, OpenAI");
    expect(row.className).toMatch(/status-done/);
    await waitFor(() => expect(screen.getByText("All OK")).toBeInTheDocument());
  });

  it("warns with the runtime's sentence when a connected provider is on an endpoint of its own", async () => {
    state.providers = [
      { provider: "elevenlabs", connected: true, liveCalls: true },
      { provider: "openai", connected: true, liveCalls: false, liveCallsMessage: SENTENCE },
    ];
    const row = await runConnectionsCheck();
    expect(row).toHaveTextContent(`Connected: ElevenLabs, OpenAI ${SENTENCE}`);
    expect(row.className).toMatch(/status-warn/);
    await waitFor(() => expect(screen.getByText(/Last checked at/)).toBeInTheDocument());
    expect(screen.queryByText("All OK")).toBeNull();
  });
});
