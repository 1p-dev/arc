/** @vitest-environment jsdom */

// Chat settings › All chats › Messages › Voice for <agent> (Frank, 2026-11-15: "can we add voice settings to the all
// chats settings in chat modal popup - for the specific agent we're on ofc"). The chat's agent's own voice, on the
// agent page's own storage (voice.config.get and voice.config.set, through useAgentVoice) and its own Fast voice
// switch: shown for the chat's agent (on the new chat page, the agent the greeting names), a voice chosen is saved at
// once for that agent alone, the agent's Voice page is a link away, and an agent that does not speak here says why.
// The playback speed stays under it, as it was.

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

import AllChatsMessagesPage from "@/components/chat-settings/all-chats/AllChatsMessagesPage";

const MAI: RosterAgent = { id: "main", name: "Mai", executionKind: "embedded", sessions: { count: 0 } };
const NOVA: RosterAgent = { id: "nova", name: "Nova", executionKind: "embedded", sessions: { count: 0 } };
const SCOUT: RosterAgent = { id: "scout", name: "Scout", sandbox: true, executionKind: "embedded", sessions: { count: 0 } };
const FAR: RosterAgent = { id: "far", name: "Far", executionKind: "a2a", sessions: { count: 0 } };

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
      <AllChatsMessagesPage sessionKey={sessionKey} readOnly={false} agentId={agentId} />
    </MemoryRouter>,
  );
}

const voiceSets = () => state.request.mock.calls.filter(([method]) => method === "voice.config.set").map(([, params]) => params);

describe("Voice for the chat's agent", () => {
  it("is titled with the chat's agent, says it covers all its chats, shows its voice, and stands over the playback speed", async () => {
    renderPage();
    const heading = screen.getByRole("heading", { name: "Voice for Mai" });
    expect(screen.getByText(/It applies to all of Mai's chats\./)).toBeInTheDocument();
    const picker = await screen.findByRole("combobox", { name: "Voice" });
    await waitFor(() => expect(picker).toHaveTextContent("Aria"));
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "main", checkPlan: true });
    expect(screen.getByRole("switch", { name: "Fast voice (OpenAI Realtime)" })).toHaveAttribute("aria-checked", "false");
    // The agent's part first, then the playback speed, with no Global settings line: there is no default voice.
    const speed = screen.getByRole("region", { name: "Playback speed" });
    expect(heading.compareDocumentPosition(speed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("separator", { name: "Global settings" })).toBeNull();
  });

  it("is, on the new chat page with no chat yet, for the agent the greeting names", async () => {
    renderPage(null, "nova");
    expect(screen.getByRole("heading", { name: "Voice for Nova" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Voice" })).toHaveTextContent("Nina"));
    expect(state.request).toHaveBeenCalledWith("voice.config.get", { agentId: "nova", checkPlan: true });
  });

  it("saves a voice chosen at once, for that agent alone, through the agent's voice RPC", async () => {
    renderPage();
    const picker = await screen.findByRole("combobox", { name: "Voice" });
    await waitFor(() => expect(picker).not.toBeDisabled());
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual(["Aria", "Brook", "Nina"]);
    fireEvent.click(within(list).getByRole("option", { name: "Brook" }));

    await waitFor(() =>
      expect(voiceSets()).toEqual([{ agentId: "main", config: { ttsVoiceId: "brook", ttsVoiceName: "Brook" } }]),
    );
    expect(state.configs.nova.ttsVoiceId).toBe("nina");
    await waitFor(() => expect(picker).toHaveTextContent("Brook"));
  });

  it("turns Fast voice on through the same RPC, as the agent page's switch does", async () => {
    renderPage();
    const toggle = await screen.findByRole("switch", { name: "Fast voice (OpenAI Realtime)" });
    fireEvent.click(toggle);
    await waitFor(() => expect(voiceSets()).toEqual([{ agentId: "main", config: { realtimeMode: true } }]));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("links to the agent's Voice page for previews, search and the rest", async () => {
    renderPage();
    const link = await screen.findByRole("link", { name: /More voice settings/ });
    expect(link).toHaveAttribute("href", "/agents/main/settings/voice");
  });

  it("says why for an agent that does not speak here, with no controls and no read of its voice", async () => {
    renderPage("agent:scout:chat-1");
    expect(screen.getByRole("heading", { name: "Voice for Scout" })).toBeInTheDocument();
    expect(document.querySelector('[data-voice-not-voiced="sandboxed"]')).toHaveTextContent("it does not speak replies or take calls");
    cleanup();
    renderPage("agent:far:chat-1");
    expect(document.querySelector('[data-voice-not-voiced="remote"]')).toHaveTextContent("set on the instance it runs on");
    expect(screen.queryByRole("combobox", { name: "Voice" })).toBeNull();
    expect(state.request).not.toHaveBeenCalledWith("voice.config.get", expect.anything());
  });
});
