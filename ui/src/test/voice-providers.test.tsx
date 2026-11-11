/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  credentials: [] as Array<{ credentialId: string; provider: string }>,
  voices: {} as Record<string, Array<{ voiceId: string; name: string; category?: string }>>,
  upsertCredential: vi.fn(async () => ({})),
  vaultCreate: vi.fn(async () => ({ item: { ref: "vault:fixture-ref" } })),
  config: {} as Record<string, unknown>,
  catalogue: null as unknown,
}));
state.gateway = { request: state.request };

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceCredentials", () => ({
  useVoiceCredentials: () => ({
    credentials: state.credentials,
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
vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({ create: state.vaultCreate, delete: vi.fn(async () => {}) }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import {
  callVoicesFor,
  takesAccountVoices,
  voiceKeyHelp,
  voiceProviderIds,
  voiceProviderLabel,
} from "@/lib/voice-providers";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { VoiceCredentialSetup } from "@/components/voice/VoiceCredentialSetup";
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
  state.credentials = [];
  state.voices = {};
  state.config = {};
  state.catalogue = null;
  state.upsertCredential.mockClear();
  state.vaultCreate.mockClear();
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
    expect(voiceProviderLabel("xai")).toBe("xAI");
    expect(voiceProviderLabel(THIRD)).toBe("Player One Fixture Voice");
  });

  it("says where xAI's key is made, and gives a provider it knows nothing about a plain line", () => {
    expect(voiceKeyHelp("xai")).toMatchObject({
      link: { href: "https://console.x.ai/team/default/api-keys", text: "API Keys page" },
      placeholder: "Paste your xAI API key",
    });
    expect(voiceKeyHelp("xai").tail).toContain("SuperGrok sign-in");
    expect(voiceKeyHelp(THIRD)).toEqual({
      lead: "Copy your Player One Fixture Voice API key and paste it below.",
      tail: "",
      placeholder: "Paste your Player One Fixture Voice API key",
    });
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

describe("the voice harness's key form", () => {
  function renderSetup() {
    return render(<VoiceCredentialSetup api={{ upsertCredential: state.upsertCredential }} onSaved={async () => {}} />);
  }

  it("offers voice.models' providers, ElevenLabs' and OpenAI's help as before", async () => {
    setVoiceModelsForTest(catalogue);
    renderSetup();
    const trigger = screen.getByRole("combobox", { name: "Voice provider" });
    expect(await optionsOf(trigger)).toEqual(["ElevenLabs", "OpenAI", "Player One Fixture Voice"]);

    expect(screen.getByRole("link", { name: "ElevenLabs" }).getAttribute("href")).toBe("https://elevenlabs.io");
    expect(screen.getByText(/account, copy your API key from the dashboard, and paste it below\./)).toBeTruthy();
    expect(screen.getByPlaceholderText("sk_...")).toBeTruthy();

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "OpenAI" }));
    expect(screen.getByRole("link", { name: "OpenAI dashboard" }).getAttribute("href")).toBe(
      "https://platform.openai.com/api-keys",
    );
    expect(screen.getByPlaceholderText("sk-...")).toBeTruthy();
  });

  it("is a notice and plain fields, so a failed save puts its error beside them and no box inside a box", async () => {
    setVoiceModelsForTest(catalogue);
    state.upsertCredential.mockRejectedValueOnce(new Error("The runtime refused the key."));
    const { container } = renderSetup();

    const notice = container.querySelector("[data-notice='warning']") as HTMLElement;
    expect(notice).toHaveTextContent("Voice setup required");
    expect(container.innerHTML).not.toMatch(/status-warn|border-\[hsl/);
    // The fields are not inside the notice, and nothing is wrapped in a tinted panel.
    expect(notice.contains(screen.getByRole("combobox", { name: "Voice provider" }))).toBe(false);
    expect(notice.contains(screen.getByPlaceholderText("sk_..."))).toBe(false);

    fireEvent.change(screen.getByPlaceholderText("sk_..."), { target: { value: "bad-key" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    const failure = await screen.findByText("The runtime refused the key.");
    expect(failure.closest("[data-notice='danger']")).not.toBeNull();
    for (const shown of container.querySelectorAll("[data-notice]")) {
      expect(shown.parentElement?.closest("[data-notice]")).toBeNull();
      expect(shown.parentElement?.closest("[class*='bg-[hsl(']")).toBeNull();
    }
  });

  it("stores a key for a provider beyond the two, under its own name", async () => {
    setVoiceModelsForTest(catalogue);
    renderSetup();
    const trigger = screen.getByRole("combobox", { name: "Voice provider" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Player One Fixture Voice" }));
    expect(screen.getByText(/Copy your Player One Fixture Voice API key and paste it below\./)).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText("Paste your Player One Fixture Voice API key"), {
      target: { value: "fixture-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() =>
      expect(state.upsertCredential).toHaveBeenCalledWith({ provider: THIRD, credentialRef: "vault:fixture-ref" }),
    );
    expect(state.vaultCreate).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Player One Fixture Voice voice credential", tags: ["voice", THIRD, "shared"] }),
      "fixture-key",
    );
  });
});

describe("an agent's voice list", () => {
  it("lists the voices of the agent's own provider", async () => {
    setVoiceModelsForTest(catalogue);
    state.config = { ttsProvider: THIRD };
    state.credentials = [
      { credentialId: "fixture-elevenlabs", provider: "elevenlabs" },
      { credentialId: "fixture-third", provider: THIRD },
    ];
    state.voices = {
      elevenlabs: [{ voiceId: "fixture-library-voice", name: "Fixture Library Voice" }],
      [THIRD]: [{ voiceId: "voice-a", name: "Fixture Voice A" }],
    };
    render(<AgentVoiceEditor agentId="fixture-agent" />);
    expect(await screen.findByText("Fixture Voice A")).toBeTruthy();
    expect(screen.queryByText("Fixture Library Voice")).toBeNull();
    expect(screen.getByPlaceholderText("Search Player One Fixture Voice voices")).toBeTruthy();
  });

  it("with no provider set, uses the first voice provider with a key in voice.models' order, and saves it with the voice", async () => {
    voiceModelsAre({ revision: 1, providers: { openai: voice, [THIRD]: voice, elevenlabs: voice } });
    state.credentials = [
      { credentialId: "fixture-elevenlabs", provider: "elevenlabs" },
      { credentialId: "fixture-third", provider: THIRD },
    ];
    state.voices = {
      elevenlabs: [{ voiceId: "fixture-library-voice", name: "Fixture Library Voice" }],
      [THIRD]: [{ voiceId: "voice-a", name: "Fixture Voice A" }],
    };
    render(<AgentVoiceEditor agentId="fixture-agent" />);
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
    state.credentials = [{ credentialId: "fixture-elevenlabs", provider: "elevenlabs" }];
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
    render(<AgentVoiceEditor agentId="fixture-agent" />);
    expect((await screen.findByRole("status")).textContent).toBe(message);

    fireEvent.click(await screen.findByText("Alice"));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("names the provider whose key is missing", async () => {
    setVoiceModelsForTest(catalogue);
    state.config = { ttsProvider: THIRD };
    state.credentials = [{ credentialId: "fixture-elevenlabs", provider: "elevenlabs" }];
    render(<AgentVoiceEditor agentId="fixture-agent" />);
    expect(await screen.findByText(/No Player One Fixture Voice credential found\./)).toBeTruthy();
  });
});
