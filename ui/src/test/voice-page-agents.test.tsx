/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useSearchParams } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

// Admin > Voice > Agents: pick an agent, see what it sounds like and what a call with it does, and change either. The
// runtime decides what an agent uses; the page says its answer and writes the same settings the old screens wrote.

type Config = Record<string, unknown>;

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    agents: [] as Array<Record<string, unknown>>,
    configs: {} as Record<string, Record<string, unknown>>,
    routes: {} as Record<string, unknown>,
    plans: {} as Record<string, unknown>,
    // What the roster says: null data is one not read yet, or not readable.
    monitor: { read: true, error: null as string | null, refresh: vi.fn() },
    fastVoices: [] as unknown[],
    // Agents whose stored voice, or whose answers, the runtime refuses to give.
    refused: new Set<string>(),
    status: "connected",
    purposes: null as unknown,
    request,
    gateway: { request, on: () => () => {}, onStatus: () => () => {}, status: "connected" },
    listProviderVoices: vi.fn(),
  };
});
const connections = vi.hoisted(() => ({
  connections: [] as Array<Record<string, unknown>>,
  connected: [] as string[],
  error: null as string | null,
  refresh: vi.fn(async () => []),
  api: { listProviderVoices: (request: { provider: string }) => state.listProviderVoices(request) },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.status, error: null }),
}));
vi.mock("@/hooks/useVoiceConnections", () => ({ useVoiceConnections: () => connections }));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({
    data: state.monitor.read ? { defaultId: "desk", agents: state.agents } : null,
    loading: false,
    error: state.monitor.error,
  }),
}));
vi.mock("@/monitors/instances", () => ({ agentsMonitor: { refresh: () => state.monitor.refresh() } }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentsTab } from "@/components/voice-page/agents/AgentsTab";

const VOICES: Record<string, Array<Record<string, unknown>>> = {
  elevenlabs: [
    { voiceId: "willow", name: "Willow", category: "professional", gender: "female", accent: "british", previewUrl: "https://voices.example/willow.mp3" },
    { voiceId: "clementine", name: "Clementine", category: "premade", gender: "female", previewUrl: "https://voices.example/clementine.mp3" },
  ],
  openai: [{ voiceId: "marin", name: "Marin", category: "built-in" }],
};

/** The resolver's answers for a standard call on one provider's voice. */
function standardRoute(provider: string, voice: string, decidedBy: "agent" | "list") {
  const speaking = { step: "speaking", provider, voice, decidedBy };
  return {
    speech: { provider, voice, decidedBy },
    call: {},
    answers: {
      call: { steps: [{ step: "listening", provider: "elevenlabs", decidedBy: "list" }, speaking] },
      "spoken-reply": { steps: [speaking] },
      "audio-say": { steps: [speaking] },
      transcription: { steps: [{ step: "listening", provider: "elevenlabs", decidedBy: "list" }] },
    },
  };
}

/** The services connected for voice; one given whole says why it isn't, or takes no call. */
function connect(...providers: Array<string | Record<string, unknown>>) {
  connections.connections = providers.map((entry) =>
    typeof entry === "string" ? { provider: entry, connected: true, liveCalls: true } : entry,
  );
  connections.connected = connections.connections.filter((entry) => entry.connected).map((entry) => entry.provider as string);
}

function saves(): Config[] {
  return state.request.mock.calls.filter(([method]) => method === "voice.config.set").map(([, params]) => params as Config);
}

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  state.agents = [
    { id: "desk", name: "Front Desk", executionKind: "embedded", sessions: { count: 0 } },
    { id: "books", name: "Bookkeeping", executionKind: "embedded", sessions: { count: 0 } },
    { id: "helper", name: "Website Helper", sandbox: true, executionKind: "embedded", sessions: { count: 0 } },
  ];
  state.configs = { desk: { ttsProvider: "elevenlabs", ttsVoiceId: "willow", ttsVoiceName: "Willow" }, books: {} };
  state.routes = { desk: standardRoute("elevenlabs", "willow", "agent"), books: standardRoute("elevenlabs", "clementine", "list") };
  state.plans = {};
  state.monitor.read = true;
  state.monitor.error = null;
  state.fastVoices = [];
  state.refused.clear();
  state.status = "connected";
  connections.error = null;
  connect("elevenlabs", "openai");
  state.purposes = fixtureModelPurposes();
  state.listProviderVoices.mockImplementation(async ({ provider }: { provider: string }) => VOICES[provider] ?? []);
  state.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    const agentId = params?.agentId as string;
    const config = state.configs[agentId] ?? {};
    const ownVoice = Boolean(config.ttsProvider || config.ttsVoiceId || config.ttsModel);
    if (method === "voice.config.get") {
      if (state.refused.has(params.route ? `${agentId}:route` : agentId)) return { ok: false, error: { message: "refused" } };
      return {
        ok: true,
        payload: {
          config,
          ownVoice,
          voiceEnabled: true,
          realtimeWith: state.fastVoices,
          voicePlan: state.plans[agentId],
          // As the runtime does: the resolver's answer only when it is asked for.
          ...(params.route ? { route: state.routes[agentId] } : {}),
        },
      };
    }
    if (method === "voice.config.set") {
      if (params.followLists) state.configs[agentId] = {};
      else state.configs[agentId] = { ...config, ...(params.config as Config) };
      const next = state.configs[agentId];
      return { ok: true, payload: { config: next, ownVoice: Boolean(next.ttsProvider || next.ttsVoiceId) } };
    }
    if (method === "voice.provider.listVoices") return { ok: true, payload: { voices: VOICES[params.provider as string] ?? [] } };
    if (method === "voice.models") return { ok: true, payload: { revision: 1, providers: {} } };
    if (method === "models.purposes") return { ok: true, payload: state.purposes };
    return { ok: true, payload: {} };
  });
});
afterEach(cleanup);

function Page() {
  const [params] = useSearchParams();
  return <AgentsTab requestedId={params.get("agent")} />;
}

function Tree({ path }: { path: string }) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/voice" element={<Page />} />
      </Routes>
    </MemoryRouter>
  );
}

const renderAt = (path: string) => render(<Tree path={path} />);

const pane = (id: string) => document.querySelector(`[data-agent-voice-pane="${id}"]`) as HTMLElement;
const row = (name: string) => document.querySelector(`[data-voice-row="${name}"]`) as HTMLElement;

async function openChange(name: string) {
  fireEvent.click(await screen.findByRole("button", { name: `Change ${name}’s voice` }));
  const dialog = await screen.findByRole("dialog", { name: `${name}’s voice` });
  await within(dialog).findByRole("radio", { name: "Clementine" });
  return dialog;
}

describe("Voice > Agents", () => {
  it("lists every agent with its voice, or why it doesn't speak, and opens on the first", async () => {
    renderAt("/admin/voice");
    const list = screen.getByRole("navigation", { name: "Agents" });
    await waitFor(() => expect(within(list).getByRole("link", { name: /Front Desk/ })).toHaveTextContent("Willow"));
    await waitFor(() => expect(within(list).getByRole("link", { name: /Bookkeeping/ })).toHaveTextContent("Standard voice"));
    expect(within(list).getByRole("link", { name: /Website Helper/ })).toHaveTextContent("Doesn’t speak: sandboxed");
    expect(pane("desk")).not.toBeNull();
    // An agent that doesn't speak is never asked about.
    expect(state.request).not.toHaveBeenCalledWith("voice.config.get", expect.objectContaining({ agentId: "helper" }));
  });

  it("opens on the first agent that speaks, not on one before it that doesn't", async () => {
    state.agents = [
      { id: "coder", name: "Coder", executionKind: "acp", sessions: { count: 0 } },
      ...[...state.agents].reverse(),
    ];
    renderAt("/admin/voice");
    const list = screen.getByRole("navigation", { name: "Agents" });
    expect(await within(list).findByRole("link", { name: /Bookkeeping/ })).toHaveAttribute("aria-current", "true");
    expect(within(list).getByRole("link", { name: /Coder/ })).not.toHaveAttribute("aria-current");
    expect(pane("books")).not.toBeNull();
  });

  it("marks no agent as chosen, and reads none for a pane, where the list stands alone", async () => {
    const width = window.innerWidth;
    window.innerWidth = 800;
    try {
      render(<Tree path="/admin/voice" />);
      expect(await screen.findByRole("link", { name: /Front Desk/ })).not.toHaveAttribute("aria-current");
      expect(screen.queryByRole("region", { name: "Front Desk" })).toBeNull();
    } finally {
      window.innerWidth = width;
    }
  });

  it("opens the agent the address names, and choosing another changes the address", async () => {
    renderAt("/admin/voice?agent=books");
    expect(pane("books")).not.toBeNull();
    fireEvent.click(screen.getByRole("link", { name: /Website Helper/ }));
    await waitFor(() => expect(pane("helper")).toHaveTextContent("it does not speak replies or take calls in a chat"));
  });

  it("says the voice, what it is used for, what a call does and who hears voice notes", async () => {
    renderAt("/admin/voice?agent=desk");
    await waitFor(() => expect(row("voice")).toHaveTextContent("Used for its spoken replies and calls."));
    expect(row("voice")).toHaveTextContent("Willow");
    expect(row("voice")).toHaveTextContent("Female · British · ElevenLabs");
    expect(row("calls")).toHaveTextContent("ElevenLabs listens, Front Desk answers with its own model, and Willow speaks.");
    expect(row("voice-notes")).toHaveTextContent("ElevenLabs turns them into text, for every agent.");
    expect(row("set-by-asking")).toBeNull();
  });

  it("says no call would start, and names no provider for one, when no voice account is connected", async () => {
    const off = (provider: string) => ({ provider, connected: false, reason: "not-connected", message: "Not connected." });
    connect(off("elevenlabs"), off("openai"));
    renderAt("/admin/voice?agent=desk");
    await waitFor(() => expect(row("calls")).toHaveTextContent("A call would not start: no voice account is connected."));
    // The row also holds the fixed words of its choices ("The agent itself listens ..."): no provider is named as the one that listens or speaks.
    for (const named of ["ElevenLabs listens", "OpenAI listens", "answers with its own model", "live model listens and answers"]) {
      expect(row("calls")).not.toHaveTextContent(named);
    }
    expect(row("voice")).not.toHaveTextContent("Used for its spoken replies and calls.");
    expect(row("voice")).not.toHaveTextContent("Its calls speak with");
    // Its own voice is on ElevenLabs: that sentence stands alone, with nothing before it.
    expect(row("voice")).toHaveTextContent("It can’t speak with this voice until ElevenLabs is connected, under Accounts & Pools.");
    expect(row("voice")).not.toHaveTextContent("Used for");
    expect(row("voice")).not.toHaveTextContent("Female");
    expect(screen.getByRole("button", { name: "Change Front Desk’s voice" })).toBeInTheDocument();
  });

  it("says an agent that comes with Arc can't speak with its voice until its provider is connected, and keeps today's words once connected", async () => {
    const off = (provider: string, reason = "not-connected") => ({
      provider,
      connected: false,
      reason,
      message: "Not connected.",
    });
    state.agents = [
      { id: "coordinator", name: "Coordinator", executionKind: "embedded", sessions: { count: 0 } },
      ...state.agents,
    ];
    state.configs.coordinator = { ttsVoiceId: "onwK4e9ZLuTAKqWW03F9", ttsVoiceName: "Daniel" };
    state.routes.coordinator = {
      speech: { provider: "microsoft", decidedBy: "list" },
      call: {},
      answers: {
        call: {
          steps: [
            { step: "listening", provider: "openai", decidedBy: "list" },
            { step: "speaking", provider: "elevenlabs", voice: "onwK4e9ZLuTAKqWW03F9", decidedBy: "agent" },
          ],
        },
        "spoken-reply": { steps: [{ step: "speaking", provider: "microsoft", decidedBy: "list" }] },
        "audio-say": {
          steps: [],
          refusal: { code: "provider_not_connected", message: "No voice provider is connected." },
        },
        transcription: { steps: [{ step: "listening", decidedBy: "list" }] },
      },
    };
    state.routes.books = {
      speech: { provider: "microsoft", decidedBy: "list" },
      call: {},
      answers: {
        call: {
          steps: [
            { step: "listening", provider: "openai", decidedBy: "list" },
            { step: "speaking", provider: "openai", decidedBy: "list" },
          ],
        },
        "spoken-reply": { steps: [{ step: "speaking", provider: "microsoft", decidedBy: "list" }] },
        "audio-say": {
          steps: [],
          refusal: { code: "provider_not_connected", message: "No voice provider is connected." },
        },
        transcription: { steps: [{ step: "listening", decidedBy: "list" }] },
      },
    };

    connect(off("elevenlabs"), off("openai"));
    renderAt("/admin/voice?agent=coordinator");
    await waitFor(() =>
      expect(row("voice")).toHaveTextContent(
        "It can’t speak with this voice until ElevenLabs is connected, under Accounts & Pools.",
      ),
    );
    expect(row("voice")).toHaveTextContent("Daniel");
    expect(row("voice")).not.toHaveTextContent("Used for");
    expect(row("voice")).not.toHaveTextContent("audio files");
    cleanup();

    // Unusable: account exists but cannot serve now.
    connect(off("elevenlabs", "switched-off"), off("openai"));
    renderAt("/admin/voice?agent=coordinator");
    await waitFor(() => expect(row("voice")).toHaveTextContent("It can’t speak with this voice right now."));
    expect(row("voice")).not.toHaveTextContent("Used for");
    cleanup();

    // Twin with one difference: ElevenLabs connected keeps today's words.
    connect("elevenlabs", off("openai"));
    renderAt("/admin/voice?agent=coordinator");
    await waitFor(() =>
      expect(row("voice")).toHaveTextContent("Used for its spoken replies. Its calls speak with ElevenLabs."),
    );
    expect(row("voice")).not.toHaveTextContent("It can’t speak with this voice");
    cleanup();

    // Standard voice keeps its no-account refusal wording when no voice account is connected.
    connect(off("elevenlabs"), off("openai"));
    renderAt("/admin/voice?agent=books");
    await waitFor(() =>
      expect(row("voice")).toHaveTextContent(
        "Microsoft now. Used for its spoken replies. It can’t make audio files until ElevenLabs or OpenAI is connected, under Accounts & Pools.",
      ),
    );
    cleanup();

    // Fast call running: the call's speaking step names the realtime provider, not the own voice's, so today's words stay.
    state.routes.coordinator = {
      speech: { provider: "microsoft", decidedBy: "list" },
      call: { realtime: { provider: "openai", voice: "marin" } },
      answers: {
        call: {
          mode: "realtime",
          steps: [
            { step: "conversing", provider: "openai", voice: "marin", decidedBy: "agent" },
            { step: "listening", provider: "openai", decidedBy: "agent" },
            { step: "speaking", provider: "openai", voice: "marin", decidedBy: "agent" },
          ],
        },
        "spoken-reply": { steps: [{ step: "speaking", provider: "microsoft", decidedBy: "list" }] },
        transcription: { steps: [{ step: "listening", provider: "openai", decidedBy: "list" }] },
      },
    };
    connect("openai", off("elevenlabs"));
    renderAt("/admin/voice?agent=coordinator");
    await waitFor(() => expect(row("voice")).toHaveTextContent("Used for its spoken replies."));
    expect(row("voice")).not.toHaveTextContent("It can’t speak with this voice");
  });

  it("drops call-mode and call-model claims on the Agents pane when no voice account can serve, and keeps them once one is connected", async () => {
    const off = (provider: string, reason = "not-connected") => ({
      provider,
      connected: false,
      reason,
      message: "Not connected.",
    });
    state.configs.desk = {
      ttsProvider: "elevenlabs",
      ttsVoiceId: "willow",
      ttsVoiceName: "Willow",
      ttsModel: "eleven_v3",
    };
    state.routes.desk = {
      speech: { provider: "elevenlabs", voice: "willow", decidedBy: "agent" },
      call: {},
      answers: {
        call: {
          steps: [
            { step: "listening", provider: "openai", decidedBy: "list" },
            { step: "speaking", provider: "elevenlabs", model: "eleven_flash_v2_5", voice: "willow", decidedBy: "agent" },
          ],
        },
        "spoken-reply": { steps: [{ step: "speaking", provider: "elevenlabs", voice: "willow", decidedBy: "agent" }] },
        transcription: { steps: [{ step: "listening", decidedBy: "list" }] },
      },
    };
    state.purposes = { ...fixtureModelPurposes(), callMode: "realtime" };

    // Unconnected: Same as other agents says only "Set in Services.", no fastCallProblem, no "(its calls speak with ...)".
    connect(off("elevenlabs"), off("openai"));
    renderAt("/admin/voice?agent=desk");
    await waitFor(() => expect(row("calls")).toHaveTextContent("A call would not start: no voice account is connected."));
    expect(row("calls")).toHaveTextContent("Set in Services.");
    expect(row("calls")).not.toHaveTextContent("A fast call now.");
    expect(row("calls")).not.toHaveTextContent("A standard call now.");
    expect(document.querySelector("[data-fast-call-problem]")).toBeNull();
    expect(row("set-by-asking")).toHaveTextContent("eleven_v3");
    expect(row("set-by-asking")).not.toHaveTextContent("its calls speak with");
    cleanup();

    // Unusable: accounts exist but none can serve.
    connect(off("elevenlabs", "switched-off"), off("openai"));
    renderAt("/admin/voice?agent=desk");
    await waitFor(() =>
      expect(row("calls")).toHaveTextContent("A call would not start: no voice account can be used right now."),
    );
    expect(row("calls")).toHaveTextContent("Set in Services.");
    expect(row("calls")).not.toHaveTextContent("A fast call now.");
    expect(document.querySelector("[data-fast-call-problem]")).toBeNull();
    expect(row("set-by-asking")).not.toHaveTextContent("its calls speak with");
    cleanup();

    // Twin with one difference: ElevenLabs connected (no realtime provider) keeps today's words for all three.
    connect("elevenlabs", off("openai"));
    renderAt("/admin/voice?agent=desk");
    await waitFor(() => expect(row("calls")).toHaveTextContent("A fast call now. Set in Services."));
    expect(document.querySelector("[data-fast-call-problem]")).toHaveTextContent(
      "No live model can serve now, so its calls are standard ones until one can.",
    );
    expect(row("set-by-asking")).toHaveTextContent("eleven_v3 (its calls speak with eleven_flash_v2_5)");
  });

  it("names what the standard voice is now", async () => {
    renderAt("/admin/voice?agent=books");
    await waitFor(() => expect(row("voice")).toHaveTextContent("Clementine on ElevenLabs now."));
    expect(row("voice")).toHaveTextContent("Standard voice");
  });

  it("shows the plan's refusal of the voice in the voice's row", async () => {
    state.plans = { desk: { refused: true, voiceId: "willow", message: "The free plan can’t use Willow." } };
    renderAt("/admin/voice?agent=desk");
    await waitFor(() => expect(row("voice")).toHaveTextContent("The free plan can’t use Willow."));
  });
});

describe("Voice > Agents > Change", () => {
  it("saves nothing until its button is pressed, then writes only the voice", async () => {
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    expect(within(dialog).getByRole("radio", { name: "Willow" })).toHaveAttribute("aria-checked", "true");
    expect(within(dialog).getByRole("button", { name: "Use this voice" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("radio", { name: "Clementine" }));
    expect(saves()).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Clementine" }));
    await waitFor(() => expect(saves()).toEqual([{ agentId: "desk", config: { ttsVoiceId: "clementine", ttsVoiceName: "Clementine" } }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Cancel leaves the voice as it was", async () => {
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Clementine" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(saves()).toEqual([]);
  });

  it("Standard voice hands the agent back to the installation's voice, and says what else goes", async () => {
    state.configs.desk = { ...state.configs.desk, ttsModel: "eleven_v4" };
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Standard voice" }));
    expect(dialog).toHaveTextContent("This also clears its own speech model.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use standard voice" }));
    await waitFor(() => expect(saves()).toEqual([{ agentId: "desk", followLists: true }]));
  });

  it("an agent on the standard voice starts there, and gets a provider with its first voice", async () => {
    renderAt("/admin/voice?agent=books");
    const dialog = await openChange("Bookkeeping");
    expect(within(dialog).getByRole("radio", { name: "Standard voice" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Clementine" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Clementine" }));
    await waitFor(() =>
      expect(saves()).toEqual([
        { agentId: "books", config: { ttsProvider: "elevenlabs", ttsVoiceId: "clementine", ttsVoiceName: "Clementine" } },
      ]),
    );
  });

  it("shows a play button only for a voice with a sample", async () => {
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    const library = () => within(dialog.querySelector("[data-voice-list]") as HTMLElement);
    expect(library().getByRole("button", { name: "Hear Clementine" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("radio", { name: "OpenAI" }));
    await within(dialog).findByRole("radio", { name: "Marin" });
    expect(within(dialog).queryByRole("button", { name: "Hear Marin" })).toBeNull();
  });

  it("names the standard voice, with its sample, for an agent that has one of its own", async () => {
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    expect(await within(dialog).findByText("Clementine on ElevenLabs now. Follows Services.")).toBeInTheDocument();
    // Once for the standard voice and once in the list.
    expect(within(dialog).getAllByRole("button", { name: "Hear Clementine" })).toHaveLength(2);
  });

  it("names only the service when no agent uses the standard voice", async () => {
    state.agents = state.agents.filter((agent) => agent.id !== "books");
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    expect(within(dialog).getAllByRole("button", { name: "Hear Clementine" })).toHaveLength(1);
    expect(dialog).toHaveTextContent("Follows Services.");
  });
});

describe("Voice > Agents > When you call it", () => {
  it("writes the agent's own kind of call, and Same as other agents clears it", async () => {
    renderAt("/admin/voice?agent=desk");
    fireEvent.click(await screen.findByRole("radio", { name: "Standard call" }));
    await waitFor(() => expect(saves()).toEqual([{ agentId: "desk", config: { callMode: "chained" } }]));
    await waitFor(() => expect(screen.getByRole("radio", { name: "Same as other agents" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("radio", { name: "Same as other agents" }));
    await waitFor(() => expect(saves()[1]).toEqual({ agentId: "desk", config: { callMode: null } }));
  });

  it("offers a voice on fast calls only while its calls are fast", async () => {
    renderAt("/admin/voice?agent=desk");
    const fast = await screen.findByRole("radio", { name: "Fast call" });
    expect(screen.queryByRole("combobox", { name: "Voice on fast calls" })).toBeNull();
    fireEvent.click(fast);
    await waitFor(() => expect(saves()).toEqual([{ agentId: "desk", config: { callMode: "realtime" } }]));
    expect(await screen.findByRole("combobox", { name: "Voice on fast calls" })).toHaveTextContent("Default");
  });
});

describe("Voice > Agents > a voice that could not be read", () => {
  it("is said to be so, with no voice, Change or choice of call, until it is read", async () => {
    state.refused.add("desk");
    renderAt("/admin/voice?agent=desk");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The voice of Front Desk could not be read.");
    expect(pane("desk")).not.toHaveTextContent("Standard voice");
    expect(screen.queryByRole("button", { name: /^Change/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Standard call" })).toBeNull();
    state.refused.clear();
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(row("voice")).toHaveTextContent("Willow"));
  });

  it("is read again on a reconnect", async () => {
    state.refused.add("desk");
    const view = renderAt("/admin/voice?agent=desk");
    await screen.findByRole("alert");
    state.refused.clear();
    state.status = "disconnected";
    view.rerender(<Tree path="/admin/voice?agent=desk" />);
    state.status = "connected";
    view.rerender(<Tree path="/admin/voice?agent=desk" />);
    await waitFor(() => expect(row("voice")).toHaveTextContent("Willow"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the stored voice and says what it uses now could not be read", async () => {
    state.refused.add("desk:route");
    renderAt("/admin/voice?agent=desk");
    expect(await screen.findByRole("alert")).toHaveTextContent("What Front Desk uses now could not be read.");
    expect(row("voice")).toHaveTextContent("Willow");
    expect(row("calls")).toHaveTextContent("What a call does now could not be read.");
    expect(row("voice-notes")).toHaveTextContent("Who turns them into text could not be read.");
  });
});

describe("Voice > Agents > an installation with many agents", () => {
  type Ask = { agentId: string; route?: boolean; checkPlan?: boolean };
  const MANY = Array.from({ length: 100 }, (_, index) => `agent-${index}`);

  /** Holds every voice read until it is let go, as a busy runtime does, and says how many wait at once. */
  function holdReads() {
    const waiting: Array<{ ask: Ask; answer: () => void }> = [];
    const asked: Ask[] = [];
    const most = { list: 0 };
    const answerNow = state.request.getMockImplementation() as (method: string, params: Ask) => Promise<unknown>;
    // The pane's own two reads name its agent; everything else is the list's.
    state.request.mockImplementation((method: string, params: Ask) => {
      if (method !== "voice.config.get") return answerNow(method, params);
      asked.push(params);
      return new Promise((resolve) => {
        waiting.push({ ask: params, answer: () => resolve(answerNow(method, params)) });
        most.list = Math.max(most.list, waiting.filter(({ ask }) => ask.agentId !== "agent-99").length);
      });
    });
    const letGo = async (which: (ask: Ask) => boolean) => {
      for (let entry = waiting.findIndex(({ ask }) => which(ask)); entry >= 0; entry = waiting.findIndex(({ ask }) => which(ask))) {
        const [next] = waiting.splice(entry, 1);
        await act(async () => next.answer());
      }
    };
    return { asked, most, letGo };
  }

  beforeEach(() => {
    state.agents = MANY.map((id) => ({ id, name: `Name ${id}.`, executionKind: "embedded", sessions: { count: 0 } }));
    state.configs = {};
    state.routes = Object.fromEntries(MANY.map((id) => [id, standardRoute("elevenlabs", "clementine", "list")]));
  });

  const line = (id: string) => document.querySelector(`[data-voice-agent="${id}"]`) as HTMLElement;

  it("shows the chosen agent's voice while the list still waits, and never asks for them all at once", async () => {
    const reads = holdReads();
    renderAt("/admin/voice?agent=agent-99");
    await waitFor(() => expect(reads.asked.some((ask) => ask.agentId === "agent-0")).toBe(true));
    await reads.letGo((ask) => ask.agentId === "agent-99");
    await waitFor(() => expect(row("voice")).toHaveTextContent("Clementine on ElevenLabs now."));
    expect(line("agent-0")).not.toHaveTextContent("Standard voice");
    expect(reads.most.list).toBeLessThanOrEqual(2);

    await reads.letGo(() => true);
    await waitFor(() => expect(line("agent-99")).toHaveTextContent("Standard voice"));
    expect(MANY.filter((id) => !line(id).textContent?.includes("Standard voice"))).toEqual([]);
    expect(reads.most.list).toBeLessThanOrEqual(2);
    // The costly answer is asked for the pane's agent alone.
    expect(reads.asked.filter((ask) => ask.route).map((ask) => ask.agentId)).toEqual(["agent-99"]);
  });

  it("asks in full, for itself, an agent whose own calls are set to fast, and says when that can't be read", async () => {
    for (const id of ["agent-3", "agent-4", "agent-5"]) state.configs[id] = { callMode: "realtime" };
    // Fast calls that a service can run, fast calls none can, and an answer that is refused.
    state.routes["agent-3"] = { ...standardRoute("elevenlabs", "clementine", "list"), call: { realtime: { provider: "openai" } } };
    state.refused.add("agent-5:route");
    renderAt("/admin/voice?agent=agent-99");
    await waitFor(() => expect(line("agent-3")).toHaveTextContent("Standard voice · Fast calls"));
    await waitFor(() => expect(line("agent-5")).toHaveTextContent("Its voice could not be read"));
    await waitFor(() => expect(line("agent-4")).toHaveTextContent("Standard voice"));
    expect(line("agent-4")).not.toHaveTextContent("Fast calls");
  });

  it("asks every agent in full where the installation's own calls are fast", async () => {
    state.purposes = { ...fixtureModelPurposes(), callMode: "realtime" };
    state.routes["agent-7"] = { ...standardRoute("elevenlabs", "clementine", "list"), call: { realtime: { provider: "openai" } } };
    renderAt("/admin/voice?agent=agent-99");
    await waitFor(() => expect(line("agent-7")).toHaveTextContent("Standard voice · Fast calls"));
    await waitFor(() => expect(line("agent-98")).toHaveTextContent("Standard voice"));
    expect(line("agent-98")).not.toHaveTextContent("Fast calls");
  });

  it("asks for no more agents once the page is left", async () => {
    const reads = holdReads();
    const { unmount } = renderAt("/admin/voice?agent=agent-99");
    await waitFor(() => expect(reads.asked.some((ask) => ask.agentId === "agent-0")).toBe(true));
    unmount();
    const before = reads.asked.length;
    await reads.letGo(() => true);
    expect(reads.asked.length).toBe(before);
  });
});

describe("Voice > Agents > the roster", () => {
  it("says the agents could not be read, never that none matches", async () => {
    state.monitor.read = false;
    renderAt("/admin/voice");
    expect(screen.queryByText("No agent matches.")).toBeNull();
    cleanup();
    state.monitor.error = "offline";
    renderAt("/admin/voice");
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The agents could not be read.");
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(state.monitor.refresh).toHaveBeenCalled();
  });

  it("says No agent matches for a search only", () => {
    renderAt("/admin/voice");
    fireEvent.change(screen.getByRole("searchbox", { name: "Find an agent" }), { target: { value: "zzz" } });
    expect(screen.getByText("No agent matches.")).toBeInTheDocument();
  });

  it("opens no other agent for an address that names one that isn't here", () => {
    renderAt("/admin/voice?agent=gone");
    expect(screen.getByText(/The agent in this address isn’t here/)).toBeInTheDocument();
    expect(document.querySelector("[data-agent-voice-pane]")).toBeNull();
  });
});

describe("Voice > Agents > a voice on another service", () => {
  it("says who will speak, and moves the agent there with its listening", async () => {
    state.configs.desk = { ...state.configs.desk, sttProvider: "elevenlabs" };
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    fireEvent.click(within(dialog).getByRole("radio", { name: "OpenAI" }));
    fireEvent.click(await within(dialog).findByRole("radio", { name: "Marin" }));
    expect(dialog).toHaveTextContent("This makes it speak with OpenAI, and listen with it on calls.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Marin" }));
    await waitFor(() =>
      expect(saves()).toEqual([
        { agentId: "desk", config: { ttsProvider: "openai", sttProvider: "openai", ttsVoiceId: "marin", ttsVoiceName: "Marin" } },
      ]),
    );
  });

  it("never saves a voice picked on one service under another", async () => {
    renderAt("/admin/voice?agent=desk");
    const dialog = await openChange("Front Desk");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Clementine" }));
    fireEvent.click(within(dialog).getByRole("radio", { name: "OpenAI" }));
    await within(dialog).findByRole("radio", { name: "Marin" });
    expect(within(dialog).getByRole("button", { name: "Use this voice" })).toBeDisabled();
    expect(saves()).toEqual([]);
  });

  it("says a service that isn't connected, with the way to connect it, and only once that is known", async () => {
    connect({ provider: "elevenlabs", connected: false, reason: "needs-api-key", message: "ElevenLabs needs an API key." }, "openai");
    renderAt("/admin/voice?agent=desk");
    fireEvent.click(await screen.findByRole("button", { name: "Change Front Desk’s voice" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("ElevenLabs needs an API key.");
    expect(within(dialog).getByRole("link", { name: "Open Accounts & Pools" })).toHaveAttribute("href", "/admin/accounts");
    cleanup();
    connect();
    connections.error = "offline";
    renderAt("/admin/voice?agent=desk");
    fireEvent.click(await screen.findByRole("button", { name: "Change Front Desk’s voice" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("The voice services could not be read.");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("connected");
  });
});

describe("Voice > Agents > fast calls", () => {
  const OPENAI = { provider: "openai", model: "gpt-realtime", modelName: "GPT Realtime", voices: ["marin", "cedar"], defaultVoice: "marin" };
  const GROK = { provider: "xai", model: "grok-voice", modelName: "Grok Voice", voices: ["eve", "rex"], defaultVoice: "eve" };
  const fast = () => screen.findByRole("radio", { name: "Fast call" });
  const voiceChoice = () => screen.findByRole("combobox", { name: "Voice on fast calls" });
  const pick = async (name: string) => {
    fireEvent.keyDown(await voiceChoice(), { key: "ArrowDown" });
    fireEvent.click(within(await screen.findByRole("listbox")).getByRole("option", { name }));
  };

  it("writes the service and voice chosen for them, and Default clears both", async () => {
    state.configs.desk = { ...state.configs.desk, callMode: "realtime" };
    state.fastVoices = [OPENAI, GROK];
    renderAt("/admin/voice?agent=desk");
    await pick("Rex");
    await waitFor(() => expect(saves()).toEqual([{ agentId: "desk", config: { realtimeProvider: "xai", realtimeVoice: "rex" } }]));
    await waitFor(async () => expect(await voiceChoice()).toHaveTextContent("Rex · Grok (xAI)"));
    await pick("Default");
    await waitFor(() => expect(saves()[1]).toEqual({ agentId: "desk", config: { realtimeProvider: null, realtimeVoice: null } }));
  });

  it("keeps a saved voice in view when its service can't serve now", async () => {
    state.configs.desk = { ...state.configs.desk, callMode: "realtime", realtimeProvider: "xai", realtimeVoice: "rex" };
    state.fastVoices = [OPENAI];
    renderAt("/admin/voice?agent=desk");
    expect(await voiceChoice()).toHaveTextContent("Rex · Grok (xAI)");
    fireEvent.keyDown(await voiceChoice(), { key: "ArrowDown" });
    expect(await screen.findByRole("option", { name: /Rex · Grok \(xAI\) \(can’t serve now\)/ })).toBeInTheDocument();
  });

  it("can't be chosen until a service can run one, saying what each still needs", async () => {
    const cases: Array<[Parameters<typeof connect>, RegExp]> = [
      [["elevenlabs"], /Connect OpenAI or Grok \(xAI\) for voice to choose this/],
      [["xai"], /can’t run fast calls on Grok \(xAI\)/],
      [[{ provider: "openai", connected: true, liveCalls: false, liveCallsMessage: "No calls there." }], /at its own public address/],
    ];
    for (const [providers, why] of cases) {
      connect(...providers);
      renderAt("/admin/voice?agent=books");
      expect(await fast()).toBeDisabled();
      expect(row("calls")).toHaveTextContent(why);
      cleanup();
    }
  });

  it("asks nobody to connect a service while the services are not known", async () => {
    connect();
    renderAt("/admin/voice?agent=books");
    expect(await fast()).toBeDisabled();
    expect(row("calls")).not.toHaveTextContent("Connect OpenAI");
    cleanup();
    connections.error = "offline";
    renderAt("/admin/voice?agent=books");
    await fast();
    expect(row("calls")).toHaveTextContent("Which services can run one could not be read.");
  });

  it("can be chosen with Grok alone where it runs, and reads an older file's switch as fast", async () => {
    connect("xai");
    state.fastVoices = [GROK];
    renderAt("/admin/voice?agent=books");
    await waitFor(async () => expect(await fast()).toBeEnabled());
    cleanup();
    state.configs.books = { realtimeMode: true };
    renderAt("/admin/voice?agent=books");
    expect(await fast()).toHaveAttribute("aria-checked", "true");
  });

  it("says before any call that the agent's service takes none, in the runtime's words", async () => {
    connect("elevenlabs", { provider: "openai", connected: true, liveCalls: false, liveCallsMessage: "OpenAI takes no call at that address." });
    state.configs.desk = { ttsProvider: "openai", ttsVoiceId: "marin", ttsVoiceName: "Marin" };
    renderAt("/admin/voice?agent=desk");
    await waitFor(() => expect(row("calls")).toHaveTextContent("OpenAI takes no call at that address."));
  });
});
