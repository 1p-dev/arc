/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceConnectionStatus } from "@/gateway/voiceSettingsApi";
import { fixtureModelPurposes } from "@/test/helpers/model-purposes";

// Where an agent's voice shows outside the Voice page: Chat settings › All chats › Voice, and the agent's own page. Each
// says it in a row, with Change over whatever is open, and leads to the Voice page for the rest.

type Config = Record<string, unknown>;

const state = vi.hoisted(() => {
  const request = vi.fn();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const on = (event: string, handler: (payload: unknown) => void) => {
    const set = listeners.get(event) ?? new Set();
    set.add(handler);
    listeners.set(event, set);
    return () => set.delete(handler);
  };
  return {
    agents: [] as Array<Record<string, unknown>>,
    configs: {} as Record<string, Record<string, unknown>>,
    routes: {} as Record<string, unknown>,
    purposes: null as unknown,
    // The runtime refuses to give any agent's voice.
    refused: false,
    speakBack: { enabled: false, loading: false, updating: false, setEnabled: vi.fn(async (_enabled: boolean) => {}) },
    request,
    listeners,
    gateway: { request, on, onStatus: () => () => {}, status: "connected" },
  };
});
const connections = vi.hoisted(() => ({
  connections: [{ provider: "elevenlabs", connected: true, liveCalls: true }] as VoiceConnectionStatus[],
  connected: ["elevenlabs"] as string[],
  api: {
    listProviderVoices: async () => [
      { voiceId: "aria", name: "Aria", category: "premade" },
      { voiceId: "brook", name: "Brook", category: "premade" },
    ],
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { defaultId: "main", agents: state.agents }, loading: false, error: null }),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceConnections", () => ({ useVoiceConnections: () => connections }));
vi.mock("@/hooks/useSpeakBackMode", () => ({ useSpeakBackMode: () => state.speakBack }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ALL_CHATS_SECTION, VOICE_SECTION } from "@/components/chat-settings/all-chats/all-chats-section";
import ChatVoicePage from "@/components/chat-settings/all-chats/ChatVoicePage";
import { AgentVoiceSection } from "@/components/voice-page/agents/AgentVoiceSection";
import type { AgentEntry } from "@/monitors/agents";

const agent = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  name,
  isDefault: false,
  executionKind: "embedded",
  sessions: { count: 0 },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  connections.connections = [{ provider: "elevenlabs", connected: true, liveCalls: true }];
  connections.connected = ["elevenlabs"];
  state.agents = [
    agent("main", "Ada"),
    agent("nova", "Nova"),
    agent("scout", "Scout", { sandbox: true }),
    agent("far", "Far", { executionKind: "a2a" }),
  ];
  state.configs = { main: { ttsProvider: "elevenlabs", ttsVoiceId: "aria", ttsVoiceName: "Aria" }, nova: {} };
  const speaking = { step: "speaking", provider: "elevenlabs", voice: "aria", decidedBy: "agent" };
  state.routes = {
    main: { answers: { call: { steps: [{ step: "listening", provider: "elevenlabs", decidedBy: "list" }, speaking] }, "spoken-reply": { steps: [speaking] } } },
  };
  state.refused = false;
  state.speakBack = { ...state.speakBack, enabled: false, loading: false, updating: false };
  state.purposes = fixtureModelPurposes();
  state.request.mockImplementation(async (method: string, params: { agentId: string; config?: Config }) => {
    const config = state.configs[params?.agentId] ?? {};
    if (method === "voice.config.get") {
      if (state.refused) return { ok: false, error: { message: "refused" } };
      return {
        ok: true,
        payload: {
          config,
          ownVoice: Boolean(config.ttsProvider || config.ttsVoiceId || config.ttsModel),
          voiceEnabled: true,
          route: state.routes[params.agentId],
        },
      };
    }
    if (method === "voice.config.set") {
      state.configs[params.agentId] = { ...config, ...params.config };
      return { ok: true, payload: { config: state.configs[params.agentId], ownVoice: true } };
    }
    if (method === "voice.models") return { ok: true, payload: { revision: 1, providers: {} } };
    if (method === "models.purposes") return { ok: true, payload: state.purposes };
    return { ok: true, payload: {} };
  });
});
afterEach(cleanup);

const renderPage = (sessionKey: string | null = "agent:main:chat-2", agentId?: string, readOnly = false) =>
  render(
    <MemoryRouter>
      <ChatVoicePage sessionKey={sessionKey} agentId={agentId} readOnly={readOnly} />
    </MemoryRouter>,
  );
const row = (name: string) => document.querySelector(`[data-voice-row="${name}"]`) as HTMLElement;
const saves = () => state.request.mock.calls.filter(([method]) => method === "voice.config.set").map(([, params]) => params);

describe("Chat settings › All chats › Voice", () => {
  it("is one page after Messages, and says its line of the voice alone", () => {
    expect(ALL_CHATS_SECTION.pages.map((page) => page.id)).toEqual(["display", "security", "messages"]);
    expect(VOICE_SECTION.pages.map((page) => page.id)).toEqual(["summary"]);
    expect(VOICE_SECTION.formerPages).toEqual(["all/voice"]);
    // Speak back, on the same page, is this chat's alone.
    expect(VOICE_SECTION.description).toBe("The voice applies to every chat with this agent.");
  });

  it("says the agent's voice and kind of call, linked to its pane, and leads to You for the rest", async () => {
    renderPage();
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Aria, on ElevenLabs. Standard calls."));
    expect(within(row("agent-voice")).getByRole("link", { name: "Standard calls" })).toHaveAttribute("href", "/admin/voice?agent=main");
    expect(screen.getByRole("link", { name: "Open how you talk and listen" })).toHaveAttribute("href", "/admin/voice/you");
  });

  it("changes the voice over the chat, for that agent alone", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Change Ada’s voice" }));
    const dialog = await screen.findByRole("dialog", { name: "Ada’s voice" });
    fireEvent.click(await within(dialog).findByRole("radio", { name: "Brook" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use Brook" }));
    await waitFor(() => expect(saves()).toEqual([{ agentId: "main", config: { ttsVoiceId: "brook", ttsVoiceName: "Brook" } }]));
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Brook, on ElevenLabs."));
  });

  it("reads the voice again when it changes elsewhere", async () => {
    renderPage();
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Aria"));
    state.configs.main = { ttsProvider: "elevenlabs", ttsVoiceId: "brook", ttsVoiceName: "Brook" };
    act(() => state.listeners.get("voice.config.changed")?.forEach((handler) => handler({ agentId: "main" })));
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Brook"));
  });

  it("says plainly when its replies can't be spoken", async () => {
    state.routes.main = {
      answers: { "spoken-reply": { steps: [], refusal: { message: "ElevenLabs is turned off for spoken replies." } } },
    };
    renderPage();
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Its replies can’t be spoken: ElevenLabs is turned off for spoken replies."));
  });

  it("says a voice that could not be read is so, with no Change, until it is", async () => {
    state.refused = true;
    renderPage();
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Its voice could not be read."));
    expect(row("agent-voice")).not.toHaveTextContent("Standard voice");
    expect(screen.queryByRole("button", { name: /^Change/ })).toBeNull();
    state.refused = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Aria, on ElevenLabs."));
  });

  it("names no kind of call the runtime has not answered", async () => {
    state.routes = {};
    renderPage();
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Its calls could not be read"));
    expect(row("agent-voice")).not.toHaveTextContent("Standard calls");
  });

  it("keeps Speak back, for this chat only", async () => {
    renderPage();
    expect(row("speak-back")).toHaveTextContent("in this chat only");
    fireEvent.click(screen.getByRole("checkbox", { name: "Speak back" }));
    expect(state.speakBack.setEnabled).toHaveBeenCalledWith(true);
  });

  it("offers no Speak back where there is no chat yet, or to a reader", async () => {
    renderPage(null, "nova");
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Nova’s voice"));
    expect(row("speak-back")).toBeNull();
    cleanup();
    renderPage("agent:main:chat-2", undefined, true);
    expect(row("speak-back")).toBeNull();
  });

  it("says why for an agent that doesn't speak in a chat, with no control and no read of its voice", () => {
    renderPage("agent:scout:chat-1");
    expect(row("agent-voice")).toHaveTextContent("it does not speak replies or take calls in a chat");
    expect(row("speak-back")).toBeNull();
    cleanup();
    renderPage("agent:far:chat-1");
    expect(row("agent-voice")).toHaveTextContent("set on the installation it runs on");
    expect(screen.queryByRole("button", { name: /^Change/ })).toBeNull();
    expect(state.request).not.toHaveBeenCalledWith("voice.config.get", expect.anything());
  });
});

describe("the agent page's Voice section", () => {
  const renderSection = (entry: Record<string, unknown>) =>
    render(
      <MemoryRouter>
        <AgentVoiceSection agent={entry as unknown as AgentEntry} />
      </MemoryRouter>,
    );

  it("says the voice with Change, and leads to its pane", async () => {
    renderSection(state.agents[0]);
    expect(screen.getByRole("heading", { level: 2, name: "Voice" })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Change Ada’s voice" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/admin/voice?agent=main");
  });

  it("still sets a sandboxed agent's voice, which its replies in a messaging app speak with", async () => {
    renderSection(state.agents[2]);
    expect(await screen.findByRole("button", { name: "Change Scout’s voice" })).toBeInTheDocument();
    expect(document.querySelector('[data-voice-not-voiced="sandboxed"]')).toHaveTextContent("such as in a messaging app");
    expect(screen.queryByRole("link", { name: /calls/ })).toBeNull();
  });

  it("offers nothing for an agent that runs elsewhere", () => {
    renderSection(state.agents[3]);
    expect(document.querySelector('[data-voice-not-voiced="remote"]')).not.toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("names an own voice's provider and says Calls can't start without a voice account, on both Chat settings and the agent page", async () => {
    const off = (provider: string, reason: "not-connected" | "switched-off" = "not-connected"): VoiceConnectionStatus => ({
      provider,
      connected: false,
      reason,
      message: "Not connected.",
    });
    const coordinator = agent("coordinator", "Coordinator");
    state.agents = [coordinator, ...state.agents];
    state.configs.coordinator = { ttsVoiceId: "onwK4e9ZLuTAKqWW03F9", ttsVoiceName: "Daniel" };
    state.routes.coordinator = {
      answers: {
        call: {
          steps: [
            { step: "listening", provider: "openai", decidedBy: "list" },
            { step: "speaking", provider: "elevenlabs", voice: "onwK4e9ZLuTAKqWW03F9", decidedBy: "agent" },
          ],
        },
        "spoken-reply": { steps: [{ step: "speaking", provider: "microsoft", decidedBy: "list" }] },
      },
    };
    state.routes.nova = {
      answers: {
        call: {
          steps: [
            { step: "listening", provider: "openai", decidedBy: "list" },
            { step: "speaking", provider: "openai", decidedBy: "list" },
          ],
        },
        "spoken-reply": { steps: [{ step: "speaking", provider: "microsoft", decidedBy: "list" }] },
      },
    };

    // No voice account connected: own voice without stored provider, own voice with stored provider, and standard voice.
    connections.connections = [off("elevenlabs"), off("openai")];
    connections.connected = [];
    renderSection(coordinator);
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Daniel, on ElevenLabs. Calls can’t start."));
    expect(row("agent-voice")).not.toHaveTextContent("Microsoft");
    expect(row("agent-voice")).not.toHaveTextContent("Standard calls");
    cleanup();

    renderPage("agent:coordinator:chat-1");
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Daniel, on ElevenLabs. Calls can’t start."));
    cleanup();

    renderPage("agent:main:chat-1");
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Aria, on ElevenLabs. Calls can’t start."));
    cleanup();

    renderPage("agent:nova:chat-1");
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Standard voice, on Microsoft. Calls can’t start."));
    cleanup();

    // Unusable: account exists but cannot serve now.
    connections.connections = [off("elevenlabs", "switched-off"), off("openai")];
    connections.connected = [];
    renderSection(coordinator);
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Daniel, on ElevenLabs. Calls can’t start."));
    cleanup();

    // Twin with one difference: ElevenLabs connected keeps today's words (reply provider and Standard calls).
    connections.connections = [{ provider: "elevenlabs", connected: true, liveCalls: true }, off("openai")];
    connections.connected = ["elevenlabs"];
    renderSection(coordinator);
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Daniel, on Microsoft. Standard calls."));
    cleanup();

    renderPage("agent:nova:chat-1");
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Standard voice, on Microsoft. Standard calls."));
    cleanup();

    // Before connections are known, "Calls can't start" does not flash up.
    connections.connections = [];
    connections.connected = [];
    renderPage("agent:main:chat-1");
    await waitFor(() => expect(row("agent-voice")).toHaveTextContent("Aria, on ElevenLabs. Standard calls."));
  });
});
