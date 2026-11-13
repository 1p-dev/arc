/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeAnswer, PurposeProvider } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

/**
 * Admin > Voice Models, in the admin model pages' layout. The Models tab lists the
 * voice models `models.purposes` offers, one pick per voice provider (files:
 * one for the installation), and a pick writes the setting the runtime reads.
 * The Health and agents tab shows each agent's own voice. Rows, providers and
 * voices are the fixture's; a second voice provider is the fixture's own
 * provider copied under a fixture id.
 */

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
  purposes: null as unknown,
  agents: [] as Array<{ id: string; name?: string }>,
  voiceConfigs: {} as Record<string, Record<string, unknown>>,
  voicePlans: {} as Record<string, Record<string, unknown>>,
  voiceConfigParams: [] as Array<Record<string, unknown>>,
  // The voice providers whose connection serves voice (voice.connections).
  connected: [] as string[],
  providerVoices: {} as Record<string, Array<Record<string, unknown>>>,
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.agents }));

import { VoiceModelsSection } from "@/components/settings/VoiceModelsSection";
import { VoiceAgentsSection } from "@/components/settings/VoiceAgentsSection";
import { VOICE_SUB_TABS, voiceSubTabFromPath } from "@/components/settings/voice-tabs";
import { settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";

const SECOND = "player-one-fixture-voice-b";

function purposes(): ModelPurposes {
  return state.purposes as ModelPurposes;
}

function answer(purpose: keyof ModelPurposes["purposes"]): PurposeAnswer {
  return purposes().purposes[purpose];
}

/** The fixture's one voice provider for a purpose. */
function voiceProvider(purpose: keyof ModelPurposes["purposes"]): PurposeProvider {
  return answer(purpose).providers[0];
}

function rowName(provider: PurposeProvider, id: string): string {
  return provider.rows.find((row) => row.id === id)!.name;
}

function patches(): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => JSON.parse((params as { raw: string }).raw) as Record<string, unknown>);
}

function cardFor(list: HTMLElement, provider: string, id: string): HTMLButtonElement {
  return list.querySelector(`[data-choice="${provider}/${id}"]`) as HTMLButtonElement;
}

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  state.agents = [];
  state.voiceConfigs = {};
  state.voicePlans = {};
  state.voiceConfigParams = [];
  state.connected = [];
  state.providerVoices = {};
  state.gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: {} } };
      case "config.patch":
        return { ok: true, payload: { ok: true } };
      case "voice.config.get": {
        state.voiceConfigParams.push(params);
        const voicePlan = params.checkPlan === true ? state.voicePlans[params.agentId as string] : undefined;
        return {
          ok: true,
          payload: { config: state.voiceConfigs[params.agentId as string] ?? {}, ...(voicePlan ? { voicePlan } : {}) },
        };
      }
      case "voice.connections":
        return { ok: true, payload: { providers: state.connected.map((provider) => ({ provider, connected: true })) } };
      case "voice.provider.listVoices":
        return { ok: true, payload: { voices: state.providerVoices[params.provider as string] ?? [] } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
});

function renderModels() {
  return render(
    <MemoryRouter>
      <VoiceModelsSection />
    </MemoryRouter>,
  );
}

describe("Admin > Voice Models tabs", () => {
  it("gives Models and Health and agents a route each", () => {
    expect(VOICE_SUB_TABS.map(({ key, path }) => ({ key, path }))).toEqual([
      { key: "models", path: "/admin/voice" },
      { key: "health", path: "/admin/voice/health" },
    ]);
    expect(voiceSubTabFromPath("/admin/voice")).toBe("models");
    expect(voiceSubTabFromPath("/admin/voice/health")).toBe("health");
    expect(voiceSubTabFromPath("/admin/voice/unknown")).toBe("models");
  });
});

describe("Admin > Voice Models > Models: one pick per voice provider", () => {
  it("lists each voice provider's rows, the default marked and the saved pick in use", async () => {
    const speech = voiceProvider("speech");
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Spoken reply models" }));
    for (const row of speech.rows) {
      expect(cardFor(list, speech.provider, row.id)).toBeTruthy();
    }
    expect(within(cardFor(list, speech.provider, speech.default!)).getByText("Default")).toBeTruthy();
    // The fixture saves a speech pick that is not the default: that card is the one in use.
    expect(speech.current?.row).not.toBe(speech.default);
    expect(cardFor(list, speech.provider, speech.current!.row!).getAttribute("aria-pressed")).toBe("true");
    expect(cardFor(list, speech.provider, speech.default!).getAttribute("aria-pressed")).toBe("false");
    // No Automatic card: a voice job runs on the agent's own provider.
    expect(within(list).queryByRole("button", { name: /^Automatic/ })).toBeNull();
  });

  it("writes the provider's pick to agents.defaults.voiceModels, and picking the default clears it", async () => {
    const speech = voiceProvider("speech");
    const other = speech.rows.find((row) => row.id !== speech.default && row.id !== speech.current?.row)!;
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Spoken reply models" }));

    fireEvent.click(cardFor(list, speech.provider, other.id));
    await waitFor(() =>
      expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { speech: { [speech.provider]: other.id } } } } }]),
    );
    expect(state.gateway.request).toHaveBeenCalledWith("config.patch", expect.objectContaining({ baseHash: "hash-1" }));

    await waitFor(() => expect(cardFor(list, speech.provider, speech.default!).disabled).toBe(false));
    fireEvent.click(cardFor(list, speech.provider, speech.default!));
    await waitFor(() =>
      expect(patches()[1]).toEqual({ agents: { defaults: { voiceModels: { speech: { [speech.provider]: null } } } } }),
    );
  });

  it("says when a saved pick was replaced by its successor, and shows the successor in use", async () => {
    const narration = voiceProvider("narration");
    expect(narration.current?.status).toBe("replaced");
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Narration models" }));
    expect(
      screen.getByText(new RegExp(`the saved ${narration.current!.saved} was replaced by ${rowName(narration, narration.current!.row!)}`)),
    ).toBeTruthy();
    expect(cardFor(list, narration.provider, narration.current!.row!).getAttribute("aria-pressed")).toBe("true");
  });

  it("gives a second voice provider its own pick, in use at its default", async () => {
    const speech = voiceProvider("speech");
    answer("speech").providers.push({ ...structuredClone(speech), provider: SECOND, current: undefined });
    const other = speech.rows.find((row) => row.id !== speech.default)!;
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Spoken reply models" }));

    // Each provider's own card is in use: the first's saved pick, the second's default.
    expect(cardFor(list, speech.provider, speech.current!.row!).getAttribute("aria-pressed")).toBe("true");
    expect(cardFor(list, SECOND, speech.default!).getAttribute("aria-pressed")).toBe("true");
    expect(cardFor(list, SECOND, speech.current!.row!).getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(cardFor(list, SECOND, other.id));
    await waitFor(() =>
      expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { speech: { [SECOND]: other.id } } } } }]),
    );
  });

  it("greys out a provider whose connection cannot serve voice, says why, and links the Providers page", async () => {
    // Voice runs on the provider's connection (one-provider-connection, phase 6): no voice key of its own.
    const speech = voiceProvider("speech");
    Object.assign(speech, { usable: false, reason: "needs-api-key" });
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Spoken reply models" }));
    const choice = cardFor(list, speech.provider, speech.default!);
    expect(choice.disabled).toBe(true);
    const group = choice.closest("section") as HTMLElement;
    expect(within(group).getByText(/Connected by a sign-in\. Add an API key to it on the Providers page\./)).toBeTruthy();
    expect(within(group).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/admin/providers");
    expect(within(group).queryByText(/own key/)).toBeNull();
    fireEvent.click(choice);
    expect(patches()).toEqual([]);
  });

  it("marks a spoken-reply model live calls cannot speak with, and still offers it", async () => {
    const speech = voiceProvider("speech");
    const off = speech.rows.find((row) => row.id !== speech.default)!;
    off.liveCalls = false;
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Spoken reply models" }));
    const mark = "Not on live calls, which speak with the default";
    expect(within(cardFor(list, speech.provider, off.id)).getByText(mark)).toBeTruthy();
    expect(within(cardFor(list, speech.provider, speech.default!)).queryByText(/Not on live calls/)).toBeNull();
  });

  it("offers live calls only the models that stream", async () => {
    const live = voiceProvider("realtime-transcription");
    const files = voiceProvider("transcription");
    const fileOnly = files.rows.find((row) => row.realtime === false)!;
    expect(live.rows.every((row) => row.realtime === true)).toBe(true);
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Live call transcription models" }));
    for (const row of live.rows) expect(cardFor(list, live.provider, row.id)).toBeTruthy();
    expect(cardFor(list, live.provider, fileOnly.id)).toBeNull();
    fireEvent.click(cardFor(list, live.provider, live.default!));
    // The default is already in use: nothing to write.
    expect(patches()).toEqual([]);
  });

  it("says Fast voice is each agent's own switch, and writes its model per provider", async () => {
    const realtime = voiceProvider("realtime-voice");
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "Fast voice models" }));
    expect(screen.getByText(/each agent's own switch, off by default/)).toBeTruthy();
    expect(screen.getByText(/choosing a model here switches nothing on/)).toBeTruthy();
    expect(cardFor(list, realtime.provider, realtime.default!).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("Admin > Voice Models > Models: files, one pick for the installation", () => {
  it("writes tools.media.audio.models with the picked provider entry, and clears it for Automatic", async () => {
    const files = voiceProvider("transcription");
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "File transcription models" }));
    expect(within(list).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(cardFor(list, files.provider, files.default!));
    await waitFor(() =>
      expect(patches()).toEqual([
        { tools: { media: { audio: { models: [{ provider: files.provider, model: files.default }] } } } },
      ]),
    );
    await waitFor(() =>
      expect((within(list).getByRole("button", { name: /^Automatic/ }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(within(list).getByRole("button", { name: /^Automatic/ }));
    await waitFor(() => expect(patches()[1]).toEqual({ tools: { media: { audio: { models: null } } } }));
  });

  it("shows Player One Provider first, labelled Included, and selected while the operator has chosen nothing", async () => {
    // What models.purposes answers on an instance the platform gives its voice key.
    answer("transcription").providers.unshift({
      provider: "player-one-voice",
      label: "Player One Provider",
      accountKind: "included",
      rows: [{ id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo", realtime: false }],
      default: "whisper-large-v3-turbo",
      usable: true,
      current: { saved: "whisper-large-v3-turbo", row: "whisper-large-v3-turbo", status: "current" },
    });
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "File transcription models" }));
    const [first] = within(list).getAllByRole("region");
    expect(first.getAttribute("aria-label")).toBe("Player One Provider");
    expect(within(first).getByText("Included")).toBeTruthy();
    // The one account-kind label, not a badge of its own.
    expect(first.querySelector('[data-account-kind="included"]')).not.toBeNull();
    // Never Groq, and never the key: the name is the platform's.
    expect(within(list).queryByText(/groq/i)).toBeNull();
    expect(cardFor(list, "player-one-voice", "whisper-large-v3-turbo").getAttribute("aria-pressed")).toBe("true");
    expect(within(list).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("offers only providers the operator has connected, each labelled with its account kind", async () => {
    const files = voiceProvider("transcription");
    const copy = (provider: string, extra: Partial<PurposeProvider>): PurposeProvider => ({
      ...structuredClone(files),
      provider,
      ...extra,
    });
    // As models.purposes answers for a signed-in provider, one never connected, and one connected but switched off.
    answer("transcription").providers.push(
      copy("player-one-fixture-subscribed", { accountKind: "subscription" }),
      copy("player-one-fixture-unconnected", { usable: false, reason: "not-connected", accountKind: "api" }),
      copy("player-one-fixture-switched-off", { usable: false, reason: "switched-off", accountKind: "api" }),
    );
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "File transcription models" }));

    const own = cardFor(list, files.provider, files.default!).closest("section") as HTMLElement;
    expect(within(own).getByText("API")).toBeTruthy();
    const subscribed = cardFor(list, "player-one-fixture-subscribed", files.default!);
    expect(subscribed.disabled).toBe(false);
    expect(within(subscribed.closest("section") as HTMLElement).getByText("Subscription")).toBeTruthy();

    // Never connected: not offered at all.
    expect(cardFor(list, "player-one-fixture-unconnected", files.default!)).toBeNull();
    // Connected but switched off: still shown, greyed, and says why.
    const off = cardFor(list, "player-one-fixture-switched-off", files.default!);
    expect(off.disabled).toBe(true);
    expect(within(off.closest("section") as HTMLElement).getByText("Switched off.")).toBeTruthy();
  });

  it("keeps the provider holding the saved pick in view after it is disconnected", async () => {
    const files = voiceProvider("transcription");
    answer("transcription").providers.push({
      ...structuredClone(files),
      provider: "player-one-fixture-unconnected",
      usable: false,
      reason: "not-connected",
      current: { saved: files.default!, row: files.default!, status: "current" },
    });
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "File transcription models" }));
    const saved = cardFor(list, "player-one-fixture-unconnected", files.default!);
    expect(saved).toBeTruthy();
    expect(saved.getAttribute("aria-pressed")).toBe("true");
    expect(within(list).getByRole("button", { name: /^Automatic/ }).getAttribute("aria-pressed")).toBe("false");
  });

  it("asks before replacing a hand-made audio list, and writes only on Replace", async () => {
    const files = voiceProvider("transcription");
    answer("transcription").custom = true;
    renderModels();
    const list = await waitFor(() => screen.getByRole("group", { name: "File transcription models" }));
    expect(screen.getByText(/lists its own audio models in its config/)).toBeTruthy();

    fireEvent.click(cardFor(list, files.provider, files.default!));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Replace the audio models in the config?")).toBeTruthy();
    expect(patches()).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Replace" }));
    await waitFor(() =>
      expect(patches()).toEqual([
        { tools: { media: { audio: { models: [{ provider: files.provider, model: files.default }] } } } },
      ]),
    );
  });
});

describe("Admin > Voice Models > Health and agents: each agent's voice", () => {
  function renderAgents() {
    return render(
      <MemoryRouter>
        <VoiceAgentsSection />
      </MemoryRouter>,
    );
  }

  it("lists each agent's voice, its own model pins and Fast voice, linking to the agent's voice page", async () => {
    const speech = voiceProvider("speech");
    const voice = speech.rows.find((row) => row.voices?.length)!.voices![0];
    state.agents = [
      { id: "fixture-agent-a", name: "Fixture Agent A" },
      { id: "fixture-agent-b", name: "Fixture Agent B" },
    ];
    state.voiceConfigs = {
      "fixture-agent-a": {
        ttsProvider: speech.provider,
        ttsVoiceId: voice,
        ttsVoiceName: "Fixture Voice",
        ttsModel: speech.default,
        realtimeMode: true,
      },
    };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    await waitFor(() => expect(within(table).getByText("Fixture Voice")).toBeTruthy());
    const [, first, second] = within(table).getAllByRole("row");

    expect(within(first).getByRole("link", { name: "Fixture Agent A" }).getAttribute("href")).toBe(
      settingsSubTabPath("fixture-agent-a", "voice"),
    );
    expect(within(first).getByText(speech.default!)).toBeTruthy();
    expect(within(first).getByText("Follows the defaults")).toBeTruthy();
    expect(within(first).getByText("On")).toBeTruthy();

    expect(within(second).getByText("No voice set")).toBeTruthy();
    expect(within(second).getAllByText("Follows the defaults")).toHaveLength(2);
    expect(within(second).getByText("Off")).toBeTruthy();
  });

  it("says when the account's plan cannot use an agent's voice, with what to do", async () => {
    // The runtime's words for a free ElevenLabs plan and a Voice Library voice
    // (voice.config.get with checkPlan); the table shows them under the voice.
    const speech = voiceProvider("speech");
    const message =
      "Your ElevenLabs plan can't use the voice \"Nina\" through the API: it is a Voice Library voice, and the free plan speaks only ElevenLabs' premade voices.";
    state.agents = [
      { id: "fixture-agent-a", name: "Fixture Agent A" },
      { id: "fixture-agent-b", name: "Fixture Agent B" },
    ];
    state.voiceConfigs = {
      "fixture-agent-a": { ttsProvider: speech.provider, ttsVoiceId: "voice-nina", ttsVoiceName: "Nina" },
      "fixture-agent-b": { ttsProvider: speech.provider, ttsVoiceId: "voice-alice", ttsVoiceName: "Alice" },
    };
    state.voicePlans = {
      "fixture-agent-a": { refused: true, voiceId: "voice-nina", message },
      "fixture-agent-b": { refused: false },
    };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    await waitFor(() => expect(within(table).getByText("Nina")).toBeTruthy());
    const [, first, second] = within(table).getAllByRole("row");

    expect(within(first).getByRole("status").textContent).toBe(message);
    expect(within(second).queryByRole("status")).toBeNull();
    expect(state.voiceConfigParams.every((params) => params.checkPlan === true)).toBe(true);
  });

  it("says what kind of account each agent's voice runs on, and nothing where the list gives no kind", async () => {
    const speech = voiceProvider("speech");
    state.agents = [
      { id: "fixture-agent-a", name: "Fixture Agent A" },
      { id: "fixture-agent-b", name: "Fixture Agent B" },
    ];
    state.voiceConfigs = {
      "fixture-agent-a": { ttsProvider: speech.provider, ttsVoiceName: "Fixture Voice" },
      "fixture-agent-b": { ttsProvider: "player-one-fixture-voice-unlisted", ttsVoiceName: "Other Voice" },
    };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    await waitFor(() => expect(within(table).getByText("Fixture Voice")).toBeTruthy());
    const [, first, second] = within(table).getAllByRole("row");
    // A live call's voice reads a key of its own, so it is that key's kind (the runtime's answer on the fixture).
    expect(speech.accountKind).toBe("api");
    expect(first.querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(second.querySelector("[data-account-kind]")).toBeNull();
  });

  it("shows the gender and accent the catalogue states for a fixed voice", async () => {
    const speech = voiceProvider("speech");
    const row = speech.rows.find((entry) => entry.voices?.length)!;
    const voice = row.voices![0];
    row.voiceDetails = { [voice]: { gender: "female", accent: "Fixture accent" } };
    state.agents = [{ id: "fixture-agent-a", name: "Fixture Agent A" }];
    state.voiceConfigs = { "fixture-agent-a": { ttsProvider: speech.provider, ttsVoiceId: voice } };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    await waitFor(() => expect(within(table).getByText(/female · Fixture accent/)).toBeTruthy());
  });

  it("shows the account's own labels for a library voice, and nothing where none are stated", async () => {
    const library = "player-one-fixture-voice-library";
    state.agents = [
      { id: "fixture-agent-a", name: "Fixture Agent A" },
      { id: "fixture-agent-b", name: "Fixture Agent B" },
    ];
    state.voiceConfigs = {
      "fixture-agent-a": { ttsProvider: library, ttsVoiceId: "fixture-library-voice", ttsVoiceName: "Library Voice" },
      "fixture-agent-b": { ttsProvider: library, ttsVoiceId: "fixture-plain-voice", ttsVoiceName: "Plain Voice" },
    };
    state.connected = [library];
    state.providerVoices = {
      [library]: [
        { voiceId: "fixture-library-voice", name: "Library Voice", gender: "male", accent: "Fixture accent" },
        { voiceId: "fixture-plain-voice", name: "Plain Voice" },
      ],
    };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    await waitFor(() => expect(within(table).getByText(/male · Fixture accent/)).toBeTruthy());
    expect(state.gateway.request).toHaveBeenCalledWith("voice.provider.listVoices", { provider: library });
    const plain = within(table).getByText("Plain Voice").closest("td") as HTMLElement;
    expect(plain.textContent).not.toContain("·");
  });
});
