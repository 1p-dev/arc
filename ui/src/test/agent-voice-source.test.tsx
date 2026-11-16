/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Where an agent's voice comes from, in its voice panel (the agent page's Voice section and Chat settings › Voice):
// its own voice, or the Voice Models lists. Frank, 2026-11-16: he put Microsoft first on Speech and calls still spoke
// with the agent's own ElevenLabs voice, and nothing said so. The runtime says which holds (`ownVoice`), and choosing
// the lists clears the agent's own provider and voice (`voice.config.set` with `followLists`).

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    config: {} as Record<string, unknown>,
    ownVoice: false,
    request,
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
    connections: [{ provider: "openai", connected: true as const, liveCalls: true as const }],
    connected: ["openai"],
    api: state.api,
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";

beforeEach(() => {
  vi.clearAllMocks();
  state.config = {};
  state.ownVoice = false;
  state.request.mockImplementation(async (method: string, params: { followLists?: boolean; config?: Record<string, unknown> }) => {
    if (method === "voice.config.get") {
      return { ok: true, payload: { config: state.config, ownVoice: state.ownVoice, voiceEnabled: true } };
    }
    if (method === "voice.models") return { ok: true, payload: { revision: 1, providers: {} } };
    if (method === "voice.config.set") {
      if (params.followLists) {
        state.config = { ttsSpeed: state.config.ttsSpeed };
        state.ownVoice = false;
      }
      if (params.config) state.config = { ...state.config, ...params.config };
      return { ok: true, payload: { config: state.config, ownVoice: state.ownVoice } };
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
  const own = await waitFor(() => screen.getByRole("radio", { name: /Use this agent's own voice/ }));
  return { own, lists: screen.getByRole("radio", { name: /Follow the voice lists/ }) };
}

describe("where the agent's voice comes from", () => {
  it("shows an agent with its own voice as such, and choosing the lists clears it at once", async () => {
    state.config = { ttsProvider: "openai", ttsVoiceId: "marin", ttsSpeed: 1.1 };
    state.ownVoice = true;
    const { own, lists } = await renderEditor();
    expect(own).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("The voice below, whatever the voice lists say.")).toBeInTheDocument();

    fireEvent.click(lists);

    await waitFor(() => expect(lists).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("voice.config.set", { agentId: "ada", followLists: true });
  });

  it("shows an agent with no voice of its own following the lists, linking to Speech and Listening on calls", async () => {
    const { own, lists } = await renderEditor();
    expect(lists).toHaveAttribute("aria-checked", "true");
    expect(own).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("link", { name: "Speech" })).toHaveAttribute("href", "/admin/voice");
    expect(screen.getByRole("link", { name: "Listening on calls" })).toHaveAttribute(
      "href",
      "/admin/voice/transcription",
    );
  });

  it("asks for a voice before an agent following the lists has its own, and writes nothing until one is saved", async () => {
    const { own } = await renderEditor();

    fireEvent.click(own);

    await waitFor(() => expect(own).toHaveAttribute("aria-checked", "true"));
    expect(screen.getByText(/Choose a voice below and save it/)).toBeInTheDocument();
    expect(state.request).not.toHaveBeenCalledWith("voice.config.set", expect.anything());
  });

});

describe("while its calls are realtime", () => {
  it("folds the rest: Call mode first, then one closed row for spoken replies that says the choice, opening to it unchanged", async () => {
    state.config = { realtimeMode: true, ttsProvider: "openai", ttsVoiceId: "marin", ttsVoiceName: "Marin" };
    state.ownVoice = true;
    state.api.listProviderVoices.mockImplementation(async () => [
      { voiceId: "marin", name: "Marin", category: "built-in" },
      { voiceId: "alloy", name: "Alloy", category: "built-in" },
    ] as never);
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="ada" />
      </MemoryRouter>,
    );
    const mode = await screen.findByRole("group", { name: "Call mode" });
    expect(within(mode).getByRole("radio", { name: "Realtime" })).toHaveAttribute("aria-checked", "true");

    // Only Call mode shows; the source and the voices are folded away (kept, hidden), and nothing says "either way".
    const fold = screen.getByRole("button", { name: /Spoken replies \(outside calls\)/ });
    await waitFor(() => expect(document.querySelector('[data-voice-choice="alloy"]')).not.toBeNull());
    expect(screen.queryByRole("radio", { name: /Use this agent's own voice|Follow the voice lists/ })).toBeNull();
    expect(screen.getByTestId("agent-voice-list")).not.toBeVisible();
    expect(screen.queryByText(/either way/)).toBeNull();
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(fold).toHaveTextContent("Marin · OpenAI");
    // Call mode comes before the fold.
    expect(mode.compareDocumentPosition(fold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // A voice chosen and not saved is kept through folding, and the closed row says so.
    fireEvent.click(fold);
    expect(await screen.findByRole("radio", { name: /Use this agent's own voice/ })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("searchbox", { name: "Search voices" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Alloy/ }));
    fireEvent.click(fold);
    expect(fold).toHaveTextContent("Marin · OpenAI · Not saved");
    fireEvent.click(fold);
    expect(screen.getByRole("button", { name: /^Alloy/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Save" })).toBeVisible();
  });

  it("says an agent following the lists does so, and leaving Realtime shows the source and the voices again", async () => {
    state.config = { realtimeMode: true };
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="ada" />
      </MemoryRouter>,
    );
    const mode = await screen.findByRole("group", { name: "Call mode" });
    expect(screen.getByRole("button", { name: /Spoken replies/ })).toHaveTextContent("Follows the voice lists");

    fireEvent.click(within(mode).getByRole("radio", { name: "Listen, think, speak" }));

    await waitFor(() => expect(screen.getByRole("radio", { name: /Follow the voice lists/ })).toHaveAttribute("aria-checked", "true"));
    expect(screen.queryByRole("button", { name: /Spoken replies/ })).toBeNull();
    expect(screen.getByRole("radio", { name: /Use this agent's own voice/ })).toBeVisible();
  });
});

// The voice-routing plan, section 02: the agent's voice page shows, for each use, what it will use and which level
// decided, from the voice resolver (`voice.config.get` with `route`).
describe("what this agent uses now", () => {
  it("names each use's provider and the level that decided it, in the Voice Models page's words", async () => {
    // The provider's voices are not listed here (only OpenAI is connected in this file): the saved name is used.
    state.config = { ttsProvider: "elevenlabs", ttsVoiceId: "isla", ttsVoiceName: "Isla" };
    state.ownVoice = true;
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: { route?: boolean }) => {
      if (method === "voice.config.get" && params.route) {
        const step = (step: string, provider: string, decidedBy: string, voice?: string) => ({
          step,
          provider,
          decidedBy,
          ...(voice ? { voice } : {}),
        });
        return {
          ok: true,
          payload: {
            config: state.config,
            route: {
              answers: {
                call: {
                  mode: "chained",
                  steps: [step("listening", "elevenlabs", "agent"), step("speaking", "elevenlabs", "agent", "isla")],
                },
                "spoken-reply": { steps: [step("speaking", "elevenlabs", "agent")] },
                "audio-say": { steps: [step("speaking", "elevenlabs", "agent", "isla")] },
                transcription: { steps: [step("listening", "openai", "list")] },
              },
            },
          },
        };
      }
      return base?.(method, params);
    });
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="ada" />
      </MemoryRouter>,
    );
    const answers = await waitFor(() => {
      const found = document.querySelector("[data-agent-voice-answers]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(answers).toHaveTextContent("What this agent uses now");
    const use = (name: string) => answers.querySelector(`[data-voice-use="${name}"]`)?.textContent ?? "";
    expect(use("Calls (listening)")).toContain("ElevenLabs (its own setting)");
    expect(use("Calls (speaking)")).toContain("ElevenLabs, Isla (its own voice)");
    expect(use("Spoken replies")).toContain("ElevenLabs (its own voice)");
    expect(use("Voice notes")).toContain("OpenAI (the Transcription list)");
    // Audio clips go where spoken replies go, so they take no row of their own.
    expect(answers.querySelector('[data-voice-use="Audio and narration"]')).toBeNull();
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "ada", route: true });
  });
});
