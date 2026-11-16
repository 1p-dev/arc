/** @vitest-environment jsdom */

// Chat settings › All chats › Voice (Frank, 2026-11-15: "can we also get voice settings in the settings modal - very
// usefull to have it there (for the agent ofc) - make a voice menu item", then 2026-11-16: "the voice modal is very
// messy, it needs tabs i think"). Its own item after Messages, with three tabs: Calls, the chat's agent's own voice,
// drawn by the agent page's own Voice section (AgentVoiceEditor, on voice.config.get and voice.config.set); Voice
// messages, the voice options beside the chat input as one list of rows; and All agents, the language every agent's
// calls are spoken in, chosen from a list and never typed (a typed 24-character id broke a Fast voice call the same
// night). The Voice Harness's call profile takes the same picker.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RosterAgent = { id: string; name: string; sandbox?: boolean; executionKind?: "embedded" | "a2a"; sessions: { count: number } };

const state = vi.hoisted(() => {
  const request = vi.fn();
  // The gateway's events, as the page hears them (`voice.config.changed`).
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const on = (event: string, handler: (payload: unknown) => void) => {
    const set = listeners.get(event) ?? new Set();
    set.add(handler);
    listeners.set(event, set);
    return () => set.delete(handler);
  };
  return {
    agents: [] as RosterAgent[],
    configs: {} as Record<string, Record<string, unknown>>,
    request,
    listeners,
    gateway: { request, on },
    listProviderVoices: vi.fn(async (_request: { provider: string }) => [
      { voiceId: "aria", name: "Aria", category: "premade" },
      { voiceId: "brook", name: "Brook", category: "premade" },
      { voiceId: "nina", name: "Nina", category: "professional" },
    ]),
  };
});
// One answer for every render, as the real hook's memoised one is: a new `api` on each render would start a new voice
// list read on each render, which never settles.
const voiceConnections = vi.hoisted(() => ({
  connections: [
    { provider: "elevenlabs", connected: true as const, liveCalls: true as const },
    { provider: "openai", connected: true as const, liveCalls: true as const },
  ],
  connected: ["elevenlabs", "openai"],
  api: { listProviderVoices: (request: { provider: string }) => state.listProviderVoices(request) },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { defaultId: "main", mainKey: "agent:main:main", agents: state.agents }, loading: false, error: null }),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: () => voiceConnections,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ALL_CHATS_SECTION, VOICE_SECTION } from "@/components/chat-settings/all-chats/all-chats-section";
import VoiceAllAgentsPage from "@/components/chat-settings/all-chats/VoiceAllAgentsPage";
import VoiceCallsPage from "@/components/chat-settings/all-chats/VoiceCallsPage";
import VoiceMessagesPage from "@/components/chat-settings/all-chats/VoiceMessagesPage";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { defaultVoiceSettings, VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

const MAI: RosterAgent = { id: "main", name: "Mai", executionKind: "embedded", sessions: { count: 0 } };
const NOVA: RosterAgent = { id: "nova", name: "Nova", executionKind: "embedded", sessions: { count: 0 } };
const SCOUT: RosterAgent = { id: "scout", name: "Scout", sandbox: true, executionKind: "embedded", sessions: { count: 0 } };
const FAR: RosterAgent = { id: "far", name: "Far", executionKind: "a2a", sessions: { count: 0 } };

/** The runtime's own answer (own-voice.ts hasOwnVoice): a stored provider, voice or model. */
const ownVoiceOf = (config: Record<string, unknown>) =>
  ["ttsProvider", "ttsVoiceId", "ttsModel", "sttProvider", "sttModel"].some((field) => Boolean(config[field]));

const VOICE_SETTINGS_KEY = "aa:voice-settings";
// The Voice Harness's old free-text box saved this; OpenAI Realtime refused the call over it (2026-11-15).
const TYPED_ID = "zqsudw0xdruwhfol0rvmrpmq";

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
  // Radix Select scrolls its options into view, which jsdom lacks.
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  window.localStorage.clear();
  state.agents = [MAI, NOVA, SCOUT, FAR];
  state.configs = {
    main: { ttsProvider: "elevenlabs", ttsVoiceId: "aria", ttsVoiceName: "Aria" },
    nova: { ttsProvider: "elevenlabs", ttsVoiceId: "nina", ttsVoiceName: "Nina" },
  };
  state.request.mockReset().mockImplementation(async (method: string, params: { agentId: string; config?: Record<string, unknown> }) => {
    if (method === "voice.config.get") {
      const config = state.configs[params.agentId] ?? {};
      return { ok: true, payload: { config, ownVoice: ownVoiceOf(config), voiceEnabled: true } };
    }
    if (method === "voice.config.set") {
      state.configs[params.agentId] = { ...(state.configs[params.agentId] ?? {}), ...params.config };
      return { ok: true, payload: { config: state.configs[params.agentId], ownVoice: ownVoiceOf(state.configs[params.agentId]) } };
    }
    if (method === "voice.models") return { ok: true, payload: { revision: 1, providers: {} } };
    return { ok: false, error: { message: `unexpected ${method}` } };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
});

/** The three tabs' pages, one after the other (the frame shows one at a time; each loads and saves its own data). */
function renderPage(sessionKey: string | null = "agent:main:chat-2", agentId?: string, readOnly = false) {
  const props = { sessionKey, readOnly, agentId };
  return render(
    <MemoryRouter>
      <VoiceSettingsProvider>
        <div data-tab="calls">
          <VoiceCallsPage {...props} />
        </div>
        <div data-tab="messages">
          <VoiceMessagesPage {...props} />
        </div>
        <div data-tab="all-agents">
          <VoiceAllAgentsPage />
        </div>
      </VoiceSettingsProvider>
    </MemoryRouter>,
  );
}

const tab = (id: string) => document.querySelector(`[data-tab="${id}"]`) as HTMLElement;
/** The Calls tab keeps the agent's voice under one row (its source, provider and voices), closed until opened. */
const VOICE_ROW = { name: /^(Voice|Spoken replies \(outside calls\))/ } as const;
const voiceRow = () => within(screen.getByTestId("agent-voice")).getByRole("button", VOICE_ROW);
/** Opens the row once the agent's voice has loaded. */
const openVoice = async () => fireEvent.click(await within(await screen.findByTestId("agent-voice")).findByRole("button", VOICE_ROW));

const voiceSets = () => state.request.mock.calls.filter(([method]) => method === "voice.config.set").map(([, params]) => params);
const storedLanguage = () => JSON.parse(window.localStorage.getItem(VOICE_SETTINGS_KEY) ?? "{}").sttLanguage;
const languagePicker = () => screen.getByRole("combobox", { name: "Call language" });

async function chooseLanguage(name: string) {
  fireEvent.keyDown(languagePicker(), { key: "ArrowDown" });
  const list = await screen.findByRole("listbox");
  fireEvent.click(within(list).getByRole("option", { name }));
}

describe("All chats › Voice", () => {
  it("is its own item in the menu, after Messages, with three tabs, and its old address opens Calls", () => {
    expect(ALL_CHATS_SECTION.pages.map((page) => `${page.id}:${page.label}`)).toEqual([
      "display:Display",
      "security:Security",
      "messages:Messages",
    ]);
    expect(VOICE_SECTION).toMatchObject({ id: "voice", label: "Voice", tabbed: true, formerPages: ["all/voice"] });
    expect(VOICE_SECTION.pages.map((page) => `${page.id}:${page.label}`)).toEqual([
      "calls:Calls",
      "messages:Voice messages",
      "all-agents:All agents",
    ]);
  });

  it("draws the agent page's own voice section for the chat's agent, under the pane's title", async () => {
    renderPage();
    const heading = screen.getByRole("heading", { level: 3, name: "Mai's voice" });
    const section = screen.getByTestId("agent-voice");
    expect(section).toHaveAttribute("aria-labelledby", heading.id);
    expect(within(section).queryByRole("heading", { level: 2 })).toBeNull();
    await waitFor(() => expect(section.querySelector('[data-voice-choice="brook"]')).not.toBeNull());
    // The voice in one line, on the row it is chosen under; the row opens on the search and the voices.
    expect(voiceRow()).toHaveTextContent("Aria · ElevenLabs");
    expect(within(section).queryByRole("searchbox", { name: "Search voices" })).toBeNull();
    await openVoice();
    expect(within(section).getByRole("searchbox", { name: "Search voices" })).toBeInTheDocument();
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "main", checkPlan: true, realtimeWith: true });
    const mode = screen.getByRole("group", { name: "Call mode" });
    expect(within(mode).getByRole("radio", { name: "Default" })).toHaveAttribute("aria-checked", "true");
    // A voice that speaks its replies says nothing about them.
    expect(section.querySelector("[data-voice-replies-not-spoken]")).toBeNull();
  });

  it("is, on the new chat page with no chat yet, for the agent the greeting names", async () => {
    renderPage(null, "nova");
    expect(screen.getByRole("heading", { name: "Nova's voice" })).toBeInTheDocument();
    await waitFor(() => expect(voiceRow()).toHaveTextContent("Nina · ElevenLabs"));
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "nova", checkPlan: true, realtimeWith: true });
  });

  it("saves the agent's voice with Save, for that agent alone, through the agent's voice RPC", async () => {
    renderPage();
    await openVoice();
    const brook = await screen.findByRole("button", { name: /^Brook/, pressed: false });
    fireEvent.click(brook);
    expect(brook).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(voiceSets()).toEqual([{ agentId: "main", config: { ttsVoiceId: "brook", ttsVoiceName: "Brook" } }]),
    );
    expect(state.configs.nova.ttsVoiceId).toBe("nina");
    await waitFor(() => expect(voiceRow()).toHaveTextContent("Brook · ElevenLabs"));
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  // Frank, 2026-11-16: "how do i select grok for using voice, i cant find anywhere to do it".
  it("chooses another connected provider's voice, and saving moves the agent's voice to that provider", async () => {
    state.listProviderVoices.mockImplementation(async ({ provider }: { provider: string }) =>
      provider === "openai"
        ? [{ voiceId: "cedar", name: "Cedar", category: "built-in" }]
        : [{ voiceId: "aria", name: "Aria", category: "premade" }],
    );
    renderPage();
    await openVoice();
    const choice = await screen.findByRole("group", { name: "Voice provider" });
    fireEvent.click(within(choice).getByRole("radio", { name: "OpenAI" }));
    expect(await screen.findByText(/Saving a voice here makes this agent speak with OpenAI/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: /^Cedar/, pressed: false }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(voiceSets()).toEqual([
        { agentId: "main", config: { ttsProvider: "openai", ttsVoiceId: "cedar", ttsVoiceName: "Cedar" } },
      ]),
    );
  });

  it("starts the choice again on another provider, so a voice chosen on one is never saved on the other", async () => {
    state.listProviderVoices.mockImplementation(async ({ provider }: { provider: string }) =>
      provider === "openai"
        ? [{ voiceId: "cedar", name: "Cedar", category: "built-in" }]
        : [{ voiceId: "aria", name: "Aria", category: "premade" }, { voiceId: "brook", name: "Brook", category: "premade" }],
    );
    renderPage();
    await openVoice();
    fireEvent.click(await screen.findByRole("button", { name: /^Brook/, pressed: false }));
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("group", { name: "Voice provider" })).getByRole("radio", { name: "OpenAI" }));
    expect(await screen.findByRole("button", { name: /^Cedar/, pressed: false })).toBeInTheDocument();
    // Brook was ElevenLabs': nothing is chosen on OpenAI, so there is nothing to save.
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(voiceSets()).toEqual([]);
  });

  it("says what a call uses now under Fast voice, from the voice resolver", async () => {
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: { agentId: string; route?: boolean }) => {
      if (method === "voice.config.get" && params.route) {
        return {
          ok: true,
          payload: {
            config: state.configs[params.agentId] ?? {},
            route: {
              answers: {
                call: {
                  mode: "realtime",
                  steps: [{ step: "conversing", provider: "openai", voice: "marin", decidedBy: "call-mode" }],
                },
              },
            },
          },
        };
      }
      return base!(method, params as never);
    });
    renderPage();
    const line = await waitFor(() => {
      const found = document.querySelector("[data-voice-call-now]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    // It names the provider and voice and what chose them, pointing at Realtime with (2026-11-17).
    expect(line).toHaveTextContent("A call runs realtime now: OpenAI, Marin (its call mode, Realtime; Realtime with: Default).");
    expect(line).not.toHaveTextContent("whatever voice");
    // The tab keeps to the call: what the agent uses for every use stays on the agent's page.
    expect(tab("calls").querySelector("[data-agent-voice-answers]")).toBeNull();
  });

  it("names each chained call step's own list: speaking from Speech, listening from Listening on calls", async () => {
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: { agentId: string; route?: boolean }) => {
      if (method === "voice.config.get" && params.route) {
        return {
          ok: true,
          payload: {
            config: state.configs[params.agentId] ?? {},
            route: {
              answers: {
                call: {
                  mode: "chained",
                  steps: [
                    { step: "listening", provider: "elevenlabs", decidedBy: "list" },
                    { step: "speaking", provider: "openai", decidedBy: "list" },
                  ],
                },
              },
            },
          },
        };
      }
      return base!(method, params as never);
    });
    renderPage();
    const line = await waitFor(() => {
      const found = document.querySelector("[data-voice-call-now]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(line).toHaveTextContent("A call speaks with OpenAI (the Speech list)");
    expect(line).toHaveTextContent("listens with ElevenLabs (the Listening on calls list)");
  });

  // mai, 2026-11-16: a page read before the agent's voice changed elsewhere kept showing the old voice.
  it("reads the agent's voice again when it changes elsewhere, and not for another agent's", async () => {
    renderPage();
    await waitFor(() => expect(voiceRow()).toHaveTextContent("Aria · ElevenLabs"));
    const reads = () => state.request.mock.calls.filter(([method, params]) => method === "voice.config.get" && !params.route).length;
    const before = reads();
    state.configs.main = { ttsProvider: "elevenlabs", ttsVoiceId: "brook", ttsVoiceName: "Brook" };
    act(() => state.listeners.get("voice.config.changed")?.forEach((handler) => handler({ agentId: "nova" })));
    expect(reads()).toBe(before);
    const answerReads = () =>
      state.request.mock.calls.filter(([method, params]) => method === "voice.config.get" && params.route).length;
    const answersBefore = answerReads();
    act(() => state.listeners.get("voice.config.changed")?.forEach((handler) => handler({ agentId: "main" })));
    // What is shown stays while the read is out: no loader in its place.
    expect(screen.queryByText("Loading the voice settings…")).toBeNull();
    expect(screen.getByTestId("agent-voice")).toBeInTheDocument();
    await waitFor(() => expect(voiceRow()).toHaveTextContent("Brook · ElevenLabs"));
    expect(reads()).toBeGreaterThan(before);
    // What a call uses now is read again too.
    expect(answerReads()).toBeGreaterThan(answersBefore);
  });

  // mai, 2026-11-16: with Fast voice on, the voice picker read as if it still chose the call's voice.
  it("says, with its calls realtime, that the voice under its row speaks replies outside calls, not calls", async () => {
    state.configs.main = { ...state.configs.main, realtimeMode: true };
    renderPage();
    const row = await waitFor(() => voiceRow());
    expect(row).toHaveTextContent("Spoken replies (outside calls)");
    const note = () => screen.getByTestId("agent-voice").querySelector("[data-spoken-replies-note]");
    // Kept mounted, closed with its row: seen only once opened.
    expect(note()).not.toBeVisible();
    await openVoice();
    expect(note()).toBeVisible();
    expect(note()).toHaveTextContent("Its calls run realtime, on what Realtime with names.");
    expect(note()).toHaveTextContent("This voice speaks the agent's replies outside calls.");
  });

  // mai, roll 92: an agent whose voice could not speak a reply was shown as speaking with it.
  it("says plainly when spoken replies cannot speak with the agent's voice", async () => {
    const base = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params: { agentId: string; route?: boolean }) => {
      if (method === "voice.config.get" && params.route) {
        return {
          ok: true,
          payload: {
            config: state.configs[params.agentId] ?? {},
            route: {
              answers: {
                "spoken-reply": {
                  steps: [{ step: "speaking", provider: "acme", decidedBy: "agent" }],
                  refusal: { message: "Acme has no speech on this instance, so spoken replies cannot speak with this voice." },
                },
              },
            },
          },
        };
      }
      return base!(method, params as never);
    });
    renderPage();
    const notice = await waitFor(() => {
      const found = document.querySelector("[data-voice-replies-not-spoken]");
      expect(found).toBeTruthy();
      return found as HTMLElement;
    });
    expect(notice).toHaveTextContent("Spoken replies are not spoken: Acme has no speech on this instance");
  });

  it("sets the agent's call mode through the same RPC, as the agent page's Call mode does", async () => {
    renderPage();
    const mode = await screen.findByRole("group", { name: "Call mode" });
    const realtime = within(mode).getByRole("radio", { name: "Realtime" });
    fireEvent.click(realtime);
    await waitFor(() => expect(voiceSets()).toEqual([{ agentId: "main", config: { callMode: "realtime" } }]));
    await waitFor(() => expect(realtime).toHaveAttribute("aria-checked", "true"));
  });

  it("says why for an agent that does not speak here, with no controls and no read of its voice", async () => {
    renderPage("agent:scout:chat-1");
    expect(screen.getByRole("heading", { name: "Scout's voice" })).toBeInTheDocument();
    expect(document.querySelector('[data-voice-not-voiced="sandboxed"]')).toHaveTextContent("it does not speak replies or take calls");
    cleanup();
    renderPage("agent:far:chat-1");
    expect(document.querySelector('[data-voice-not-voiced="remote"]')).toHaveTextContent("set on the instance it runs on");
    expect(screen.queryByTestId("agent-voice")).toBeNull();
    expect(state.request).not.toHaveBeenCalledWith("voice.config.get", expect.anything());
  });

  it("keeps each tab to its own: the call voice, the voice messages as one list of rows, and every agent's", async () => {
    renderPage();
    // Calls: the agent's voice and what a call uses now; what it uses for every use stays on the agent's page.
    const calls = tab("calls");
    expect(within(calls).getByTestId("agent-voice")).toBeInTheDocument();
    await waitFor(() => expect(calls.querySelector("[data-voice-choice]")).not.toBeNull());
    expect(calls.querySelector("[data-agent-voice-answers]")).toBeNull();
    // Voice messages: one line saying where they apply, then the voice options and the playback speed on one surface.
    const messages = within(tab("messages")).getByRole("region", { name: "Voice messages" });
    // One line says what the rows do not: where they are kept, and that Speak back is the chat's own.
    expect(within(messages).getByText("Kept in this browser, for every chat, except Speak back, which is this chat's.")).toBeInTheDocument();
    const rows = within(messages).getByTestId("voice-options-body");
    expect(rows).toHaveAttribute("data-layout", "rows");
    expect(within(rows).getByRole("checkbox", { name: "Speak back" })).toBeInTheDocument();
    expect(within(rows).getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
    expect(within(rows).getByRole("checkbox", { name: "Auto send" })).toBeInTheDocument();
    expect(within(rows).getByRole("group", { name: "Playback speed" })).toBeInTheDocument();
    // No heading of its own over the rows: the tab names it.
    expect(within(messages).queryByRole("heading", { level: 3 })).toBeNull();
    expect(within(messages).queryByRole("link")).toBeNull();
    // All agents: the calls' language, chosen from a list, and the way to the voice lists.
    const all = within(tab("all-agents")).getByRole("region", { name: "All agents" });
    expect(within(all).getByText("For every agent's calls and voice.")).toBeInTheDocument();
    expect(within(all).getByRole("combobox", { name: "Call language" })).toHaveTextContent("English");
    expect(within(all).queryByRole("textbox")).toBeNull();
    expect(within(all).getByRole("link", { name: "Voice Models" })).toHaveAttribute("href", "/admin/voice");
    expect(screen.queryByRole("separator", { name: "Global settings" })).toBeNull();
  });

  it("offers no Speak back in a read-only chat, and says the rest are this browser's", () => {
    renderPage("agent:main:chat-2", undefined, true);
    const messages = within(tab("messages")).getByRole("region", { name: "Voice messages" });
    expect(within(messages).queryByRole("checkbox", { name: "Speak back" })).toBeNull();
    expect(within(messages).getByText("Kept in this browser, for every chat.")).toBeInTheDocument();
  });
});

describe("the calls' language", () => {
  it("offers Automatic, then languages by name, and writes only a language tag", async () => {
    renderPage();
    fireEvent.keyDown(languagePicker(), { key: "ArrowDown" });
    const names = within(await screen.findByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(names[0]).toBe("Automatic");
    expect(names).toContain("German");
    expect(names.slice(1)).toEqual([...names.slice(1)].sort((a, b) => a!.localeCompare(b!, "en")));
    fireEvent.click(screen.getByRole("option", { name: "German" }));
    await waitFor(() => expect(storedLanguage()).toBe("de"));
    expect(languagePicker()).toHaveTextContent("German");

    await chooseLanguage("Automatic");
    await waitFor(() => expect(storedLanguage()).toBe(""));
    expect(languagePicker()).toHaveTextContent("Automatic");
  });

  it("shows a stored value that is no language tag as Automatic, keeps it until a language is chosen, then writes the tag", async () => {
    window.localStorage.setItem(VOICE_SETTINGS_KEY, JSON.stringify({ ...defaultVoiceSettings, sttLanguage: TYPED_ID }));
    renderPage();
    expect(languagePicker()).toHaveTextContent("Automatic");
    // The page has settled (the agent's voices are in) and nothing rewrote the stored value.
    await waitFor(() => expect(document.querySelector("[data-voice-choice]")).not.toBeNull());
    expect(storedLanguage()).toBe(TYPED_ID);
    expect(languagePicker()).toHaveTextContent("Automatic");

    await chooseLanguage("French");
    await waitFor(() => expect(storedLanguage()).toBe("fr"));
  });

  it("clears a stored value that is no language tag when Automatic, the choice it shows as, is chosen", async () => {
    window.localStorage.setItem(VOICE_SETTINGS_KEY, JSON.stringify({ ...defaultVoiceSettings, sttLanguage: TYPED_ID }));
    renderPage();
    await chooseLanguage("Automatic");
    await waitFor(() => expect(storedLanguage()).toBe(""));
    expect(languagePicker()).toHaveTextContent("Automatic");
  });

  it("shows a tag stored in other capitals as its language, and writes the list's spelling when it is chosen", async () => {
    window.localStorage.setItem(VOICE_SETTINGS_KEY, JSON.stringify({ ...defaultVoiceSettings, sttLanguage: "EN" }));
    renderPage();
    expect(languagePicker()).toHaveTextContent("English");
    await chooseLanguage("English");
    await waitFor(() => expect(storedLanguage()).toBe("en"));
  });

  it("is the Voice Harness's Language too: a choice, not a text box, and a typed id shows as Automatic", () => {
    const onChange = vi.fn();
    render(<VoiceConfigurationForm value={{ ...defaultVoiceSettings, sttLanguage: TYPED_ID }} onChange={onChange} />);
    const picker = screen.getByRole("combobox", { name: "Language" });
    expect(picker).toHaveTextContent("Automatic");
    expect(screen.queryByRole("textbox", { name: "Language" })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(picker, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Spanish" }));
    expect(onChange).toHaveBeenCalledWith({ sttLanguage: "es" });
  });
});

// The operator, 2026-11-17: "the cut off to post is a bit short". How long the person may stop speaking on a call
// before the agent takes their words as finished is one setting for the installation (`agents.defaults.callTurnPause`),
// beside the call language, read with config.get and written with config.patch; Normal, the default, clears it.
describe("the pause before the caller's turn ends", () => {
  /** Answers config.get with `defaults` and config.patch with `patch`, over the page's other reads. */
  function withConfig(defaults: Record<string, unknown>, patch: () => Promise<unknown> = async () => ({ ok: true, payload: {} })) {
    const base = state.request.getMockImplementation()!;
    state.request.mockImplementation(async (method: string, params: { agentId: string }) => {
      if (method === "config.get") return { ok: true, payload: { hash: "h1", config: { agents: { defaults } } } };
      if (method === "config.patch") return patch();
      return base(method, params);
    });
  }
  const pauseRow = () => within(tab("all-agents")).getByRole("region", { name: "Pause before your turn ends" });
  const choice = (name: string) => within(pauseRow()).getByRole("radio", { name });
  const patches = () =>
    state.request.mock.calls
      .filter(([method]) => method === "config.patch")
      .map(([, params]) => JSON.parse((params as { raw: string }).raw));

  it("offers Short, Normal and Long beside the call language, Normal while the installation sets none", async () => {
    withConfig({});
    renderPage();
    await waitFor(() => expect(choice("Normal")).toHaveAttribute("aria-checked", "true"));
    expect(within(pauseRow()).getAllByRole("radio").map((item) => item.textContent)).toEqual(["Short", "Normal", "Long"]);
    expect(within(pauseRow()).getByText(/For every call on this installation\./)).toBeInTheDocument();
    expect(choice("Normal")).toBeEnabled();
  });

  it("shows the installation's pause and writes a choice to it, Normal by clearing it", async () => {
    withConfig({ callTurnPause: "long" });
    renderPage();
    await waitFor(() => expect(choice("Long")).toHaveAttribute("aria-checked", "true"));

    fireEvent.click(choice("Short"));
    await waitFor(() => expect(patches()).toEqual([{ agents: { defaults: { callTurnPause: "short" } } }]));
    expect(choice("Short")).toHaveAttribute("aria-checked", "true");
    // The write is pinned to the config it read, so a change made elsewhere meanwhile is refused, not overwritten.
    expect(state.request).toHaveBeenCalledWith("config.patch", expect.objectContaining({ baseHash: "h1" }));

    await waitFor(() => expect(choice("Normal")).toBeEnabled());
    fireEvent.click(choice("Normal"));
    await waitFor(() => expect(patches().at(-1)).toEqual({ agents: { defaults: { callTurnPause: null } } }));
  });

  it("puts the choice back and says so when the installation refuses it", async () => {
    withConfig({}, async () => ({ ok: false, error: { message: "refused" } }));
    renderPage();
    await waitFor(() => expect(choice("Normal")).toBeEnabled());
    fireEvent.click(choice("Long"));
    expect(await within(pauseRow()).findByRole("alert")).toHaveTextContent("That could not be changed. Try again.");
    expect(choice("Normal")).toHaveAttribute("aria-checked", "true");
  });

  it("offers no choice it could not read", async () => {
    renderPage();
    expect(await within(pauseRow()).findByRole("alert")).toHaveTextContent("The pause could not be read.");
    expect(choice("Normal")).toBeDisabled();
  });
});
