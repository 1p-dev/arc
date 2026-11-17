/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Realtime calls (once Fast voice) is the agent's own call mode switch on its Voice tab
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
    // What Realtime with can offer (voice.config.get with realtimeWith): the providers a realtime call can run on now.
    realtimeWith: [] as Array<Record<string, unknown>>,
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
  state.realtimeWith = [];
  state.request.mockImplementation(async (method: string, params: { config?: Record<string, unknown> }) => {
    if (method === "voice.config.get")
      return { ok: true, payload: { config: state.config, voiceEnabled: true, realtimeWith: state.realtimeWith } };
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
  const group = await waitFor(() => screen.getByRole("group", { name: "Call mode" }));
  return (name: "Default" | "Listen, think, speak" | "Realtime") => within(group).getByRole("radio", { name });
}

// Voice routing phase 3: the agent's own call mode, the same three choices as the installation's on Voice Models › Calls.
describe("the agent's call mode", () => {
  it("follows the installation's by default, marks Realtime Beta, and says what each choice means", async () => {
    state.connected = ["openai"];
    const choice = await renderEditor();

    expect(choice("Default")).toHaveAttribute("aria-checked", "true");
    expect(choice("Realtime")).not.toBeDisabled();
    expect(screen.getByText("Realtime is Beta")).toBeInTheDocument();
    // It names no provider: Realtime with, under it, names the one the calls run on.
    const said = screen.getByText(/Realtime: one speech-to-speech model hears, thinks and speaks/);
    expect(said).not.toHaveTextContent("OpenAI");
    expect(screen.getByText(/Default follows the installation's call mode/)).toBeInTheDocument();
  });

  it("cannot be made realtime until OpenAI or Grok (xAI) is connected for voice, and can still listen, think and speak", async () => {
    state.connected = ["elevenlabs"];
    const choice = await renderEditor();

    expect(choice("Realtime")).toBeDisabled();
    expect(choice("Listen, think, speak")).not.toBeDisabled();
    expect(screen.getByText("Connect OpenAI or Grok (xAI) for voice to choose Realtime.")).toBeInTheDocument();
  });

  it("can be made realtime with Grok (xAI) alone, where the runtime offers its realtime model (ARC, 2026-11-17)", async () => {
    state.connected = ["xai"];
    state.realtimeWith = [{ provider: "xai", model: "grok-voice-think-fast-2.0", voices: ["eve", "rex"], defaultVoice: "eve" }];
    const choice = await renderEditor();

    await waitFor(() => expect(choice("Realtime")).not.toBeDisabled());
    expect(screen.queryByText(/to choose Realtime/)).not.toBeInTheDocument();
  });

  it("says what Realtime still needs when Grok (xAI) is connected but the voice service does not run it", async () => {
    state.connected = ["xai"];
    const choice = await renderEditor();

    expect(choice("Realtime")).toBeDisabled();
    expect(screen.getByText(/Realtime on Grok \(xAI\) needs a voice service that runs it/)).toBeInTheDocument();
  });

  it("saves each choice as the agent's own call mode, and Default hands it back to the installation's", async () => {
    state.connected = ["openai"];
    const choice = await renderEditor();

    fireEvent.click(choice("Realtime"));
    await waitFor(() => expect(choice("Realtime")).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("voice.config.set", { agentId: "ada", config: { callMode: "realtime" } });

    // Chained on purpose, which a two-way switch could not say when the installation's default is realtime.
    fireEvent.click(choice("Listen, think, speak"));
    await waitFor(() => expect(choice("Listen, think, speak")).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("voice.config.set", { agentId: "ada", config: { callMode: "chained" } });

    fireEvent.click(choice("Default"));
    await waitFor(() => expect(choice("Default")).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("voice.config.set", { agentId: "ada", config: { callMode: null } });
  });

  it("cannot be made realtime while OpenAI's connection names an endpoint of its own, which takes no live call", async () => {
    state.connected = ["openai"];
    state.ownEndpoint = { openai: "OpenAI's connection names an endpoint of its own." };
    const choice = await renderEditor();

    expect(choice("Realtime")).toBeDisabled();
    expect(screen.getByText(/Realtime needs OpenAI connected without an endpoint of its own/)).toBeInTheDocument();
  });

  it("reads an older file's Fast voice switch as realtime, which can still be changed after OpenAI went away", async () => {
    state.config = { realtimeMode: true };
    const choice = await renderEditor();

    expect(choice("Realtime")).toHaveAttribute("aria-checked", "true");
    expect(choice("Default")).not.toBeDisabled();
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

  it("names OpenAI too while its calls are realtime, though the agent speaks with another provider", async () => {
    state.connected = ["elevenlabs", "openai"];
    state.config = { ttsProvider: "elevenlabs", realtimeMode: true };
    state.ownEndpoint = { openai: "OpenAI's connection names an endpoint of its own." };
    const choice = await renderEditor();

    const notice = document.querySelector("[data-voice-live-call-notice]") as HTMLElement;
    expect(within(notice).getByText("No live calls on OpenAI")).toBeInTheDocument();
    // Still realtime, so it can be changed back.
    expect(choice("Realtime")).toHaveAttribute("aria-checked", "true");
    expect(choice("Default")).not.toBeDisabled();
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
