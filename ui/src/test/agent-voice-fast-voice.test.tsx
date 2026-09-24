/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Fast voice (OpenAI Realtime) is the agent's own switch on its Voice tab
// (#821). It is off unless turned on, marked Beta, and can be turned on only
// while OpenAI is connected for voice; the runtime decides each call from it.

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    credentials: [] as Array<{ credentialId: string; provider: string }>,
    config: {} as Record<string, unknown>,
    request,
    // One gateway object, as the app's hook returns: the editor reloads its
    // config whenever the gateway identity changes.
    gateway: { request },
    api: { listProviderVoices: vi.fn(async () => []) },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceCredentials", () => ({
  useVoiceCredentials: () => ({
    credentials: state.credentials,
    api: state.api,
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";

beforeEach(() => {
  vi.clearAllMocks();
  state.credentials = [];
  state.config = {};
  state.request.mockImplementation(async (method: string, params: { config?: Record<string, unknown> }) => {
    if (method === "voice.config.get") return { ok: true, payload: { config: state.config, voiceEnabled: true } };
    if (method === "voice.models") return { ok: true, payload: { revision: 1, providers: {} } };
    if (method === "voice.config.set") {
      state.config = { ...state.config, ...params.config };
      return { ok: true, payload: { config: state.config } };
    }
    return { ok: true, payload: {} };
  });
});

async function renderEditor() {
  render(<AgentVoiceEditor agentId="ada" />);
  return waitFor(() => screen.getByRole("switch", { name: "Fast voice (OpenAI Realtime)" }));
}

describe("the agent's fast voice switch", () => {
  it("is off by default, marked Beta, and says what it means", async () => {
    state.credentials = [{ credentialId: "voice:openai:default", provider: "openai" }];
    const toggle = await renderEditor();

    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).not.toBeDisabled();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.getByText(/OpenAI's model hears, thinks and speaks/)).toBeInTheDocument();
  });

  it("cannot be turned on until OpenAI is connected for voice", async () => {
    state.credentials = [{ credentialId: "voice:elevenlabs:default", provider: "elevenlabs" }];
    const toggle = await renderEditor();

    expect(toggle).toBeDisabled();
    expect(screen.getByText("Connect OpenAI for voice to turn this on.")).toBeInTheDocument();
  });

  it("saves the agent's setting and shows it back", async () => {
    state.credentials = [{ credentialId: "voice:openai:default", provider: "openai" }];
    const toggle = await renderEditor();

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("voice.config.set", {
      agentId: "ada",
      config: { realtimeMode: true },
    });
  });

  it("can still be turned off if OpenAI was disconnected while it was on", async () => {
    state.config = { realtimeMode: true };
    const toggle = await renderEditor();

    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).not.toBeDisabled();
  });
});
