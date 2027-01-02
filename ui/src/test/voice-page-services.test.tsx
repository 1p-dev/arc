/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurpose, ModelPurposes, PurposeAnswer } from "@/gateway/modelPurposesApi";
import { hasRow, keysIn, moveDown, moveEarlier, moveUp, rowOf } from "@/test/helpers/kind-page";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";

// Admin > Voice > Services: what every agent shares, each in a sentence, with the runtime's own lists behind Change. The
// writes are the ones the old Speech, Transcription and Calls tabs made: an order, one switch, or one config pick.

const state = vi.hoisted(() => ({
  gateway: { status: "connected", error: null, request: vi.fn(), on: vi.fn(() => () => {}), onStatus: vi.fn(() => () => {}) },
  purposes: null as unknown,
  agents: [] as Array<Record<string, unknown>>,
  routes: {} as Record<string, unknown>,
  config: {} as Record<string, unknown>,
  tunnel: {} as Record<string, unknown>,
  tunnelRefused: false,
  ping: {} as Record<string, unknown>,
  connections: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.agents }));

import AdminVoice from "@/pages/admin/AdminVoice";

const OWN_REFUSAL = "OpenAI is connected through an address of its own, and live calls work only at OpenAI's public address.";

function answer(purpose: ModelPurpose): PurposeAnswer {
  return (state.purposes as ModelPurposes).purposes[purpose];
}
function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}
function patches(): unknown[] {
  return calls("config.patch").map((params) => JSON.parse(params.raw as string));
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  state.purposes = fixtureModelPurposes();
  state.agents = [];
  state.routes = {};
  state.config = {};
  state.tunnel = { configured: true, connected: true, voiceBotUrl: "wss://voice.example", gatewayId: "gw-1" };
  state.tunnelRefused = false;
  state.ping = { ok: true, latencyMs: 12 };
  state.connections = [{ provider: "openai", connected: true, liveCalls: true }];
  state.gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "config.get":
        return { ok: true, payload: { hash: "hash-1", config: state.config } };
      case "config.patch":
      case "routing.kind.order.set":
      case "routing.model.setSwitch":
      case "routing.kind.reset":
        return { ok: true, payload: { ok: true } };
      case "voice.config.get":
        return { ok: true, payload: { config: {}, route: state.routes[params.agentId as string] } };
      case "voice.tunnel.status":
        return state.tunnelRefused ? { ok: false, error: { message: "Not allowed here." } } : { ok: true, payload: state.tunnel };
      case "voice.tunnel.ping":
        return { ok: true, payload: state.ping };
      case "voice.connections":
        return { ok: true, payload: { providers: state.connections } };
      case "voice.provider.listVoices":
        return { ok: true, payload: { voices: [{ voiceId: "alice-id", name: "Alice" }] } };
      case "providers.testAccount":
        return { ok: true, payload: { result: { ok: true, provider: params.provider, via: "own", method: "Checked the account's billing", latencyMs: 20 } } };
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});
afterEach(cleanup);

async function renderServices(open?: string) {
  render(
    <MemoryRouter initialEntries={[`/admin/voice/services${open ? `?open=${open}` : ""}`]}>
      <Routes>
        <Route path="/admin/voice/*" element={<AdminVoice />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole("heading", { name: "What speaks" });
}

const part = (name: string) => document.querySelector(`[data-voice-row="${name}"]`) as HTMLElement;
const order = (scope: HTMLElement = document.body) => within(scope).getByRole("list", { name: "Order" });

describe("Voice > Services at a glance", () => {
  it("says what speaks and what takes over, with the lists closed until Change", async () => {
    await renderServices();
    expect(part("speaks")).toHaveTextContent("Fixture Voice");
    expect(part("speaks")).toHaveTextContent("Pay per use");
    expect(part("speaks")).toHaveTextContent("If it can’t, Microsoft takes over.");
    expect(document.querySelector("[data-kind-lists]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change what speaks" }));
    expect(keysIn(order())).toEqual(["fixture-voice", "microsoft"]);
    fireEvent.click(screen.getByRole("button", { name: "Done changing what speaks" }));
    expect(document.querySelector("[data-kind-lists]")).toBeNull();
  });

  it("names the standard voice from an agent that uses it, passing by one with a voice of its own", async () => {
    answer("speech").lists = kindLists([
      listRow({ key: "elevenlabs", provider: "elevenlabs", name: "ElevenLabs", label: "ElevenLabs", billing: "pay_per_use", uses: ["spoken-replies", "calls-speaking"] }),
    ]);
    state.agents = [
      { id: "own", name: "Own", executionKind: "embedded" },
      { id: "plain", name: "Plain", executionKind: "embedded" },
    ];
    state.routes = {
      own: { speech: { decidedBy: "agent", provider: "openai", voice: "marin" }, call: { speaksWith: { provider: "openai", decidedBy: "agent" } } },
      plain: { speech: { decidedBy: "list", provider: "elevenlabs", voice: "alice-id" }, call: { speaksWith: { provider: "elevenlabs", decidedBy: "list" } } },
    };
    await renderServices();
    await waitFor(() => expect(part("speaks")).toHaveTextContent("ElevenLabs, as Alice"));
    expect(part("speaks")).toHaveTextContent("Speaks replies and calls. Nothing takes over if it can’t.");
  });

  it("names both services when voice notes and dictation use different ones", async () => {
    answer("transcription").lists = kindLists([listRow({ key: "elevenlabs/a", provider: "elevenlabs", name: "A" })]);
    answer("realtime-transcription").lists = kindLists([listRow({ key: "openai/b", provider: "openai", name: "B" })]);
    await renderServices();
    expect(part("text")).toHaveTextContent("ElevenLabs and OpenAI");
    expect(part("text")).toHaveTextContent("ElevenLabs turns voice notes into text. OpenAI listens to dictation and calls.");
  });

  it("gives the real cause when a connected service can't serve", async () => {
    answer("speech").lists = kindLists([
      listRow({ key: "elevenlabs", provider: "elevenlabs", name: "ElevenLabs", label: "ElevenLabs", usable: false, reason: "unavailable" }),
    ]);
    await renderServices();
    expect(part("speaks")).toHaveTextContent("Nothing speaks now");
    expect(part("speaks")).toHaveTextContent("ElevenLabs: Its accounts can't be used right now.");
    expect(part("speaks")).not.toHaveTextContent("Connect a service");
  });

  it("opens the part a link names", async () => {
    await renderServices("allowed");
    expect(document.querySelector('[data-kind-lists="live-voice"]')).not.toBeNull();
  });

  it("drops call claims on Services when no voice account can serve, and keeps today's words once one is connected", async () => {
    const off = (provider: string, reason = "not-connected") => ({
      provider,
      connected: false,
      reason,
      message: "Not connected.",
    });
    answer("speech").lists = kindLists([
      listRow({ key: "microsoft", provider: "microsoft", name: "Microsoft", label: "Microsoft", billing: "free", uses: ["spoken-replies"] }),
    ]);
    answer("realtime-voice").lists = kindLists([]);
    (state.purposes as ModelPurposes).liveVoice = { lists: kindLists([]) };
    state.agents = [{ id: "plain", name: "Plain", executionKind: "embedded" }];
    state.routes = {
      plain: {
        speech: { decidedBy: "list", provider: "microsoft" },
        call: { speaksWith: { provider: "openai", decidedBy: "list" } },
      },
    };

    // Unconnected: no voice account at all.
    state.connections = [off("elevenlabs"), off("openai")];
    await renderServices();
    await waitFor(() => expect(part("allowed")).toHaveTextContent("No voice account is connected."));
    expect(part("speaks")).toHaveTextContent("Speaks replies. Nothing takes over if it can’t.");
    expect(part("speaks")).not.toHaveTextContent("OpenAI speaks calls.");
    expect(part("fast-calls")).toHaveTextContent(
      "No call can start, fast or standard: no voice account is connected. Connect a service in Accounts & Pools.",
    );
    expect(part("fast-calls")).not.toHaveTextContent("every call is a standard one");
    cleanup();

    // Unusable: account exists but switched off; Services allowed on calls keeps its words.
    answer("realtime-voice").lists = kindLists([
      listRow({ key: "openai/rt", provider: "openai", name: "OpenAI", label: "OpenAI", usable: false, reason: "switched-off" }),
    ]);
    state.connections = [off("elevenlabs"), off("openai", "switched-off")];
    await renderServices();
    await waitFor(() =>
      expect(part("fast-calls")).toHaveTextContent(
        "No call can start, fast or standard: no voice account can be used right now. OpenAI: Switched off.",
      ),
    );
    expect(part("speaks")).toHaveTextContent("Speaks replies. Nothing takes over if it can’t.");
    expect(part("speaks")).not.toHaveTextContent("OpenAI speaks calls.");
    expect(part("allowed")).toHaveTextContent("No service is allowed on calls.");
    cleanup();

    // Twin with one difference: an account connected keeps today's words on all three rows.
    answer("realtime-voice").lists = kindLists([]);
    state.connections = [{ provider: "elevenlabs", connected: true, liveCalls: true }, off("openai")];
    await renderServices();
    await waitFor(() =>
      expect(part("speaks")).toHaveTextContent("Speaks replies. OpenAI speaks calls. Nothing takes over if it can’t."),
    );
    expect(part("fast-calls")).toHaveTextContent(
      "No live model can serve now, so every call is a standard one. Connect a service in Accounts & Pools.",
    );
    expect(part("allowed")).toHaveTextContent("No service is allowed on calls.");
  });
});

describe("Voice > Services > What speaks", () => {
  it("says what a service is used for on the line under its name, and counts no rows", async () => {
    answer("speech").lists = kindLists([
      listRow({ key: "elevenlabs", provider: "elevenlabs", name: "ElevenLabs", label: "ElevenLabs", billing: "pay_per_use", uses: ["spoken-replies", "calls-speaking"] }),
      listRow({ key: "openai", provider: "openai", name: "OpenAI", label: "OpenAI", billing: "pay_per_use", uses: ["spoken-replies"] }),
    ]);
    await renderServices("speaks");
    const [first, second] = within(order()).getAllByRole("listitem");
    expect(within(first).getByText("ElevenLabs").nextElementSibling).toHaveTextContent("Replies and calls");
    expect(within(second).getByText("OpenAI").nextElementSibling).toHaveTextContent("Replies only");
    expect(document.querySelector("[data-list-count]")).toBeNull();
  });

  it("says only the use of a service that needs no account, since the row already says it is free", async () => {
    answer("speech").lists = kindLists([
      listRow({ key: "microsoft", provider: "microsoft", name: "Microsoft", label: "Microsoft", billing: "free", uses: ["spoken-replies"] }),
    ]);
    await renderServices("speaks");
    const row = rowOf("microsoft");
    expect(within(row).getByText("Microsoft").nextElementSibling?.textContent).toBe("Replies only");
    expect(row).toHaveTextContent("Free");
  });

  it("writes the order and no switch when a service moves, and one switch when it stops being automatic", async () => {
    await renderServices("speaks");
    moveEarlier("microsoft", "Microsoft");
    await waitFor(() =>
      expect(calls("routing.kind.order.set")).toEqual([{ kind: "spoken-replies", order: ["microsoft", "fixture-voice"] }]),
    );
    expect(calls("routing.model.setSwitch")).toEqual([]);
    expect(patches()).toEqual([]);
    await waitFor(() => expect(within(rowOf("fixture-voice")).getByRole("button", { name: "Options: Fixture Voice" })).toBeEnabled());
    moveDown("fixture-voice", "Fixture Voice");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "spoken-replies", modelKey: "fixture-voice", switch: "never" }]),
    );
  });

  it("writes a service's one voice model, and says when its calls can't use it", async () => {
    const speech = answer("speech").providers[0];
    const inUse = speech.rows.find((row) => row.id === speech.current!.row)!;
    inUse.liveCalls = false;
    const spoken = speech.rows.find((row) => row.id === speech.default)!;
    const other = speech.rows.find((row) => row.id !== inUse.id && row.id !== speech.default)!;
    await renderServices("speaks");
    expect(rowOf("fixture-voice")).toHaveTextContent(`Calls can’t use ${inUse.name}, so they speak with ${spoken.name}.`);
    fireEvent.keyDown(within(rowOf("fixture-voice")).getByRole("button", { name: `Voice model for Fixture Voice: ${inUse.name}` }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(`^${other.name}`) }));
    await waitFor(() =>
      expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { speech: { [speech.provider]: other.id } } } } }]),
    );
  });

  it("goes back to the catalogue's model when the default is picked", async () => {
    const speech = answer("speech").providers[0];
    const byDefault = speech.rows.find((row) => row.id === speech.default)!;
    await renderServices("speaks");
    fireEvent.keyDown(within(rowOf("fixture-voice")).getByRole("button", { name: /^Voice model for Fixture Voice/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(`^${byDefault.name}`) }));
    await waitFor(() => expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { speech: { [speech.provider]: null } } } } }]));
  });

  it("offers the model for reading aloud with expression, and says when a saved one was replaced", async () => {
    const narration = answer("narration").providers[0];
    await renderServices("speaks");
    expect(screen.getByRole("combobox", { name: /reading aloud with expression/ })).toHaveTextContent(
      narration.rows.find((row) => row.id === narration.current!.row)!.name,
    );
    expect(screen.getByText(new RegExp(`The saved ${narration.current!.saved} was replaced by`))).toBeInTheDocument();
  });

  it("tests an account from its row, resets the order, and draws no row for a service never connected", async () => {
    answer("speech").lists = kindLists(
      [
        listRow({ key: "microsoft", provider: "microsoft", name: "Microsoft", billing: "free" }),
        listRow({ key: "fixture-voice", provider: "player-one-fixture-l6", name: "Fixture Voice", accountKind: "api", billing: "pay_per_use" }),
        listRow({ key: "never", provider: "never", name: "Never", usable: false, reason: "not-connected" }),
      ],
      [],
      true,
    );
    await renderServices("speaks");
    expect(hasRow("never")).toBe(false);
    expect(within(rowOf("microsoft")).queryByRole("button", { name: /^Test / })).toBeNull();
    fireEvent.click(within(rowOf("fixture-voice")).getByRole("button", { name: /^Test / }));
    await waitFor(() => expect(calls("providers.testAccount")).toEqual([{ provider: "player-one-fixture-l6" }]));
    fireEvent.click(screen.getByRole("button", { name: "Reset the order" }));
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "spoken-replies" }]));
  });
});

describe("Voice > Services > What turns speech into text", () => {
  const FIRST = listRow({ key: "fixture-a/one", provider: "fixture-a", id: "one", name: "Model One", billing: "included" });
  const SPARE = listRow({ key: "fixture-b/two", provider: "fixture-b", id: "two", name: "Model Two", billing: "pay_per_use", decidedBy: "blocked" });

  it("asks before a model that bills is used automatically, and writes nothing on No", async () => {
    answer("transcription").lists = kindLists([FIRST], [SPARE]);
    await renderServices("text");
    moveUp(SPARE.key, SPARE.name);
    const asked = await screen.findByRole("alertdialog");
    fireEvent.click(within(asked).getByRole("button", { name: "Keep it for when I pick it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("routing.model.setSwitch")).toEqual([]);
    moveUp(SPARE.key, SPARE.name);
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Use it automatically" }));
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "transcription", modelKey: SPARE.key, switch: null }]),
    );
  });

  it("keeps an order each for voice notes and for dictation and calls, with what each listens with once", async () => {
    const listening = answer("realtime-transcription");
    const provider = listening.providers[0];
    listening.lists = kindLists(
      [listRow({ key: `${provider.provider}/transcribe-live`, provider: provider.provider, id: "transcribe-live", name: "Live" })],
      [listRow({ key: `${provider.provider}/other`, provider: provider.provider, id: "other", name: "Other" })],
    );
    await renderServices("text");
    const region = screen.getByRole("region", { name: "Dictation and calls" });
    expect(keysIn(order(region))).toEqual([`${provider.provider}/transcribe-live`]);
    expect(within(region).getAllByRole("button", { name: /^Listens with for / })).toHaveLength(1);
    expect(keysIn(order(screen.getByRole("region", { name: "Voice notes" })))).toHaveLength(1);
  });

  it("writes the model a service listens with on calls under its own setting", async () => {
    const listening = answer("realtime-transcription");
    const provider = listening.providers[0];
    provider.rows = [...provider.rows, { id: "live-two", name: "Live Two" }];
    listening.lists = kindLists([listRow({ key: `${provider.provider}/transcribe-live`, provider: provider.provider, id: "transcribe-live", name: "Live" })]);
    await renderServices("text");
    fireEvent.keyDown(screen.getByRole("button", { name: /^Listens with for / }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Live Two/ }));
    await waitFor(() =>
      expect(patches()).toEqual([{ agents: { defaults: { voiceModels: { realtimeTranscription: { [provider.provider]: "live-two" } } } } }]),
    );
  });

  it("leaves a phone's model button to the model's name, and keeps what the button is for in its accessible name", async () => {
    const listening = answer("realtime-transcription");
    const provider = listening.providers[0];
    listening.lists = kindLists([listRow({ key: `${provider.provider}/transcribe-live`, provider: provider.provider, id: "transcribe-live", name: "Live" })]);
    await renderServices("text");
    const button = screen.getByRole("button", { name: /^Listens with for / });
    expect(within(button).getByText("Listens with")).toHaveClass("hidden", "sm:inline");
  });

  it("says what does not follow it: this machine's transcriber, the config's own, and phone lines", async () => {
    answer("transcription").custom = true;
    await renderServices("text");
    expect(screen.getByText(/A transcriber installed on this machine/)).toHaveTextContent("transcribers of its own in its config");
    expect(screen.getByText(/Phone lines always listen with OpenAI/)).toBeInTheDocument();
  });
});

describe("Voice > Services > How calls work", () => {
  it("writes the installation's kind of call: Fast sets it, Standard clears it", async () => {
    await renderServices();
    const kind = screen.getByRole("group", { name: "Kind of call" });
    expect(within(kind).getByRole("radio", { name: "Standard" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(kind).getByRole("radio", { name: "Fast" }));
    await waitFor(() => expect(patches()).toEqual([{ agents: { defaults: { callMode: "realtime" } } }]));
    cleanup();
    state.gateway.request.mockClear();
    (state.purposes as ModelPurposes).callMode = "realtime";
    await renderServices();
    await waitFor(() => expect(screen.getByRole("radio", { name: "Fast" })).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(screen.getByRole("radio", { name: "Standard" }));
    await waitFor(() => expect(patches()).toEqual([{ agents: { defaults: { callMode: null } } }]));
  });

  it("writes the pause before your turn ends", async () => {
    await renderServices();
    const pause = screen.getByRole("group", { name: "Pause before your turn ends" });
    await waitFor(() => expect(within(pause).getByRole("radio", { name: "Long" })).toBeEnabled());
    fireEvent.click(within(pause).getByRole("radio", { name: "Long" }));
    await waitFor(() => expect(patches()).toEqual([{ agents: { defaults: { callTurnPause: "long" } } }]));
  });

  it("puts the pause back and says so when it is refused, and offers none it could not read", async () => {
    const base = state.gateway.request.getMockImplementation()!;
    state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "config.patch" ? { ok: false, error: { message: "refused" } } : base(method, params),
    );
    await renderServices();
    const choice = (name: string) => within(part("turn-pause")).getByRole("radio", { name });
    await waitFor(() => expect(choice("Long")).toBeEnabled());
    fireEvent.click(choice("Long"));
    expect(await within(part("turn-pause")).findByRole("alert")).toHaveTextContent("That could not be changed. Try again.");
    expect(choice("Normal")).toHaveAttribute("aria-checked", "true");
    cleanup();
    state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "config.get" ? { ok: false, error: { message: "no" } } : base(method, params),
    );
    await renderServices();
    expect(await within(part("turn-pause")).findByRole("alert")).toHaveTextContent("The pause could not be read.");
    expect(choice("Normal")).toBeDisabled();
  });

  it("keeps each service's switch for calls, with no order to change", async () => {
    await renderServices("allowed");
    const row = rowOf("player-one-fixture-l6");
    expect(within(row).queryByRole("button", { name: /^Reorder / })).toBeNull();
    moveDown("player-one-fixture-l6", "player-one-fixture-l6");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "live-voice", modelKey: "player-one-fixture-l6", switch: "never" }]),
    );
    expect(calls("routing.kind.order.set")).toEqual([]);
  });
});

describe("Voice > Services > whether calls can connect", () => {
  it("says so when every check passes, with the four behind Details", async () => {
    await renderServices("checks");
    await waitFor(() => expect(part("checks")).toHaveTextContent("Calls can connect"));
    expect(document.querySelectorAll('[data-voice-check="ok"]')).toHaveLength(4);
    expect(part("checks")).toHaveTextContent("Checked at");
  });

  it("says why when one fails, and doesn't check those after it", async () => {
    state.tunnel = { configured: true, connected: false };
    await renderServices("checks");
    await waitFor(() => expect(part("checks")).toHaveTextContent("Calls can’t connect"));
    expect(part("checks")).toHaveTextContent("The runtime has no connection to the voice service.");
    expect(document.querySelectorAll('[data-voice-check="skipped"]')).toHaveLength(2);
    expect(calls("voice.tunnel.ping")).toEqual([]);
  });

  it("gives the runtime's own reason when it won't say, and blames no setting", async () => {
    state.tunnelRefused = true;
    await renderServices();
    await waitFor(() => expect(part("checks")).toHaveTextContent("Not allowed here."));
    expect(part("checks")).not.toHaveTextContent("VOICE_BOT_URL");
  });

  it("gives the runtime's own words for a connected service that takes no call", async () => {
    state.connections = [
      { provider: "elevenlabs", connected: true, liveCalls: true },
      { provider: "openai", connected: true, liveCalls: false, liveCallsMessage: OWN_REFUSAL },
    ];
    await renderServices();
    await waitFor(() => expect(part("checks")).toHaveTextContent(OWN_REFUSAL));
    expect(part("checks")).toHaveTextContent("Calls can connect");
  });
});
