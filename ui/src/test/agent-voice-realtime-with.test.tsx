/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Realtime with (2026-11-17): the operator could not find where to make an agent's realtime calls run on Grok. Under
// Call mode, while the agent's calls are realtime, one choice names the provider and voice they run on: Default (the
// installation's Realtime list), or a voice of each provider the runtime says can serve now. The lines that say what a
// call uses point at it.

type Step = { step: string; provider?: string; voice?: string; decidedBy: string; passedBy?: { key: string; why: string }[] };

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    config: {} as Record<string, unknown>,
    // What Realtime with can name now (voice.config.get with realtimeWith).
    options: [] as unknown[],
    // The voice resolver's answer for a call (voice.config.get with route).
    conversing: undefined as Step | undefined,
    request,
    gateway: { request, on: () => () => {} },
    api: { listProviderVoices: vi.fn(async () => []) },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/useVoiceConnections", () => ({
  useVoiceConnections: () => ({
    connections: [
      { provider: "openai", connected: true as const, liveCalls: true as const },
      { provider: "xai", connected: true as const, liveCalls: true as const },
    ],
    connected: ["openai", "xai"],
    api: state.api,
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AgentVoiceEditor } from "@/components/AgentVoiceEditor";

const OPENAI = { provider: "openai", model: "gpt-realtime-2.1", modelName: "GPT Realtime 2.1", voices: ["marin", "cedar"], defaultVoice: "marin" };
const XAI = {
  provider: "xai",
  model: "grok-voice-think-fast-2.0",
  modelName: "Grok Voice Think Fast 2.0",
  voices: ["eve", "rex"],
  defaultVoice: "eve",
};

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom lays nothing out: the choice's list scrolls its chosen row into view.
  Element.prototype.scrollIntoView = vi.fn();
  state.config = {};
  state.options = [OPENAI, XAI];
  state.conversing = undefined;
  state.request.mockImplementation(async (method: string, params: { route?: boolean; config?: Record<string, unknown> }) => {
    if (method === "voice.config.get" && params.route) {
      const call = state.conversing
        ? { mode: "realtime", steps: [state.conversing] }
        : { mode: "chained", steps: [{ step: "speaking", provider: "openai", decidedBy: "list" }] };
      return { ok: true, payload: { config: state.config, route: { answers: { call } } } };
    }
    if (method === "voice.config.get") {
      return { ok: true, payload: { config: state.config, voiceEnabled: true, realtimeWith: state.options } };
    }
    if (method === "voice.models") return { ok: true, payload: { revision: 1, providers: {} } };
    if (method === "voice.config.set") {
      const next = { ...state.config, ...params.config };
      for (const [key, value] of Object.entries(next)) if (value === null) delete next[key];
      state.config = next;
      return { ok: true, payload: { config: state.config } };
    }
    return { ok: true, payload: {} };
  });
});

async function renderEditor() {
  render(
    <MemoryRouter>
      <AgentVoiceEditor agentId="ada" />
    </MemoryRouter>,
  );
  await waitFor(() => screen.getByRole("group", { name: "Call mode" }));
}

const choice = () => screen.getByRole("combobox", { name: "Realtime with" });
const callNow = () => document.querySelector("[data-voice-call-now]") as HTMLElement;

async function open() {
  fireEvent.keyDown(choice(), { key: "ArrowDown" });
  return screen.findByRole("listbox");
}

describe("Realtime with", () => {
  it("sits under Call mode only while the agent's calls are realtime", async () => {
    state.config = { callMode: "chained" };
    await renderEditor();
    expect(screen.queryByRole("combobox", { name: "Realtime with" })).toBeNull();
  });

  it("lists Default, then each provider that can serve with its realtime model and voices, and saves the one chosen", async () => {
    state.config = { callMode: "realtime" };
    await renderEditor();
    await waitFor(() => expect(choice()).toHaveTextContent("Default"));
    // It follows Call mode, before the line that says what a call uses now.
    const setting = document.querySelector("[data-realtime-with-setting]") as HTMLElement;
    const mode = document.querySelector("[data-call-mode-setting]") as HTMLElement;
    expect(mode.compareDocumentPosition(setting) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(setting).toHaveTextContent("Default takes the first of the Realtime list that can serve");

    const list = await open();
    expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Default",
      "Marin (default)",
      "Cedar",
      "Eve (default)",
      "Rex",
    ]);
    expect(list).toHaveTextContent("Grok (xAI) · Grok Voice Think Fast 2.0");
    fireEvent.click(within(list).getByRole("option", { name: "Rex" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("voice.config.set", {
        agentId: "ada",
        config: { realtimeProvider: "xai", realtimeVoice: "rex" },
      }),
    );
    await waitFor(() => expect(choice()).toHaveTextContent("Grok (xAI), Rex"));

    fireEvent.click(within(await open()).getByRole("option", { name: "Default" }));
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("voice.config.set", {
        agentId: "ada",
        config: { realtimeProvider: null, realtimeVoice: null },
      }),
    );
  });

  it("keeps a saved provider that cannot serve now in view, saying its calls run as Default", async () => {
    state.config = { callMode: "realtime", realtimeProvider: "xai", realtimeVoice: "rex" };
    state.options = [OPENAI];
    await renderEditor();
    await waitFor(() => expect(choice()).toHaveTextContent("Grok (xAI), Rex"));
    expect(document.querySelector("[data-realtime-with-setting]")).toHaveTextContent(
      "Grok (xAI) cannot run realtime calls now, so they run as Default until it can.",
    );
    expect(within(await open()).getByRole("option", { name: "Grok (xAI), Rex (cannot serve now)" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("shows on Default when the installation's call mode runs the agent's calls realtime", async () => {
    state.conversing = { step: "conversing", provider: "openai", voice: "marin", decidedBy: "config" };
    await renderEditor();
    await waitFor(() => expect(choice()).toHaveTextContent("Default"));
    expect(callNow()).toHaveTextContent(
      "A call runs realtime now: OpenAI, Marin (the installation's call mode; Realtime with: Default). Calls of an agent with no call mode of its own run realtime on this installation (Voice Models, Calls).",
    );
  });
});

describe("the lines that say what a realtime call uses", () => {
  it("name its Realtime with when it chose the provider", async () => {
    state.config = { callMode: "realtime", realtimeProvider: "xai", realtimeVoice: "rex" };
    state.conversing = { step: "conversing", provider: "xai", voice: "rex", decidedBy: "agent" };
    await renderEditor();
    await waitFor(() => expect(callNow()).toHaveTextContent("A call runs realtime now: Grok (xAI), Rex (its Realtime with)."));
    expect(callNow()).not.toHaveTextContent("installation");
    const answers = document.querySelector("[data-agent-voice-answers]") as HTMLElement;
    expect(answers.querySelector('[data-voice-use="Realtime calls"]')).toHaveTextContent("Grok (xAI), Rex (its Realtime with)");
  });

  it("point at Realtime with on Default, and say why a provider it names cannot serve", async () => {
    state.config = { callMode: "realtime", realtimeProvider: "xai" };
    state.options = [OPENAI];
    state.conversing = {
      step: "conversing",
      provider: "openai",
      voice: "marin",
      decidedBy: "call-mode",
      passedBy: [{ key: "xai", why: "its connection cannot serve voice now" }],
    };
    await renderEditor();
    await waitFor(() =>
      expect(callNow()).toHaveTextContent(
        "A call runs realtime now: OpenAI, Marin (its call mode, Realtime; Realtime with: Default). Realtime with names Grok (xAI), which cannot serve now: its connection cannot serve voice now.",
      ),
    );
    const answers = document.querySelector("[data-agent-voice-answers]") as HTMLElement;
    expect(answers.querySelector('[data-voice-use="Realtime calls"]')).toHaveTextContent(
      "OpenAI, Marin (its call mode, Realtime; Realtime with: Default)",
    );
  });
});
