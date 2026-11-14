/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeAnswer, PurposeLists, PurposeProvider } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin > Voice Models, in the admin model pages' layout. The Models tab lists the
 * voice models `models.purposes` offers, one pick per voice provider (files:
 * two lists, the chain every transcription follows), and a pick writes the setting the runtime reads.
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

describe("Admin > Voice Models > Models: files, two lists for the installation", () => {
  const PLATFORM = listRow({
    key: "player-one-voice/whisper-large-v3-turbo",
    provider: "player-one-voice",
    id: "whisper-large-v3-turbo",
    name: "Whisper Large v3 Turbo",
    label: "Player One Provider",
    accountKind: "included",
  });
  const OWN = listRow({
    key: "player-one-fixture-l6/transcribe-file",
    provider: "player-one-fixture-l6",
    id: "transcribe-file",
    name: "Fixture Transcribe File",
    accountKind: "api",
  });
  const SPARE = listRow({
    key: "player-one-fixture-b/transcribe-b",
    provider: "player-one-fixture-b",
    id: "transcribe-b",
    name: "Fixture Transcribe B",
    accountKind: "api",
  });

  function setLists(lists: PurposeLists) {
    answer("transcription").lists = lists;
  }
  const files = () =>
    within(screen.getByRole("region", { name: "Transcription: files" })).getByRole("list", { name: "Routable" });
  const keys = (list: HTMLElement) => [...list.querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"));
  const rowOf = (key: string) =>
    (document.querySelector(`[data-list-row="${key}"]`) as HTMLElement).closest('[role="listitem"]') as HTMLElement;
  const calls = (method: string) =>
    state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);

  beforeEach(() => {
    setLists(kindLists([PLATFORM, OWN], [SPARE]));
    state.gateway.request.mockImplementation(
      ((impl) => async (method: string, params: Record<string, unknown>) =>
        method === "routing.kind.set" || method === "routing.kind.reset" ? { ok: true, payload: { ok: true } } : impl(method, params))(
        state.gateway.request.getMockImplementation() as (method: string, params: Record<string, unknown>) => Promise<unknown>,
      ),
    );
  });

  async function renderFiles() {
    renderModels();
    await waitFor(() => screen.getByRole("heading", { name: "Transcription: files" }));
    return await waitFor(() => files());
  }

  it("shows the one chain in order, Player One Provider first and labelled Included, and no Automatic card", async () => {
    const list = await renderFiles();
    expect(keys(list)).toEqual(["player-one-voice/whisper-large-v3-turbo", "player-one-fixture-l6/transcribe-file"]);
    const first = rowOf(PLATFORM.key);
    expect(within(first).getByText("Included")).toBeTruthy();
    expect(first.querySelector('[data-account-kind="included"]')).not.toBeNull();
    expect(within(first).getByText("Player One Provider")).toBeTruthy();
    expect(within(rowOf(OWN.key)).getByText("API")).toBeTruthy();
    expect(within(
        within(screen.getByRole("region", { name: "Transcription: files" })).getByRole("list", { name: "Not routable" }),
      ).getByText("Fixture Transcribe B")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "File transcription models" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Automatic/ })).toBeNull();
    expect(within(first).queryByText(/groq/i)).toBeNull();
  });

  it("greys a provider that is not connected or is switched off, with the reason", async () => {
    setLists(
      kindLists(
        [listRow({ ...PLATFORM, usable: false, reason: "switched-off" }), listRow({ ...OWN, usable: false, reason: "not-connected" })],
        [],
      ),
    );
    await renderFiles();
    expect(within(rowOf(PLATFORM.key)).getByText(/^Switched off\./)).toBeTruthy();
    expect(within(rowOf(OWN.key)).getByText(/^Not connected\./)).toBeTruthy();
  });

  it("writes both lists of transcription when a model is moved, and writes no config", async () => {
    await renderFiles();
    fireEvent.click(within(rowOf(OWN.key)).getByRole("button", { name: /^Move up \(higher priority\)/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([
        {
          kind: "transcription",
          routable: ["player-one-fixture-l6/transcribe-file", "player-one-voice/whisper-large-v3-turbo"],
          notRoutable: ["player-one-fixture-b/transcribe-b"],
        },
      ]),
    );
    expect(patches()).toEqual([]);
  });

  it("resets to the default order through routing.kind.reset, offered once something is placed", async () => {
    await renderFiles();
    expect(screen.queryByRole("button", { name: "Reset to the default order" })).toBeNull();
    cleanup();
    setLists(kindLists([PLATFORM, OWN], [SPARE], true));
    await renderFiles();
    fireEvent.click(screen.getByRole("button", { name: "Reset to the default order" }));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "transcription" }]));
    expect(patches()).toEqual([]);
  });

  it("says when the config lists command-line transcribers that run first, and never asks to replace them", async () => {
    answer("transcription").custom = true;
    await renderFiles();
    expect(screen.getByText(/lists command-line transcribers in its config/)).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("Admin > Voice Models > Models: spoken replies, one list of providers (phase 6)", () => {
  const VOICE = listRow({
    key: "fixture-voice",
    provider: "player-one-fixture-l6",
    settingId: "fixture-voice",
    name: "Fixture Voice",
    label: "Fixture Voice",
    accountKind: "api",
  });
  const FREE = listRow({ key: "microsoft", provider: "microsoft", name: "Microsoft", label: "Microsoft" });
  const calls = (method: string) =>
    state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);

  beforeEach(() => {
    state.gateway.request.mockImplementation(
      ((impl) => async (method: string, params: Record<string, unknown>) =>
        method === "routing.kind.set" || method === "routing.kind.reset" ? { ok: true, payload: { ok: true } } : impl(method, params))(
        state.gateway.request.getMockImplementation() as (method: string, params: Record<string, unknown>) => Promise<unknown>,
      ),
    );
  });

  async function renderSpeech() {
    renderModels();
    const region = await waitFor(() => screen.getByRole("region", { name: "Spoken replies" }));
    return await waitFor(() => within(region).getByRole("list", { name: "Routable" }));
  }
  const rowOf = (key: string) =>
    (document.querySelector(`[data-list-row="${key}"]`) as HTMLElement).closest('[role="listitem"]') as HTMLElement;

  it("draws the providers in the order they speak, the free Microsoft voice last, above each provider's model pick", async () => {
    answer("speech").lists = kindLists([VOICE, FREE]);
    const list = await renderSpeech();
    expect([...list.querySelectorAll("[data-list-row]")].map((node) => node.getAttribute("data-list-row"))).toEqual([
      "fixture-voice",
      "microsoft",
    ]);
    expect(within(rowOf("microsoft")).getByText("Microsoft")).toBeTruthy();
    // The model each provider speaks with stays on the page, one pick for each.
    expect(screen.getByRole("group", { name: "Spoken reply models" })).toBeTruthy();
    expect(screen.getByText(/An agent with a voice of its own speaks on that voice's provider/)).toBeTruthy();
  });

  it("writes both lists of spoken-replies when a provider is moved, and writes no config", async () => {
    answer("speech").lists = kindLists([VOICE, FREE]);
    await renderSpeech();
    fireEvent.click(within(rowOf("microsoft")).getByRole("button", { name: /^Move up \(higher priority\)/ }));
    await waitFor(() =>
      expect(calls("routing.kind.set")).toEqual([{ kind: "spoken-replies", routable: ["microsoft", "fixture-voice"], notRoutable: [] }]),
    );
    expect(patches()).toEqual([]);
  });

  it("greys a provider that cannot serve with the reason, and keeps it in its place", async () => {
    answer("speech").lists = kindLists([listRow({ ...VOICE, usable: false, reason: "not-connected" }), FREE]);
    await renderSpeech();
    expect(within(rowOf("fixture-voice")).getByText(/^Not connected\./)).toBeTruthy();
    expect(within(rowOf("microsoft")).queryByText(/^Not connected\./)).toBeNull();
  });

  it("resets to the default order through routing.kind.reset once something is placed", async () => {
    answer("speech").lists = kindLists([FREE, VOICE], [], true);
    await renderSpeech();
    fireEvent.click(screen.getByRole("button", { name: "Reset to the default order" }));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "spoken-replies" }]));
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
