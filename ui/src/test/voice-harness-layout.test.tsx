/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  callbacks: null as null | {
    onUserTranscript?: (data: { text: string; final: boolean }) => void;
    onBotOutput?: (data: { text?: string; aggregated_by?: string }) => void;
  },
  connect: vi.fn(),
  // voice.connections: ElevenLabs connected and taking live calls, unless a test says otherwise.
  connections: [] as Array<Record<string, unknown>>,
  gateway: { request: vi.fn() },
  prepareVoiceSession: vi.fn(),
  startPreparedVoiceBotSession: vi.fn(),
}));

vi.mock("@/components/voice/wsClient", () => ({
  WebSocketVoiceClient: class WebSocketVoiceClient {
    constructor(callbacks: typeof state.callbacks) {
      state.callbacks = callbacks;
    }

    async connect(url: string) {
      await state.connect(url);
      (state.callbacks as { onConnected?: () => void } | null)?.onConnected?.();
    }

    async disconnect() {}

    enableMic() {}
  },
}));

vi.mock("@/contexts/VoiceSettingsContext", () => ({
  useVoiceSettings: () => ({
    settings: {
      agentId: "main",
      sttProvider: "elevenlabs",
      sttModel: "scribe_v2_realtime",
      sttLanguage: "en",
      ttsProvider: "elevenlabs",
      ttsModel: "eleven_flash_v2_5",
      ttsVoiceId: "voice-1",
      ttsInstructions: "",
      ttsSpeed: 1,
      composerMicMode: "dictate",
    },
    update: vi.fn(),
  }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: () => ({
    api: { listProviderVoices: vi.fn() },
    connections: state.connections,
    connected: state.connections.filter((entry) => entry.connected).map((entry) => entry.provider),
    error: null,
    loading: false,
    ready: true,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/gateway/voiceGatewayApi", () => ({
  endPreparedVoiceSession: vi.fn().mockResolvedValue(undefined),
  getPreparedVoiceSession: vi.fn().mockResolvedValue(null),
  prepareVoiceSession: state.prepareVoiceSession,
  primeVoiceSession: vi.fn().mockResolvedValue(undefined),
  useVoiceModels: () => null,
}));

vi.mock("@/gateway/voiceBotApi", () => ({
  buildVoiceBotWsUrl: (_base: string, path: string) => `wss://voice.example${path}`,
  endVoiceBotSession: vi.fn().mockResolvedValue(undefined),
  getVoiceBotCall: vi.fn().mockResolvedValue(null),
  startPreparedVoiceBotSession: state.startPreparedVoiceBotSession,
}));

import VoicePage from "@/pages/Voice";

/** Whatever paints a box: a surface, a tinted panel or a bordered well. */
const BOX = ".shadow-surface, .bg-card, [class*='color-mix'], [class*='bg-muted/'], [class*='bg-sidebar-accent']";

function renderPage() {
  return render(
    <MemoryRouter>
      <VoicePage />
    </MemoryRouter>,
  );
}

async function startCallAndSpeak() {
  state.prepareVoiceSession.mockResolvedValue({
    sessionKey: "agent:main:aa:voice-page",
    callId: "call-layout",
    instanceId: "attempt-layout",
    voiceBotUrl: "https://voice.example",
    session: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" },
  });
  state.startPreparedVoiceBotSession.mockResolvedValue({
    sessionId: "voice-layout",
    sessionKey: "agent:main:aa:voice-page",
    callId: "call-layout",
    wsUrl: "/ws/voice-layout",
  });
  fireEvent.click(screen.getByRole("button", { name: "Start call" }));
  await waitFor(() => expect(state.connect).toHaveBeenCalledTimes(1));
  act(() => {
    state.callbacks?.onUserTranscript?.({ text: "Hello there", final: true });
    state.callbacks?.onBotOutput?.({ text: "Hi, how can I help?", aggregated_by: "sentence" });
    state.callbacks?.onUserTranscript?.({ text: "Tell me about", final: false });
  });
}

describe("the voice harness page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.callbacks = null;
    state.connect.mockResolvedValue(undefined);
    state.connections = [{ provider: "elevenlabs", connected: true, liveCalls: true }];
  });

  afterEach(() => cleanup());

  it("sits on the page frame, with no wrapper or padding of its own", () => {
    const { container } = renderPage();

    expect(container.querySelector(".page-backdrop")).not.toBeNull();
    expect(container.querySelector(".p-6.pb-10")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Voice Test" })).toBeInTheDocument();
  });

  it("gives every section the shared header: an h2 with its line, and a count where it is a list", () => {
    renderPage();

    const names = ["Call setup", "Live state", "Audio output", "Transcript", "Debug"];
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(names);
    for (const name of names) {
      const heading = screen.getByRole("heading", { level: 2, name });
      const header = heading.closest("header") as HTMLElement;
      expect(heading.className).toMatch(/\btext-xl\b/);
      expect(header.querySelector("p:not([data-section-count])")?.textContent?.length).toBeGreaterThan(10);
      expect(screen.getByRole("region", { name })).toBeInTheDocument();
    }
    // The transcript is a list, so it counts; the rest are not.
    expect(screen.getByTestId("voice-transcript").querySelector("[data-section-count]")).toHaveTextContent("0 messages");
    for (const name of names.filter((n) => n !== "Transcript")) {
      const header = screen.getByRole("heading", { level: 2, name }).closest("header") as HTMLElement;
      expect(header.querySelector("[data-section-count]")).toBeNull();
    }
    // The groups inside a section are h3, the call phases with their own count.
    const debug = screen.getByTestId("voice-debug");
    expect(within(debug).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Call phases", "Raw payloads"]);
    expect(within(debug).getByRole("heading", { level: 3, name: "Call phases" }).parentElement).toHaveTextContent("Call phases0 events");
    expect(within(screen.getByTestId("voice-call-setup")).getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(
      expect.arrayContaining(["Speech to text", "Text to speech", "Connection"]),
    );
    expect(within(screen.getByTestId("voice-call-setup")).queryByRole("heading", { level: 3, name: "Advanced" })).toBeNull();
  });

  it("has no card, panel or tinted box inside another, and no section is one", () => {
    const { container } = renderPage();

    for (const section of container.querySelectorAll("section[aria-labelledby]")) {
      expect(section.matches(BOX)).toBe(false);
    }
    const boxes = [...container.querySelectorAll(BOX)];
    // The readouts and the raw payloads are the page's surfaces.
    expect(boxes.length).toBeGreaterThan(0);
    for (const box of boxes) expect(box.parentElement?.closest(BOX)).toBeNull();
    expect(container.innerHTML).not.toMatch(/color-mix/);
  });

  it("says before a call is tried that a provider on an endpoint of its own takes no live call", () => {
    renderPage();
    expect(document.querySelector("[data-voice-live-call-notice]")).toBeNull();
    cleanup();

    const sentence =
      "OpenAI is connected through an address of its own, and live calls work only at OpenAI's public address. For calls, connect OpenAI without that address in Accounts & Pools.";
    state.connections = [
      { provider: "elevenlabs", connected: true, liveCalls: true },
      { provider: "openai", connected: true, liveCalls: false, liveCallsMessage: sentence },
    ];
    renderPage();

    const setup = screen.getByTestId("voice-call-setup");
    const notice = setup.querySelector("[data-voice-live-call-notice]") as HTMLElement;
    expect(notice).not.toBeNull();
    expect(within(notice).getByText("No live calls on OpenAI")).toBeInTheDocument();
    expect(within(notice).getByText(sentence)).toBeInTheDocument();
    // A connection is still a connection: no "connect a voice provider" notice, and the call can still be tried.
    expect(setup.querySelector("[data-voice-connect-setup]")).toBeNull();
    expect(screen.getByRole("button", { name: "Start call" })).not.toBeDisabled();
  });

  it("keeps the call controls", () => {
    renderPage();

    for (const name of ["Start call", "Stop", "Mute", "Refresh"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: /Admin .* Voice$/ })).toHaveAttribute("href", "/admin/voice/services");
    expect(screen.getByLabelText("Provider", { selector: "#stt-provider" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Stream mic in chunks")).not.toBeInTheDocument();
  });

  it("shows transcript entries as flat rows on one surface, with hairlines between them", async () => {
    const { container } = renderPage();
    expect(within(screen.getByTestId("voice-transcript")).getByText("No transcript yet")).toBeInTheDocument();

    await startCallAndSpeak();

    const transcript = screen.getByTestId("voice-transcript");
    expect(within(transcript).getByRole("heading", { level: 2, name: "Transcript" }).closest("header")).toHaveTextContent("3 messages");
    const list = within(transcript).getByTestId("voice-transcript-list");
    expect(list.tagName).toBe("UL");
    expect(list.className).toMatch(/divide-y/);
    const rows = [...list.querySelectorAll("[data-transcript-entry]")];
    expect(rows.map((row) => [row.getAttribute("data-source"), row.textContent])).toEqual([
      ["user", expect.stringContaining("Hello there")],
      ["bot", expect.stringContaining("Hi, how can I help?")],
      ["user", expect.stringContaining("Tell me about")],
    ]);
    expect(rows[2]).toHaveTextContent("partial");
    // A row is a row: it paints nothing and has no corners of its own.
    for (const row of rows) {
      expect(row.tagName).toBe("LI");
      expect(row.className).not.toMatch(/\brounded|\bbg-|shadow|border/);
      expect(row.querySelector(BOX)).toBeNull();
    }
    // And the list is still the only box in the section.
    expect(container.innerHTML).not.toMatch(/color-mix/);
    for (const box of container.querySelectorAll(BOX)) expect(box.parentElement?.closest(BOX)).toBeNull();
  });
});
