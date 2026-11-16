/** @vitest-environment jsdom */

// Chat settings › All chats › Voice (Frank, 2026-11-15: "can we also get voice settings in the settings modal - very
// usefull to have it there (for the agent ofc) - make a voice menu item"). Its own page after Messages: the chat's
// agent's own voice, drawn by the agent page's own Voice section (AgentVoiceEditor, on voice.config.get and
// voice.config.set), then the Global settings line and the language every agent's calls are spoken in, chosen from a
// list and never typed (a typed 24-character id broke a Fast voice call the same night). The Voice Harness's call
// profile takes the same picker.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RosterAgent = { id: string; name: string; sandbox?: boolean; executionKind?: "embedded" | "a2a"; sessions: { count: number } };

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    agents: [] as RosterAgent[],
    configs: {} as Record<string, Record<string, unknown>>,
    request,
    gateway: { request },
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

import AllChatsVoicePage from "@/components/chat-settings/all-chats/AllChatsVoicePage";
import { ALL_CHATS_SECTION } from "@/components/chat-settings/all-chats/all-chats-section";
import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { defaultVoiceSettings, VoiceSettingsProvider } from "@/contexts/VoiceSettingsContext";

const MAI: RosterAgent = { id: "main", name: "Mai", executionKind: "embedded", sessions: { count: 0 } };
const NOVA: RosterAgent = { id: "nova", name: "Nova", executionKind: "embedded", sessions: { count: 0 } };
const SCOUT: RosterAgent = { id: "scout", name: "Scout", sandbox: true, executionKind: "embedded", sessions: { count: 0 } };
const FAR: RosterAgent = { id: "far", name: "Far", executionKind: "a2a", sessions: { count: 0 } };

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
    if (method === "voice.config.get") return { ok: true, payload: { config: state.configs[params.agentId] ?? {}, voiceEnabled: true } };
    if (method === "voice.config.set") {
      state.configs[params.agentId] = { ...(state.configs[params.agentId] ?? {}), ...params.config };
      return { ok: true, payload: { config: state.configs[params.agentId] } };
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

function renderPage(sessionKey: string | null = "agent:main:chat-2", agentId?: string) {
  return render(
    <MemoryRouter>
      <VoiceSettingsProvider>
        <AllChatsVoicePage sessionKey={sessionKey} readOnly={false} agentId={agentId} />
      </VoiceSettingsProvider>
    </MemoryRouter>,
  );
}

const voiceSets = () => state.request.mock.calls.filter(([method]) => method === "voice.config.set").map(([, params]) => params);
const storedLanguage = () => JSON.parse(window.localStorage.getItem(VOICE_SETTINGS_KEY) ?? "{}").sttLanguage;
const languagePicker = () => screen.getByRole("combobox", { name: "Language" });

async function chooseLanguage(name: string) {
  fireEvent.keyDown(languagePicker(), { key: "ArrowDown" });
  const list = await screen.findByRole("listbox");
  fireEvent.click(within(list).getByRole("option", { name }));
}

describe("All chats › Voice", () => {
  it("is its own item in the menu, after Messages", () => {
    expect(ALL_CHATS_SECTION.pages.map((page) => `${page.id}:${page.label}`)).toEqual([
      "display:Display",
      "security:Security",
      "messages:Messages",
      "voice:Voice",
    ]);
  });

  it("draws the agent page's own voice section for the chat's agent, under the pane's title", async () => {
    renderPage();
    const heading = screen.getByRole("heading", { level: 3, name: "Calls with Mai" });
    const section = screen.getByTestId("agent-voice");
    expect(section).toHaveAttribute("aria-labelledby", heading.id);
    expect(within(section).queryByRole("heading", { level: 2 })).toBeNull();
    await waitFor(() => expect(section.querySelector('[data-voice-choice="brook"]')).not.toBeNull());
    expect(section).toHaveTextContent("Speaks as Aria (premade).");
    expect(within(section).getByRole("searchbox", { name: "Search voices" })).toBeInTheDocument();
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "main", checkPlan: true });
    expect(screen.getByRole("switch", { name: "Fast voice (OpenAI Realtime)" })).toHaveAttribute("aria-checked", "false");
  });

  it("is, on the new chat page with no chat yet, for the agent the greeting names", async () => {
    renderPage(null, "nova");
    expect(screen.getByRole("heading", { name: "Calls with Nova" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId("agent-voice")).toHaveTextContent("Speaks as Nina (professional)."));
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "nova", checkPlan: true });
  });

  it("saves the agent's voice with Save, for that agent alone, through the agent's voice RPC", async () => {
    renderPage();
    const brook = await screen.findByRole("button", { name: /^Brook/, pressed: false });
    fireEvent.click(brook);
    expect(brook).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(voiceSets()).toEqual([{ agentId: "main", config: { ttsVoiceId: "brook", ttsVoiceName: "Brook" } }]),
    );
    expect(state.configs.nova.ttsVoiceId).toBe("nina");
    await waitFor(() => expect(screen.getByTestId("agent-voice")).toHaveTextContent("Speaks as Brook (premade)."));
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
                  steps: [{ step: "conversing", provider: "openai", voice: "marin", decidedBy: "fast-voice" }],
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
    expect(line).toHaveTextContent("A call runs on Fast voice now: OpenAI");
    expect(line).toHaveTextContent("While Fast voice is on it decides every call, whatever voice is chosen below.");
  });

  it("turns Fast voice on through the same RPC, as the agent page's switch does", async () => {
    renderPage();
    const toggle = await screen.findByRole("switch", { name: "Fast voice (OpenAI Realtime)" });
    fireEvent.click(toggle);
    await waitFor(() => expect(voiceSets()).toEqual([{ agentId: "main", config: { realtimeMode: true } }]));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("says why for an agent that does not speak here, with no controls and no read of its voice", async () => {
    renderPage("agent:scout:chat-1");
    expect(screen.getByRole("heading", { name: "Calls with Scout" })).toBeInTheDocument();
    expect(document.querySelector('[data-voice-not-voiced="sandboxed"]')).toHaveTextContent("it does not speak replies or take calls");
    cleanup();
    renderPage("agent:far:chat-1");
    expect(document.querySelector('[data-voice-not-voiced="remote"]')).toHaveTextContent("set on the instance it runs on");
    expect(screen.queryByTestId("agent-voice")).toBeNull();
    expect(state.request).not.toHaveBeenCalledWith("voice.config.get", expect.anything());
  });

  it("puts the agent's calls first, the voice messages after them, then the Global settings line and the calls' language", async () => {
    renderPage();
    const agentPart = screen.getByTestId("agent-voice");
    const line = screen.getByRole("separator", { name: "Global settings" });
    const calls = screen.getByRole("region", { name: "Every agent's calls" });
    const messages = screen.getByRole("region", { name: "Voice messages" });
    expect(agentPart.compareDocumentPosition(messages) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(messages.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The voice options beside the chat input, the same body, with where each applies.
    expect(within(messages).getByRole("checkbox", { name: "Continue listening" })).toBeInTheDocument();
    expect(within(messages).getByRole("checkbox", { name: "Auto send" })).toBeInTheDocument();
    expect(within(messages).getByText(/Speak back is this chat's\. The rest are kept in this browser/)).toBeInTheDocument();
    expect(within(messages).getByRole("group", { name: "Playback speed" })).toBeInTheDocument();
    expect(line.compareDocumentPosition(calls) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(calls).getByRole("combobox", { name: "Language" })).toHaveTextContent("English");
    expect(within(calls).queryByRole("textbox")).toBeNull();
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
