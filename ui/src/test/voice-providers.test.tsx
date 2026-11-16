/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setVoiceModelsForTest, type VoiceModelCatalogue } from "@/gateway/voiceGatewayApi";
import { fixtureVoiceModels } from "@/test/helpers/models";

/**
 * The voice provider choices come from the runtime: the providers voice.models
 * lists (its voice call providers), so a provider the runtime gains appears
 * with no UI change. Here a fixture provider stands beside ElevenLabs and
 * OpenAI, whose texts stay as they were.
 */

const THIRD = "player-one-fixture-voice";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  gateway: null as unknown,
  // The voice providers whose connection serves voice (voice.connections), and any other's answer.
  connected: [] as string[],
  unconnected: [] as Array<{ provider: string; connected: false; reason: "needs-api-key" | "not-connected"; message: string }>,
  voices: {} as Record<string, Array<{ voiceId: string; name: string; category?: string }>>,
  config: {} as Record<string, unknown>,
  catalogue: null as unknown,
}));
state.gateway = { request: state.request, on: () => () => {} };

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: () => ({
    connections: [
      ...state.connected.map((provider) => ({ provider, connected: true as const })),
      ...state.unconnected,
    ],
    connected: state.connected,
    api: {
      listProviderVoices: vi.fn(async ({ provider }: { provider: string }) => state.voices[provider] ?? []),
    },
  }),
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: false,
    allProjects: false,
    ready: true,
    lastProjectId: "fixture-project",
    requireProjectId: () => "fixture-project",
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import {
  callVoicesFor,
  takesAccountVoices,
  voiceProviderIds,
  voiceProviderLabel,
} from "@/lib/voice-providers";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { VoiceConnectSetup } from "@/components/voice/VoiceConnectSetup";
import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";
import { VoiceSettingsProvider, useVoiceSettings } from "@/contexts/VoiceSettingsContext";

const voice = fixtureVoiceModels();
const realtime = voice.realtime.find((row) => row.id === voice.defaults["realtime-voice"])!;
const catalogue: VoiceModelCatalogue = {
  revision: 1,
  providers: { elevenlabs: voice, openai: voice, [THIRD]: voice },
};

/** Voice models in hand, and what voice.models answers when a page fetches them. */
function voiceModelsAre(models: VoiceModelCatalogue): void {
  state.catalogue = models;
  setVoiceModelsForTest(models);
}

// Radix Select scrolls its options into view and measures its trigger, which jsdom lacks.
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  localStorage.clear();
  setVoiceModelsForTest(null);
  state.connected = [];
  state.unconnected = [];
  state.voices = {};
  state.config = {};
  state.catalogue = null;
  state.request.mockReset().mockImplementation(async (method: string, params: { config?: Record<string, unknown> }) => {
    switch (method) {
      case "voice.models":
        return { ok: true, payload: state.catalogue ?? catalogue };
      case "voice.config.get":
        return { ok: true, payload: { config: state.config, voiceEnabled: true } };
      case "voice.config.set":
        state.config = { ...state.config, ...params.config };
        return { ok: true, payload: { config: state.config } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
  setVoiceModelsForTest(null);
  localStorage.clear();
  vi.unstubAllGlobals();
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

async function optionsOf(trigger: HTMLElement): Promise<string[]> {
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const list = await screen.findByRole("listbox");
  const options = within(list).getAllByRole("option").map((option) => option.textContent ?? "");
  fireEvent.keyDown(list, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
  return options;
}

describe("the voice providers' facts", () => {
  it("lists voice.models' providers in its order, and keeps a stored one it does not list", () => {
    expect(voiceProviderIds(catalogue)).toEqual(["elevenlabs", "openai", THIRD]);
    expect(voiceProviderIds(catalogue, "openai", "retired-voice-provider", "")).toEqual([
      "elevenlabs",
      "openai",
      THIRD,
      "retired-voice-provider",
    ]);
    expect(voiceProviderIds(null)).toEqual([]);
  });

  it("names the providers as people know them", () => {
    expect(voiceProviderLabel("elevenlabs")).toBe("ElevenLabs");
    expect(voiceProviderLabel("openai")).toBe("OpenAI");
    expect(voiceProviderLabel("xai")).toBe("xAI (Grok)");
    expect(voiceProviderLabel(THIRD)).toBe("Player One Fixture Voice");
  });

  it("reads from the catalogue whether a provider's voices are the account's, and which voices a call takes", () => {
    const fixed = { ...voice, speech: voice.speech.filter((row) => row.voices) };
    const models: VoiceModelCatalogue = { revision: 1, providers: { [THIRD]: voice, fixed } };
    expect(takesAccountVoices(models, THIRD)).toBe(true);
    expect(takesAccountVoices(models, "fixed")).toBe(false);
    expect([...(callVoicesFor(models, THIRD) ?? [])]).toEqual(realtime.voices.map((id) => id.toLowerCase()));
    expect(callVoicesFor(null, THIRD)).toBeUndefined();
  });
});

describe("the voice settings form's providers", () => {
  function Form() {
    const { settings, update } = useVoiceSettings();
    return <VoiceConfigurationForm value={settings} onChange={update} />;
  }

  it("offers every provider voice.models lists, for both directions", async () => {
    setVoiceModelsForTest(catalogue);
    render(
      <VoiceSettingsProvider>
        <Form />
      </VoiceSettingsProvider>,
    );
    const expected = ["ElevenLabs", "OpenAI", "Player One Fixture Voice"];
    expect(await optionsOf(document.getElementById("stt-provider")!)).toEqual(expected);
    expect(await optionsOf(document.getElementById("tts-provider")!)).toEqual(expected);
  });
});

describe("the stored voice settings follow the runtime's providers", () => {
  function Probe() {
    const { settings } = useVoiceSettings();
    return <output aria-label="Saved voice settings">{JSON.stringify(settings)}</output>;
  }

  function saved(): Record<string, unknown> {
    return JSON.parse(screen.getByLabelText("Saved voice settings").textContent ?? "{}");
  }

  it("moves a provider voice.models does not list to the first it does, once they are in hand", () => {
    localStorage.setItem(
      "aa:voice-settings",
      JSON.stringify({ sttProvider: "retired-voice-provider", ttsProvider: "retired-voice-provider" }),
    );
    render(
      <VoiceSettingsProvider>
        <Probe />
      </VoiceSettingsProvider>,
    );
    expect(saved()).toMatchObject({ sttProvider: "retired-voice-provider" });
    act(() => voiceModelsAre({ revision: 1, providers: { [THIRD]: voice, openai: voice } }));
    expect(saved()).toMatchObject({ sttProvider: THIRD, ttsProvider: THIRD });
  });

  it("keeps a voice the provider's Realtime model speaks, and clears one it does not", () => {
    setVoiceModelsForTest(catalogue);
    const own = realtime.voices.at(-1)!;
    localStorage.setItem("aa:voice-settings", JSON.stringify({ ttsProvider: THIRD, ttsVoiceId: own.toUpperCase() }));
    const first = render(
      <VoiceSettingsProvider>
        <Probe />
      </VoiceSettingsProvider>,
    );
    expect(saved()).toMatchObject({ ttsVoiceId: own });
    first.unmount();

    localStorage.setItem("aa:voice-settings", JSON.stringify({ ttsProvider: THIRD, ttsVoiceId: "not-a-voice" }));
    render(
      <VoiceSettingsProvider>
        <Probe />
      </VoiceSettingsProvider>,
    );
    // No voice the UI fills in for this provider: the runtime picks its own.
    expect(saved()).toMatchObject({ ttsVoiceId: "" });
  });
});

describe("the voice harness's connect notice", () => {
  // Voice keeps no key of its own (one-provider-connection, phase 6): the harness
  // sends the operator to the Accounts page, with no key field of its own.
  it("names the voice providers and links the Accounts page, with no key field", () => {
    const { container } = render(
      <MemoryRouter>
        <VoiceConnectSetup
          connections={[
            { provider: "elevenlabs", connected: false, reason: "not-connected", message: "ElevenLabs is not connected." },
            { provider: "openai", connected: false, reason: "not-connected", message: "OpenAI is not connected." },
          ]}
        />
      </MemoryRouter>,
    );
    const notice = container.querySelector("[data-voice-connect-setup]") as HTMLElement;
    expect(notice).toHaveTextContent("Connect a voice provider");
    expect(notice).toHaveTextContent("Connect ElevenLabs or OpenAI on the Accounts page");
    expect(within(notice).getByRole("link", { name: "Accounts page" }).getAttribute("href")).toBe("/admin/accounts");
    expect(container.querySelector("input")).toBeNull();
    // A plain "not connected" is said once, by the notice itself.
    expect(notice).not.toHaveTextContent("ElevenLabs is not connected.");
  });

  it("says why a provider connected in a way voice cannot use does not serve", () => {
    const message = "OpenAI is connected by a sign-in, and this needs an API key.";
    render(
      <MemoryRouter>
        <VoiceConnectSetup connections={[{ provider: "openai", connected: false, reason: "needs-api-key", message }]} />
      </MemoryRouter>,
    );
    expect(screen.getByText(message)).toBeTruthy();
  });
});

describe("an agent's voice list", () => {
  it("lists the voices of the agent's own provider", async () => {
    setVoiceModelsForTest(catalogue);
    state.config = { ttsProvider: THIRD };
    state.connected = ["elevenlabs", THIRD];
    state.voices = {
      elevenlabs: [{ voiceId: "fixture-library-voice", name: "Fixture Library Voice" }],
      [THIRD]: [{ voiceId: "voice-a", name: "Fixture Voice A" }],
    };
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="fixture-agent" />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Fixture Voice A")).toBeTruthy();
    expect(screen.queryByText("Fixture Library Voice")).toBeNull();
    expect(screen.getByPlaceholderText("Search Player One Fixture Voice voices")).toBeTruthy();
  });

  it("with no provider set, uses the first connected voice provider in voice.models' order, and saves it with the voice", async () => {
    voiceModelsAre({ revision: 1, providers: { openai: voice, [THIRD]: voice, elevenlabs: voice } });
    state.connected = ["elevenlabs", THIRD];
    state.voices = {
      elevenlabs: [{ voiceId: "fixture-library-voice", name: "Fixture Library Voice" }],
      [THIRD]: [{ voiceId: "voice-a", name: "Fixture Voice A" }],
    };
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="fixture-agent" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByText("Fixture Voice A"));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("voice.config.set", {
        agentId: "fixture-agent",
        config: { ttsProvider: THIRD, ttsVoiceId: "voice-a", ttsVoiceName: "Fixture Voice A" },
      }),
    );
  });

  it("says when the account's plan cannot use the saved voice, and stops once another voice is saved", async () => {
    // The runtime's answer to voice.config.get with checkPlan for a Voice
    // Library voice on a free ElevenLabs plan.
    setVoiceModelsForTest(catalogue);
    const message = "Your ElevenLabs plan can't use the voice \"Nina\" through the API.";
    state.config = { ttsProvider: "elevenlabs", ttsVoiceId: "voice-nina", ttsVoiceName: "Nina" };
    state.connected = ["elevenlabs"];
    state.voices = {
      elevenlabs: [
        { voiceId: "voice-nina", name: "Nina", category: "professional" },
        { voiceId: "voice-alice", name: "Alice", category: "premade" },
      ],
    };
    const base = state.request.getMockImplementation()!;
    state.request.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "voice.config.get" && params.checkPlan === true
        ? { ok: true, payload: { config: state.config, voiceEnabled: true, voicePlan: { refused: true, voiceId: "voice-nina", message } } }
        : base(method, params as never),
    );
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="fixture-agent" />
      </MemoryRouter>,
    );
    expect((await screen.findByRole("status")).textContent).toBe(message);

    fireEvent.click(await screen.findByText("Alice"));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("says why the agent's provider cannot serve, with the way to the Accounts page", async () => {
    setVoiceModelsForTest(catalogue);
    state.config = { ttsProvider: THIRD };
    state.connected = ["elevenlabs"];
    state.unconnected = [
      {
        provider: THIRD,
        connected: false,
        reason: "needs-api-key",
        message: "Player One Fixture Voice is connected by a sign-in, and this needs an API key.",
      },
    ];
    render(
      <MemoryRouter>
        <AgentVoiceEditor agentId="fixture-agent" />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Player One Fixture Voice is connected by a sign-in/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Accounts page" }).getAttribute("href")).toBe("/admin/accounts");
  });
});
