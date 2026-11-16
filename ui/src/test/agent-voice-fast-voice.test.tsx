/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Fast voice (OpenAI Realtime) is the agent's own switch on its Voice tab
// (#821). It is off unless turned on, marked Beta, and can be turned on only
// while OpenAI's connection serves voice; the runtime decides each call from it.

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    // The voice providers whose connection serves voice (voice.connections).
    connected: [] as string[],
    // Connected providers on an endpoint of their own, which take no live call: the runtime's sentence for each.
    ownEndpoint: {} as Record<string, string>,
    config: {} as Record<string, unknown>,
    request,
    // One gateway object, as the app's hook returns: the editor reloads its
    // config whenever the gateway identity changes.
    gateway: { request, on: () => () => {} },
    api: { listProviderVoices: vi.fn(async () => []) },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: () => ({
    connections: state.connected.map((provider) =>
      state.ownEndpoint[provider]
        ? { provider, connected: true as const, liveCalls: false as const, liveCallsMessage: state.ownEndpoint[provider] }
        : { provider, connected: true as const, liveCalls: true as const },
    ),
    connected: state.connected,
    api: state.api,
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";

beforeEach(() => {
  vi.clearAllMocks();
  state.connected = [];
  state.ownEndpoint = {};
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
  render(
    <MemoryRouter>
      <AgentVoiceEditor agentId="ada" />
    </MemoryRouter>,
  );
  return waitFor(() => screen.getByRole("switch", { name: "Fast voice (OpenAI Realtime)" }));
}

describe("the agent's fast voice switch", () => {
  it("is off by default, marked Beta, and says what it means", async () => {
    state.connected = ["openai"];
    const toggle = await renderEditor();

    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).not.toBeDisabled();
    expect(screen.getByText("Beta")).toBeInTheDocument();
    expect(screen.getByText(/OpenAI's model hears, thinks and speaks/)).toBeInTheDocument();
  });

  it("cannot be turned on until OpenAI is connected for voice", async () => {
    state.connected = ["elevenlabs"];
    const toggle = await renderEditor();

    expect(toggle).toBeDisabled();
    expect(screen.getByText("Connect OpenAI for voice to turn this on.")).toBeInTheDocument();
  });

  it("saves the agent's setting and shows it back", async () => {
    state.connected = ["openai"];
    const toggle = await renderEditor();

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("voice.config.set", {
      agentId: "ada",
      // The agent's call mode (voice routing phase 3), which took the place of realtimeMode.
      config: { callMode: "realtime" },
    });
  });

  it("cannot be turned on while OpenAI's connection names an endpoint of its own, which takes no live call", async () => {
    state.connected = ["openai"];
    state.ownEndpoint = { openai: "OpenAI's connection names an endpoint of its own." };
    const toggle = await renderEditor();

    expect(toggle).toBeDisabled();
    expect(screen.getByText(/Fast voice needs OpenAI connected without an endpoint of its own/)).toBeInTheDocument();
  });

  it("can still be turned off if OpenAI was disconnected while it was on", async () => {
    state.config = { realtimeMode: true };
    const toggle = await renderEditor();

    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).not.toBeDisabled();
  });
});

describe("the agent's provider on an endpoint of its own", () => {
  it("says before any call that it takes no live call, in the runtime's words, and still lists its voices", async () => {
    state.connected = ["elevenlabs"];
    state.config = { ttsProvider: "elevenlabs" };
    state.ownEndpoint = {
      elevenlabs:
        "ElevenLabs's connection names an endpoint of its own, and live calls reach ElevenLabs only at its public address, so its key is not sent there.",
    };
    state.api.listProviderVoices.mockImplementation(async () => [{ voiceId: "v1", name: "Aria", category: "premade" }] as never);
    await renderEditor();

    const notice = document.querySelector("[data-voice-live-call-notice]") as HTMLElement;
    expect(notice).not.toBeNull();
    expect(within(notice).getByText("No live calls on ElevenLabs")).toBeInTheDocument();
    expect(notice).toHaveTextContent("live calls reach ElevenLabs only at its public address");
    // Spoken replies run on that endpoint, so the voices are still there to choose.
    await waitFor(() => expect(state.api.listProviderVoices).toHaveBeenCalledWith({ provider: "elevenlabs" }));
  });

  it("names OpenAI too while fast voice is on, though the agent speaks with another provider", async () => {
    state.connected = ["elevenlabs", "openai"];
    state.config = { ttsProvider: "elevenlabs", realtimeMode: true };
    state.ownEndpoint = { openai: "OpenAI's connection names an endpoint of its own." };
    const toggle = await renderEditor();

    const notice = document.querySelector("[data-voice-live-call-notice]") as HTMLElement;
    expect(within(notice).getByText("No live calls on OpenAI")).toBeInTheDocument();
    // Still on, so it can be turned off.
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).not.toBeDisabled();
  });

  it("names the provider the agent listens with when it is not the one it speaks with", async () => {
    state.connected = ["elevenlabs", "openai"];
    state.config = { ttsProvider: "elevenlabs", sttProvider: "openai" };
    state.ownEndpoint = { openai: "OpenAI's connection names an endpoint of its own." };
    await renderEditor();

    const notice = document.querySelector("[data-voice-live-call-notice]") as HTMLElement;
    expect(within(notice).getByText("No live calls on OpenAI")).toBeInTheDocument();
  });

  it("shows no live-call notice for a provider that takes live calls", async () => {
    state.connected = ["elevenlabs"];
    state.config = { ttsProvider: "elevenlabs" };
    await renderEditor();

    expect(document.querySelector("[data-voice-live-call-notice]")).toBeNull();
  });
});

describe("the agent's Voice section", () => {
  it("is one section on the page: the header with the voice in use, the shared search with the voices counted, and the voices on one bounded surface", async () => {
    state.connected = ["elevenlabs"];
    state.api.listProviderVoices.mockImplementation(async () => [
      { voiceId: "v1", name: "Aria", category: "premade", gender: "female" },
      { voiceId: "v2", name: "Brook", category: "premade", gender: "male" },
    ] as never);
    await renderEditor();

    const section = screen.getByTestId("agent-voice");
    const heading = within(section).getByRole("heading", { level: 2, name: "Voice" });
    const header = heading.closest("header")!;
    // No voice of its own: the lists decide, which is said once (mai, 2026-11-16).
    expect(header).toHaveTextContent("No voice of its own: it follows the voice lists.");

    // The count, Refresh and Save act on the list, so they sit in its toolbar, not the section's header.
    const toolbar = await waitFor(() => screen.getByTestId("agent-voice-toolbar"));
    expect(toolbar.querySelector("[data-voice-count]")).toHaveTextContent("2 voices");
    expect(within(toolbar).getByRole("button", { name: "Refresh voices" })).toBeInTheDocument();
    expect(within(header).queryByRole("button", { name: "Refresh voices" })).toBeNull();
    const search = within(toolbar).getByRole("searchbox", { name: "Search voices" });
    expect(search.closest("[data-shell-search-field]")).not.toBeNull();
    fireEvent.change(search, { target: { value: "Aria" } });
    expect(toolbar.querySelector("[data-voice-count]")).toHaveTextContent("1 result");

    // The section draws no card; the voices' list is the one surface.
    expect(section.className).not.toMatch(/bg-card|shadow-surface/);
    const list = screen.getByTestId("agent-voice-list");
    expect(list).toHaveClass("bg-card", "shadow-surface", "overflow-y-auto");
    expect(list.className).toMatch(/max-h-/);
    expect(list.parentElement?.closest(".bg-card, .shadow-surface")).toBeNull();
  });
});
