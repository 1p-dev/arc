/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurpose, ModelPurposes, PurposeAnswer, PurposeProvider } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";
import { hasRow, keysIn, lowerList, moveDown, moveEarlier, moveUp, rightNow, rowOf, upperList } from "@/test/helpers/kind-page";

/**
 * Admin > Voice Models: a tab for each kind of voice use, each its own route and
 * its own routing list (the routing experience, section 05, frame 5): Speech
 * (`/admin/voice`, spoken replies, with the model each provider speaks with on
 * its row and narration under the list), Transcription
 * (`/admin/voice/transcription`) and Live calls (`/admin/voice/calls`, with the
 * models each provider listens and speaks with on its row and Realtime under
 * the list, then each agent's voice and calls), then Health. Rows, providers and voices are the
 * fixture's.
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
  // Each agent's voice route (voice.config.get with route), the runtime's answer.
  voiceRoutes: {} as Record<string, Record<string, unknown>>,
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
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));

import AdminRouting from "@/pages/admin/AdminRouting";
import { VoiceAgentsSection } from "@/components/settings/VoiceAgentsSection";
import { ROUTING_VOICE_SUB_TABS } from "@/components/settings/routing-tabs";
import { VOICE_SUB_TABS, voiceSubTabFromPath } from "@/components/settings/voice-tabs";
import { adminRouteForLegacyPath } from "@/lib/legacy-routes";
import { voiceUseLabels } from "@/components/settings/model-lists/voice-uses";
import { settingsSubTabPath } from "@/pages/agents/agent-settings-tabs";
import { expectOpensOnGroup } from "@/test/helpers/add-account";

function purposes(): ModelPurposes {
  return state.purposes as ModelPurposes;
}

function answer(purpose: ModelPurpose): PurposeAnswer {
  return purposes().purposes[purpose];
}

/** The fixture's one voice provider for a purpose. */
function voiceProvider(purpose: ModelPurpose): PurposeProvider {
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

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  state.agents = [];
  state.voiceConfigs = {};
  state.voicePlans = {};
  state.voiceRoutes = {};
  state.voiceConfigParams = [];
  state.connected = [];
  state.providerVoices = {};
  state.gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "providers.testAccount":
        return {
          ok: true,
          payload: {
            result: {
              ok: true,
              provider: (params as { provider: string }).provider,
              via: "own",
              method: "Checked the account's billing, no image made",
              detail: "balance available",
              latencyMs: 215,
            },
          },
        };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: {} } };
      case "config.patch":
      case "routing.kind.order.set":
      case "routing.model.setSwitch":
      case "routing.kind.reset":
        return { ok: true, payload: { ok: true } };
      case "voice.config.get": {
        if (params.route === true) {
          const route = state.voiceRoutes[params.agentId as string];
          return { ok: true, payload: { config: {}, ...(route ? { route } : {}) } };
        }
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

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="path">{location.pathname}</output>
      <button type="button" onClick={() => navigate(-1)}>
        Go back
      </button>
    </>
  );
}

/** The page at an address, routed as App.tsx routes it (with legacy /admin/voice* mapped onto /admin/routing/other/voice*). */
function renderAt(path: string) {
  const mapped = adminRouteForLegacyPath(path) ?? path;
  return render(
    <MemoryRouter initialEntries={[mapped]}>
      <Routes>
        <Route path="/admin/routing/other/voice" element={<AdminRouting />} />
        <Route path="/admin/routing/other/voice/:voiceTab" element={<AdminRouting />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

const SPEECH_ROW = listRow({ key: "fixture-voice", provider: "player-one-fixture-l6", settingId: "fixture-voice", name: "Fixture Voice", label: "Fixture Voice", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
const FREE = listRow({ key: "microsoft", provider: "microsoft", name: "Microsoft", label: "Microsoft", billing: "free", decidedBy: "nothing" });

describe("Admin > Voice Models: a tab for each kind, each its own address", () => {
  it("gives Speech, Transcription, Calls and Health a route each, Speech at the bare path", () => {
    expect(VOICE_SUB_TABS.map(({ key, label, path }) => ({ key, label, path }))).toEqual([
      { key: "speech", label: "Speech", path: "/admin/voice" },
      { key: "transcription", label: "Transcription", path: "/admin/voice/transcription" },
      { key: "calls", label: "Calls", path: "/admin/voice/calls" },
      { key: "health", label: "Health", path: "/admin/voice/health" },
    ]);
    expect(voiceSubTabFromPath("/admin/voice")).toBe("speech");
    expect(voiceSubTabFromPath("/admin/voice/transcription")).toBe("transcription");
    expect(voiceSubTabFromPath("/admin/voice/calls")).toBe("calls");
    expect(voiceSubTabFromPath("/admin/voice/health")).toBe("health");
    expect(voiceSubTabFromPath("/admin/voice/unknown")).toBe("speech");
  });

  it("is routed in App, titled in Layout, and redirects every legacy /admin/voice route", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    const layout = readFileSync("src/components/Layout.tsx", "utf8");
    expect(app).toContain('<Route path="/admin/routing/other/voice/:voiceTab" element={<AdminRouting />} />');
    for (const tab of ROUTING_VOICE_SUB_TABS) {
      expect(layout).toContain(`"${tab.path}": { title: "Routing & Models"`);
    }
    for (const tab of VOICE_SUB_TABS) {
      const target = ROUTING_VOICE_SUB_TABS.find((t) => t.key === tab.key)!.path;
      expect(adminRouteForLegacyPath(tab.path)).toBe(target);
    }
    const skill = readFileSync("../runtime/assets/skill-data/ui-voice/SKILL.md", "utf8");
    for (const tab of ROUTING_VOICE_SUB_TABS) expect(skill).toContain(`\`${tab.path}\``);
  });

  it("lands an old link to /admin/voice on Speech, its list on the page", async () => {
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    expect(screen.getByRole("link", { name: "Speech" }).getAttribute("aria-current")).toBe("page");
    expect(keysIn(upperList())).toEqual(["fixture-voice", "microsoft"]);
  });

  it("opens each tab at its own address, and Back walks between them", async () => {
    renderAt("/admin/voice/transcription");
    await waitFor(() => expect(screen.getByRole("link", { name: "Transcription" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => upperList());
    fireEvent.click(screen.getByRole("link", { name: "Calls" }));
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/admin/routing/other/voice/calls"));
    await waitFor(() => expect(keysIn(upperList())).toEqual(["player-one-fixture-l6"]));
    fireEvent.click(screen.getByRole("link", { name: "Speech" }));
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/admin/routing/other/voice"));
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/admin/routing/other/voice/calls"));
    expect(screen.getByRole("link", { name: "Calls" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.getByTestId("path").textContent).toBe("/admin/routing/other/voice/transcription"));
  });
});

describe("Admin > Voice Models > Speech", () => {
  it("draws the providers in the order they speak, the free Microsoft voice last, and says which speaks now", async () => {
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    expect(keysIn(upperList())).toEqual(["fixture-voice", "microsoft"]);
    expect(within(rowOf("microsoft")).getByText("No account needed")).toBeTruthy();
    expect(within(rowOf("microsoft")).getByText("Free")).toBeTruthy();
    expect(within(rowOf("fixture-voice")).getByText("Pay per use")).toBeTruthy();
    expect(rightNow().getAttribute("data-right-now")).toBe("fixture-voice");
    expect(within(rightNow()).getByText(/If it cannot serve: Microsoft/)).toBeTruthy();
  });

  it("shows the voice model each provider speaks with on its row, and none on a provider with no models", async () => {
    const speech = voiceProvider("speech");
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    const button = within(rowOf("fixture-voice")).getByRole("button", { name: /^Voice model for Fixture Voice: / });
    // The fixture saves a pick that is not the default: that is the model in use.
    expect(button.getAttribute("aria-label")).toBe(`Voice model for Fixture Voice: ${rowName(speech, speech.current!.row!)}`);
    expect(within(rowOf("microsoft")).queryByRole("button", { name: /^Voice model/ })).toBeNull();
  });

  it("marks a voice model a live call cannot stream, still offers it, and says calls speak with another while it is in use", async () => {
    // The runtime marks a spoken-reply row its live-call socket does not serve (ElevenLabs' Eleven v4).
    const speech = voiceProvider("speech");
    const inUse = speech.rows.find((row) => row.id === speech.current!.row)!;
    inUse.liveCalls = false;
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    const note = await screen.findByText(
      new RegExp(`speaks replies with ${inUse.name}\\. A live call cannot stream it, so its calls speak with ${rowName(speech, speech.default!)}\\.$`),
    );
    expect(note.closest("[data-live-call-speech]")?.getAttribute("data-live-call-speech")).toBe("speech");
    fireEvent.keyDown(within(rowOf("fixture-voice")).getByRole("button", { name: /^Voice model for Fixture Voice/ }), { key: "Enter" });
    const items = await screen.findAllByRole("menuitemradio");
    expect(items).toHaveLength(speech.rows.length);
    const marked = items.filter((item) => item.textContent?.includes("Replies only: a live call cannot stream it"));
    expect(marked.map((item) => item.textContent?.startsWith(inUse.name))).toEqual([true]);
  });

  it("writes the order and no switch when a provider is dragged, and no config", async () => {
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    moveEarlier("microsoft", "Microsoft");
    await waitFor(() => expect(calls("routing.kind.order.set")).toEqual([{ kind: "spoken-replies", order: ["microsoft", "fixture-voice"] }]));
    expect(calls("routing.model.setSwitch")).toEqual([]);
    expect(patches()).toEqual([]);
  });

  it("writes one switch when a provider is moved below the line", async () => {
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    moveDown("fixture-voice", "Fixture Voice");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "spoken-replies", modelKey: "fixture-voice", switch: "never" }]),
    );
    expect(calls("routing.kind.order.set")).toEqual([]);
  });

  it("keeps a signed-out provider's row with its fix, and draws none for a provider never connected", async () => {
    answer("speech").lists = kindLists(
      [listRow({ ...SPEECH_ROW, usable: false, reason: "unavailable" }), listRow({ ...FREE, key: "fixture-other", provider: "fixture-other", name: "Other voice", label: "Other voice", usable: false, reason: "not-connected" }), FREE],
      [],
    );
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    expect(within(rowOf("fixture-voice")).getByText(/^Its accounts can't be used right now\./)).toBeTruthy();
    expect(hasRow("fixture-other")).toBe(false);
    await expectOpensOnGroup(screen.getByRole("button", { name: "Add a voice provider" }), "voice");
  });

  it("puts narration's model under the list, one per provider, and says when a saved pick was replaced", async () => {
    const narration = voiceProvider("narration");
    expect(narration.current?.status).toBe("replaced");
    renderAt("/admin/voice");
    const section = await waitFor(() => screen.getByRole("region", { name: "Narration" }));
    expect(within(section).getByRole("button", { name: new RegExp(`^Narration for .*: ${rowName(narration, narration.current!.row!)}$`) })).toBeTruthy();
    expect(screen.getByText(new RegExp(`the saved ${narration.current!.saved} was replaced by ${rowName(narration, narration.current!.row!)}`))).toBeTruthy();
  });

  it("resets to the default order through routing.kind.reset once something is placed", async () => {
    answer("speech").lists = kindLists([FREE, SPEECH_ROW], [], true);
    renderAt("/admin/voice");
    fireEvent.click(await screen.findByRole("button", { name: "Reset the order" }));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "spoken-replies" }]));
  });
});

describe("Admin > Voice Models > Transcription", () => {
  const PLATFORM = listRow({ key: "player-one-voice/whisper-large-v3-turbo", provider: "player-one-voice", id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo", label: "Player One Voice", accountKind: "included", billing: "included", decidedBy: "nothing" });
  const OWN = listRow({ key: "player-one-fixture-l6/transcribe-file", provider: "player-one-fixture-l6", id: "transcribe-file", name: "Fixture Transcribe File", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
  const SPARE = listRow({ key: "player-one-fixture-b/transcribe-b", provider: "player-one-fixture-b", id: "transcribe-b", name: "Fixture Transcribe B", accountKind: "api", billing: "pay_per_use", decidedBy: "blocked" });

  beforeEach(() => {
    answer("transcription").lists = kindLists([PLATFORM, OWN], [SPARE]);
  });

  it("shows the one chain in order, Player One Voice first and Included", async () => {
    renderAt("/admin/voice/transcription");
    await waitFor(() => upperList());
    expect(keysIn(upperList())).toEqual([PLATFORM.key, OWN.key]);
    expect(rowOf(PLATFORM.key).querySelector('[data-account-kind="included"]')).not.toBeNull();
    expect(within(rowOf(PLATFORM.key)).getByText("Player One Voice")).toBeTruthy();
    expect(within(lowerList()).getByText("Fixture Transcribe B")).toBeTruthy();
  });

  it("puts Listening on calls under Transcription: what a chained call and live dictation listen with", async () => {
    renderAt("/admin/voice/transcription");
    const section = await waitFor(() =>
      screen.getByRole("region", { name: "Listening on calls and live dictation" }),
    );
    expect(within(section).getByText(/What a chained call listens with/)).toBeTruthy();
    expect(within(section).getByText(/what live dictation in the chat box listens with/)).toBeTruthy();
  });

  it("says a transcriber installed on the machine and phone lines do not follow the list", async () => {
    renderAt("/admin/voice/transcription");
    await waitFor(() => upperList());
    const line = document.querySelector<HTMLElement>("[data-list-scope-note='transcription']");
    expect(line?.textContent).toContain("A transcriber installed on this machine");
    expect(line?.textContent).toContain("phone lines always listen with OpenAI");
  });

  it("writes the order of transcription and no switch when a model is dragged, and no config", async () => {
    renderAt("/admin/voice/transcription");
    await waitFor(() => upperList());
    moveEarlier(OWN.key, OWN.name);
    await waitFor(() => expect(calls("routing.kind.order.set")).toEqual([{ kind: "transcription", order: [OWN.key, PLATFORM.key] }]));
    expect(calls("routing.model.setSwitch")).toEqual([]);
    expect(patches()).toEqual([]);
  });

  it("asks before a model that bills is used automatically", async () => {
    renderAt("/admin/voice/transcription");
    await waitFor(() => upperList());
    moveUp(SPARE.key, SPARE.name);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use it automatically" }));
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "transcription", modelKey: SPARE.key, switch: null }]),
    );
  });

  it("says when the config lists command-line transcribers that run first, and never asks to replace them", async () => {
    answer("transcription").custom = true;
    renderAt("/admin/voice/transcription");
    await waitFor(() => expect(screen.getByText(/lists command-line transcribers in its config/)).toBeTruthy());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("Admin > Voice Models > Calls", () => {
  it("draws the providers a call starts on, with the models each listens and speaks with on its row", async () => {
    const live = voiceProvider("realtime-transcription");
    const speech = voiceProvider("speech");
    renderAt("/admin/voice/calls");
    await waitFor(() => upperList());
    const row = rowOf("player-one-fixture-l6");
    expect(within(row).getByRole("button", { name: new RegExp(`^Listens with for .*: ${rowName(live, live.default!)}$`) })).toBeTruthy();
    expect(within(row).getByRole("button", { name: new RegExp(`^Speaks with for .*: ${rowName(speech, speech.current!.row!)}$`) })).toBeTruthy();
    // Its order decides no call, so it has no Right now of its own (mai roll 95).
    expect(screen.queryByRole("group", { name: "Right now" })).toBeNull();
  });

  it("speaks with the model a call can stream, offers only those, and a choice there is the one voice model Speech shows", async () => {
    // Frank's call (2026-11-14): the voice model was ElevenLabs' Eleven v4, which a call cannot stream, so the call spoke
    // with the default while this row said Eleven v4.
    const speech = voiceProvider("speech");
    const inUse = speech.rows.find((row) => row.id === speech.current!.row)!;
    inUse.liveCalls = false;
    const spoken = rowName(speech, speech.default!);
    renderAt("/admin/voice/calls");
    await waitFor(() => upperList());
    const trigger = within(rowOf("player-one-fixture-l6")).getByRole("button", { name: new RegExp(`^Speaks with for .*: ${spoken}$`) });
    expect(
      screen.getByText(new RegExp(`^On Speech, .* speaks with ${inUse.name}, which a live call cannot stream, so its calls speak with ${spoken}\\.$`)),
    ).toBeTruthy();

    fireEvent.keyDown(trigger, { key: "Enter" });
    const items = await screen.findAllByRole("menuitemradio");
    expect(items.map((item) => item.textContent?.startsWith(inUse.name))).not.toContain(true);
    expect(items).toHaveLength(speech.rows.length - 1);
    expect(screen.getByText(/This is also the voice model on Speech, so it changes spoken replies too\./)).toBeTruthy();

    const other = speech.rows.find((row) => row.id !== inUse.id && row.id !== speech.default)!;
    fireEvent.click(items.find((item) => item.textContent?.startsWith(other.name))!);
    await waitFor(() =>
      expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { speech: { [speech.provider]: other.id } } } } }]),
    );
  });

  it("shows the voice model on Speech as what a call speaks with, and no note, when a call can stream it", async () => {
    const speech = voiceProvider("speech");
    renderAt("/admin/voice/calls");
    await waitFor(() => upperList());
    expect(within(rowOf("player-one-fixture-l6")).getByRole("button", { name: new RegExp(`^Speaks with for .*: ${rowName(speech, speech.current!.row!)}$`) })).toBeTruthy();
    expect(document.querySelector("[data-live-call-speech]")).toBeNull();
  });

  // Voice routing phase 3: the Realtime list and the installation's call mode in place of the Fast voice pick.
  it("says calls no longer follow the Live calls order, and its switches still hold", async () => {
    renderAt("/admin/voice/calls");
    const notice = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-voice-live-calls-retired]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(notice.textContent).toContain("Calls no longer follow this order");
    expect(notice.textContent).toContain("Listening on calls");
  });

  it("puts Realtime under the list, with the call mode for agents with none of their own, chained by default", async () => {
    renderAt("/admin/voice/calls");
    const section = await waitFor(() => screen.getByRole("region", { name: "Realtime" }));
    expect(within(section).getByText(/own call mode, on its page, wins/)).toBeTruthy();
    const mode = within(section).getByRole("group", { name: "Call mode" });
    expect(within(mode).getByRole("radio", { name: "Listen, think, speak" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("region", { name: "Fast voice" })).toBeNull();
  });

  it("writes one switch for live-voice when a provider is moved below the line", async () => {
    renderAt("/admin/voice/calls");
    await waitFor(() => upperList());
    moveDown("player-one-fixture-l6", "player-one-fixture-l6");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "live-voice", modelKey: "player-one-fixture-l6", switch: "never" }]),
    );
  });
});

describe("Admin > Voice Models: each row says what it is used for", () => {
  const usedFor = (key: string) => rowOf(key).querySelector("[data-used-for]")?.textContent;

  it("on Speech: spoken replies, and a call's speaking where calls run on the provider; Microsoft replies only", async () => {
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    expect(usedFor("fixture-voice")).toBe("Used for: Spoken replies, Calls (speaking)");
    expect(usedFor("microsoft")).toBe("Used for: Spoken replies");
  });

  it("on Transcription: voice notes, and no row for a live-call model a voice note cannot use", async () => {
    renderAt("/admin/voice/transcription");
    await waitFor(() => upperList());
    expect(usedFor("player-one-fixture-l6/transcribe-file")).toBe("Used for: Voice notes");
    // The runtime's answer (the fixture is its own) has no row for the live-call model: nothing can place it here.
    expect(hasRow("player-one-fixture-l6/transcribe-live")).toBe(false);
    expect(screen.queryByText("Fixture Transcribe Live")).toBeNull();
  });

  // Voice routing phase 3: its order decides no call, so a row is a call's switches and used for nothing by itself.
  it("on Live calls: no use on a row, and the live-call model offered where it works", async () => {
    renderAt("/admin/voice/calls");
    await waitFor(() => upperList());
    expect(usedFor("player-one-fixture-l6")).toBeUndefined();
    expect(answer("realtime-transcription").providers[0].rows.map((row) => row.id)).toEqual(["transcribe-live"]);
  });

  it("drops a use this build does not know, and draws no line for a row with none", () => {
    expect(voiceUseLabels(["voice-notes", "a-later-use"])).toEqual(["Voice notes"]);
    expect(voiceUseLabels(undefined)).toEqual([]);
  });
});

describe("Admin > Voice Models: one model per provider, picked on its row", () => {
  it("writes the provider's pick to agents.defaults.voiceModels, and picking the default clears it", async () => {
    const speech = voiceProvider("speech");
    const other = speech.rows.find((row) => row.id !== speech.default && row.id !== speech.current?.row)!;
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    const trigger = within(rowOf("fixture-voice")).getByRole("button", { name: /^Voice model for Fixture Voice/ });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(`^${rowName(speech, other.id)}`) }));
    await waitFor(() =>
      expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { speech: { [speech.provider]: other.id } } } } }]),
    );
    expect(state.gateway.request).toHaveBeenCalledWith("config.patch", expect.objectContaining({ baseHash: "hash-1" }));
  });
});

describe("Admin > Voice Models > Calls: each agent's voice and calls", () => {
  function renderAgents() {
    return render(
      <MemoryRouter>
        <VoiceAgentsSection />
      </MemoryRouter>,
    );
  }

  it("says a model an agent has not chosen follows the voice tabs' lists, as the page has no Models tab", async () => {
    state.agents = [{ id: "fixture-agent-a", name: "Fixture Agent A" }];
    renderAgents();
    expect(await screen.findByText(/follows the lists on the Speech, Transcription and Calls tabs/)).toBeTruthy();
    expect(screen.queryByText(/Models tab/)).toBeNull();
  });

  it("lists each agent's voice, its own speech model and what its calls use and why, linking to its voice page", async () => {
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
        callMode: "realtime",
      },
    };
    // The voice resolver's answers: a realtime call for A, a chained call from the lists for B.
    state.voiceRoutes = {
      "fixture-agent-a": {
        call: {
          decidedBy: "call-mode",
          speaksWith: { provider: "openai" },
          realtime: { provider: "openai", model: "fixture-realtime", voice: "marin" },
        },
        speech: { decidedBy: "agent", provider: speech.provider },
      },
      "fixture-agent-b": {
        call: {
          decidedBy: "list",
          listensWith: { provider: "openai", decidedBy: "list" },
          speaksWith: { provider: "elevenlabs", decidedBy: "list" },
        },
        speech: { decidedBy: "list", provider: "microsoft" },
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
    // The agent's name stays in view when the table scrolls sideways (mai roll 97, at 390 wide).
    expect(first.querySelector("[data-agent-name-cell]")?.className).toContain("sticky");
    await waitFor(() => expect(within(first).getByText("Realtime (its call mode)")).toBeTruthy());
    expect(within(first).getByText("The realtime model")).toBeTruthy();
    // Its Realtime with is Default, which the cells name (2026-11-17).
    expect(within(first).getAllByText("Realtime, Realtime with: Default")).toHaveLength(2);

    expect(within(second).getByText("No voice set")).toBeTruthy();
    expect(within(second).getByText("Follows the defaults")).toBeTruthy();
    expect(within(second).getByText("Listen, think, speak")).toBeTruthy();
    expect(within(second).getByText("Listening on calls")).toBeTruthy();
    expect(within(second).getByText("Speech")).toBeTruthy();
  });

  // 2026-11-17: the operator could not find where an agent's realtime calls are made to run on Grok.
  it("shows an agent's Realtime with: the provider it names, or Default when that cannot serve, and why", async () => {
    state.agents = [
      { id: "fixture-agent-a", name: "Fixture Agent A" },
      { id: "fixture-agent-b", name: "Fixture Agent B" },
    ];
    state.voiceConfigs = {
      "fixture-agent-a": { realtimeProvider: "xai" },
      "fixture-agent-b": { callMode: "realtime", realtimeProvider: "xai" },
    };
    state.voiceRoutes = {
      // The installation's call mode runs A realtime, on the provider its Realtime with names.
      "fixture-agent-a": {
        call: {
          decidedBy: "agent",
          speaksWith: { provider: "xai" },
          realtime: { provider: "xai", model: "fixture-grok", voice: "rex" },
        },
        speech: { decidedBy: "list", provider: "microsoft" },
      },
      // B's names Grok (xAI), which cannot serve now, so the Realtime list decides.
      "fixture-agent-b": {
        call: {
          decidedBy: "call-mode",
          speaksWith: { provider: "openai" },
          realtime: { provider: "openai", model: "fixture-realtime", voice: "marin" },
        },
        speech: { decidedBy: "list", provider: "microsoft" },
        answers: {
          call: {
            steps: [{ step: "conversing", passedBy: [{ key: "xai", why: "its connection cannot serve voice now" }] }],
          },
        },
      },
    };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    await waitFor(() => expect(within(table).getAllByText(/^Realtime \(/)).toHaveLength(2));
    const [, first, second] = within(table).getAllByRole("row");
    expect(within(first).getByText("Realtime (the installation's call mode)")).toBeTruthy();
    expect(within(first).getAllByText("Realtime, its Realtime with")).toHaveLength(2);
    expect(within(second).getByText("Realtime (its call mode)")).toBeTruthy();
    expect(within(second).getAllByText("Realtime, Realtime with: Default, as Grok (xAI) cannot serve now")).toHaveLength(2);
    expect(screen.getByText(/Change an agent's voice, call mode and Realtime with on its page/)).toBeTruthy();
  });

  it("says which model live calls speak with under an agent's own speech model a call cannot stream", async () => {
    const speech = voiceProvider("speech");
    const pinned = speech.rows.find((row) => row.id !== speech.default && row.id !== speech.current?.row)!;
    pinned.liveCalls = false;
    state.agents = [
      { id: "fixture-agent-a", name: "Fixture Agent A" },
      { id: "fixture-agent-b", name: "Fixture Agent B" },
    ];
    state.voiceConfigs = {
      "fixture-agent-a": { ttsProvider: speech.provider, ttsModel: pinned.id },
      "fixture-agent-b": { ttsProvider: speech.provider, ttsModel: speech.default },
    };
    renderAgents();
    const table = await screen.findByRole("table", { name: "Agents' voices" });
    // The installation's voice model, which a call can stream, stands in for the agent's own. The note needs both the
    // agent's voice and models.purposes, which load apart.
    const note = `Calls speak with ${rowName(speech, speech.current!.row!)}`;
    await waitFor(() => expect(within(table).getByText(note)).toBeTruthy());
    const [, first, second] = within(table).getAllByRole("row");
    expect(within(first).getByText(pinned.id)).toBeTruthy();
    expect(within(first).getByText(note)).toBeTruthy();
    expect(within(second).queryByText(/^Calls speak with/)).toBeNull();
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

describe("Admin > Voice Models: Test on a row that runs on an account", () => {
  it("tests a speech provider's account on its row, with no voice made, and not the free Microsoft voice", async () => {
    renderAt("/admin/voice");
    await waitFor(() => upperList());
    fireEvent.click(within(rowOf("fixture-voice")).getByRole("button", { name: /^Test / }));
    await waitFor(() => expect(calls("providers.testAccount")).toHaveLength(1));
    await waitFor(() => expect(rowOf("fixture-voice").querySelector('[data-model-test-result="ok"]')).not.toBeNull());
    expect(rowOf("fixture-voice").querySelector('[data-model-test-result="ok"]')?.textContent).toContain("Checked the account's billing");
    expect(within(rowOf("microsoft")).queryByRole("button", { name: /^Test / })).toBeNull();
  });

  it("tests a transcription model's account with its provider's id", async () => {
    answer("transcription").lists = kindLists(
      [listRow({ key: "player-one-fixture-l6/transcribe-file", provider: "player-one-fixture-l6", id: "transcribe-file", name: "Fixture Transcribe File", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" })],
      [],
    );
    renderAt("/admin/voice/transcription");
    await waitFor(() => upperList());
    fireEvent.click(within(rowOf("player-one-fixture-l6/transcribe-file")).getByRole("button", { name: /^Test Fixture Transcribe File/ }));
    await waitFor(() => expect(calls("providers.testAccount")).toEqual([{ provider: "player-one-fixture-l6" }]));
  });
});

// Frank, 2026-11-16: Microsoft first on Speech, and calls still spoke with ElevenLabs.
describe("Admin > Voice Models: what a list is for, and who it does not decide for", () => {
  const ownVoice = { call: { decidedBy: "agent", speaksWith: { provider: "elevenlabs" } }, speech: { decidedBy: "agent", provider: "elevenlabs" } };
  const fastVoice = { call: { decidedBy: "call-mode", speaksWith: { provider: "openai" } }, speech: { decidedBy: "list", provider: "microsoft" } };
  // Its Realtime with names Grok (xAI), which its realtime calls run on (2026-11-17).
  const realtimeWith = {
    call: { decidedBy: "agent", speaksWith: { provider: "xai" }, realtime: { provider: "xai", voice: "rex" } },
    speech: { decidedBy: "list", provider: "microsoft" },
  };
  const followsLists = { call: { decidedBy: "list", speaksWith: { provider: "openai" } }, speech: { decidedBy: "list", provider: "microsoft" } };

  beforeEach(() => {
    state.agents = [
      { id: "fixture-own", name: "Fixture Own" },
      { id: "fixture-fast", name: "Fixture Fast" },
      { id: "fixture-lists", name: "Fixture Lists" },
    ];
    state.voiceRoutes = { "fixture-own": ownVoice, "fixture-fast": fastVoice, "fixture-lists": followsLists };
  });

  it("says Speech speaks replies, audio and the calls of agents with no voice, and links to Calls", async () => {
    renderAt("/admin/voice");
    const scope = await waitFor(() => {
      const found = document.querySelector("[data-voice-list-scope='speech']");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(scope.textContent).toContain("the calls of an agent with no voice of its own");
    expect(scope.textContent).toContain("the free Microsoft voice speaks replies only");
    expect(within(scope).getByRole("link", { name: "Calls" }).getAttribute("href")).toBe("/admin/routing/other/voice/calls");
  });

  it("names on Speech only the agents whose own voice bypasses it, each linking to its voice settings", async () => {
    renderAt("/admin/voice");
    const bypass = await waitFor(() => {
      const found = document.querySelector("[data-voice-list-bypass]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(within(bypass).getByRole("link", { name: "Fixture Own" }).getAttribute("href")).toBe(
      settingsSubTabPath("fixture-own", "voice"),
    );
    expect(bypass.textContent).toContain("its own voice, on ElevenLabs");
    // It is part of "Right now": the voice resolver's answer for each agent, not for the installation alone.
    expect(bypass.closest("[data-right-now]")).toBeTruthy();
    expect(within(bypass).queryByRole("link", { name: "Fixture Fast" })).toBeNull();
    expect(within(bypass).queryByRole("link", { name: "Fixture Lists" })).toBeNull();
    expect(calls("voice.config.get").filter((params) => params.route === true).map((params) => params.agentId)).toEqual([
      "fixture-own",
      "fixture-fast",
      "fixture-lists",
    ]);
  });

  it("names on Calls the agents with their own voice and those whose calls are realtime, and says how to hand them back", async () => {
    renderAt("/admin/voice/calls");
    const bypass = await waitFor(() => {
      const found = document.querySelector("[data-voice-list-bypass]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(within(bypass).getByRole("link", { name: "Fixture Own" })).toBeTruthy();
    expect(within(bypass).getByRole("link", { name: "Fixture Fast" }).getAttribute("href")).toBe(
      settingsSubTabPath("fixture-fast", "voice"),
    );
    expect(bypass.textContent).toContain("its call mode, Realtime");
    expect(bypass.textContent).toContain("Follow the voice lists");
    expect(within(bypass).queryByRole("link", { name: "Fixture Lists" })).toBeNull();
  });

  it("names on Calls an agent whose Realtime with chose its realtime calls' provider, and how to hand it back", async () => {
    state.voiceRoutes = { "fixture-own": followsLists, "fixture-fast": realtimeWith, "fixture-lists": followsLists };
    renderAt("/admin/voice/calls");
    const bypass = await waitFor(() => {
      const found = document.querySelector("[data-voice-list-bypass]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(bypass.textContent).toContain("Fixture Fast (its Realtime with, Grok (xAI))");
    expect(bypass.textContent).toContain("or set its call mode or Realtime with back there");
  });

  it("names nobody when every agent follows the list", async () => {
    state.voiceRoutes = { "fixture-own": followsLists, "fixture-fast": followsLists, "fixture-lists": followsLists };
    renderAt("/admin/voice/calls");
    // The Calls tab's two readers share one read of the three agents' answers.
    await waitFor(() => expect(calls("voice.config.get").filter((params) => params.route === true)).toHaveLength(3));
    // Right now is drawn once the list has loaded: wait for it, so the check below looks at a drawn list.
    await waitFor(() => upperList());
    expect(document.querySelector("[data-voice-list-bypass]")).toBeNull();
  });
});
