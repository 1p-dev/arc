/**
 * The Voice gallery (private-repo/1p/plans/one-provider-connection/, phase 7): the real Voice Test page
 * and the real agent pane of Admin > Voice over the shell gallery's fake gateway, with a stand-in for the voice RPCs that answers
 * `voice.connections` in the runtime's shapes (runtime/src/voice/connection.ts `voiceConnectionStatus`). Nothing here
 * ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-voice.html`.
 *
 * Query parameters:
 * - `view=page|agent`: the Voice Test page (the default) or the agent's pane on Admin > Voice.
 * - `scenario=public|own-endpoint`: both providers on their public address (the default), or OpenAI connected with
 *   an endpoint of its own, which speaks replies there and takes no live call.
 * - `fastVoice=1`: the agent with its calls fast.
 * - `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { AgentVoicePane } from "../src/components/voice-page/agents/AgentVoicePane";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import VoicePage from "../src/pages/Voice";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const view = params.get("view") === "agent" ? "agent" : "page";
const ownEndpoint = params.get("scenario") === "own-endpoint";
const fastVoice = params.get("fastVoice") === "1";
document.documentElement.classList.toggle("dark", theme === "dark");

/** The runtime's sentence for a connection with an endpoint of its own (connection.ts `liveCallEndpointRefusal`). */
const OPENAI_OWN_ENDPOINT =
  "OpenAI's connection names an endpoint of its own, and live calls reach OpenAI only at its public address, so its key is not sent there. Live calls need OpenAI connected without an endpoint of its own on the Accounts page (Admin → Accounts & Pools).";

const CONNECTIONS = [
  { provider: "elevenlabs", connected: true, liveCalls: true },
  ownEndpoint
    ? { provider: "openai", connected: true, liveCalls: false, liveCallsMessage: OPENAI_OWN_ENDPOINT }
    : { provider: "openai", connected: true, liveCalls: true },
];

const VOICES = [
  { voiceId: "alloy", name: "Alloy", category: "built-in" },
  { voiceId: "marin", name: "Marin", category: "built-in" },
];

const SPEAKING = { step: "speaking", provider: "openai", voice: "alloy", decidedBy: "agent" };
const LISTENING = { step: "listening", provider: "elevenlabs", decidedBy: "list" };
const CONVERSING = { step: "conversing", provider: "openai", voice: "marin", decidedBy: "call-mode" };

const gateway = createShellGateway();
const original = gateway.request.bind(gateway);
const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
gateway.request = async (method: string, request: Record<string, unknown> = {}) => {
  switch (method) {
    case "voice.connections":
      return reply(method, { providers: CONNECTIONS });
    case "voice.models":
      return reply(method, { revision: 1, providers: {} });
    case "voice.config.get":
      return reply(method, {
        config: { ttsProvider: "openai", ttsVoiceId: "alloy", ttsVoiceName: "Alloy", ...(fastVoice ? { realtimeMode: true } : {}) },
        ownVoice: true,
        voiceEnabled: true,
        route: { answers: { call: { steps: fastVoice ? [CONVERSING] : [LISTENING, SPEAKING] }, "spoken-reply": { steps: [SPEAKING] } } },
      });
    case "models.purposes":
      return reply(method, { revision: 1, purposes: {} });
    case "voice.provider.listVoices":
      return reply(method, { voices: request.provider === "openai" ? VOICES : [] });
    default:
      return original(method, request);
  }
};
const AGENT = { id: "main", name: "Front Desk", isDefault: true, executionKind: "embedded" as const, sessions: { count: 0 } };
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={[view === "agent" ? "/admin/voice?agent=main" : "/voice"]}>
            <VoiceSettingsProvider>
              <div className="page-backdrop min-h-dvh bg-background p-6 text-foreground" data-gallery-voice={view}>
                {view === "agent" ? <AgentVoicePane agent={AGENT} /> : <VoicePage />}
              </div>
            </VoiceSettingsProvider>
          </MemoryRouter>
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
