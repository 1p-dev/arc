/**
 * P5-1 visual verification gallery for Admin > AI Providers > Routing & Models (`/admin/routing`):
 * - `?route=/admin/routing` — Chat & Rules + "What decides?" 6-step resolution trace
 * - `?route=/admin/routing/effort` — Effort defaults tab
 * - `?route=/admin/routing/profiles` — Shared Routing Profiles tab
 * - `?route=/admin/routing/other/images` — Other Uses > Images (`GPT Image 2` under ChatGPT + direct & via CLIProxyAPI)
 * - `?route=/admin/routing/other/voice` — Other Uses > Voice & Audio
 *
 * Nothing here ships; run on a browser runner (`RUN_ON_IMAGE=browser`).
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import AdminRouting from "../src/pages/admin/AdminRouting";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const INITIAL_ROUTE = params.get("route") ?? "/admin/routing";

const POOLS = [
  {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:personal", "anthropic:via:cliproxy:a1", "openai-codex:work"],
    strategy: { kind: "inherit" },
    accountCount: 3,
    readyCount: 2,
  },
  {
    id: "pool-studio-8811",
    name: "Studio",
    isDefault: false,
    accountOrder: ["anthropic:via:cliproxy:a1", "openai-codex:work"],
    strategy: { kind: "profile", profileId: "claude-code" },
    accountCount: 2,
    readyCount: 2,
  },
];

const ROUTING_TABLE = {
  default: { models: ["anthropic/claude-opus-5-5[high]", "openai-codex/gpt-5.3"] },
  rules: [
    {
      id: "rule-studio-coding",
      when: [
        { provider: "pool", value: "pool-studio-8811" },
        { provider: "scope", value: "coding" },
      ],
      role: "coding",
      use: { models: ["anthropic/claude-opus-5-5[high]", "openai-codex/gpt-5.3-codex"] },
    },
    {
      id: "rule-chat-titles",
      when: [{ provider: "scope", value: "auto-title" }],
      role: "passthrough",
      use: { models: ["anthropic/claude-haiku-5"] },
    },
  ],
};

const MODELS_LIST = {
  models: [
    {
      provider: "anthropic",
      id: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      connected: true,
      billing: "in_your_plan",
      contextWindow: 200000,
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      defaultThinking: "medium",
      effort: { levels: ["off", "low", "medium", "high"], native: "off", default: "medium" },
      capabilities: { agentic: "native", coding: "native", reasoning: "native" },
      availability: { state: "available" },
    },
    {
      provider: "anthropic",
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      connected: true,
      billing: "in_your_plan",
      contextWindow: 200000,
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      defaultThinking: "medium",
      effort: { levels: ["off", "low", "medium", "high"], native: "off", default: "medium" },
      capabilities: { agentic: "native", coding: "native" },
      availability: { state: "available" },
    },
    {
      provider: "anthropic",
      id: "claude-haiku-5",
      name: "Claude Haiku 5",
      connected: true,
      billing: "in_your_plan",
      contextWindow: 200000,
      capabilities: { agentic: "native" },
      availability: { state: "available" },
    },
    {
      provider: "openai-codex",
      id: "gpt-5.3",
      name: "GPT 5.3",
      connected: true,
      billing: "in_your_plan",
      contextWindow: 200000,
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      defaultThinking: "medium",
      effort: { levels: ["low", "medium", "high"], native: "low", default: "medium" },
      capabilities: { agentic: "native", coding: "native" },
      availability: { state: "cooled", level: "account", reason: "cooled", source: "automatic" },
    },
    {
      provider: "openai-codex",
      id: "gpt-5.3-codex",
      name: "GPT 5.3 Codex",
      connected: true,
      billing: "in_your_plan",
      contextWindow: 200000,
      reasoning: true,
      thinkingLevels: ["low", "medium", "high"],
      defaultThinking: "high",
      effort: { levels: ["low", "medium", "high"], native: "low", default: "high" },
      capabilities: { agentic: "native", coding: "native" },
      availability: { state: "available" },
    },
  ],
};

const ONBOARD_STATUS = {
  providers: [
    {
      provider: "anthropic",
      connected: true,
      source: "profile",
      type: "oauth",
      profiles: ["anthropic:personal", "anthropic:via:cliproxy:a1"],
      accountKind: "subscription",
      billing: "in_your_plan",
      catalogueAccount: { plan: "always" },
    },
    {
      provider: "openai-codex",
      connected: true,
      source: "profile",
      type: "oauth",
      profiles: ["openai-codex:work"],
      accountKind: "subscription",
      billing: "in_your_plan",
      catalogueAccount: { plan: "always" },
    },
  ],
};

const PURPOSES_PAYLOAD = {
  revision: 42,
  callMode: "chained",
  auto: { routable: true },
  purposes: {
    "image-generation": {
      providers: [
        { provider: "openai-codex", label: "ChatGPT", usable: true, accountKind: "subscription", rows: [{ id: "gpt-image-2", name: "GPT Image 2" }] },
        { provider: "openai", label: "OpenAI", usable: true, accountKind: "api", rows: [{ id: "gpt-image-2", name: "GPT Image 2" }] },
        { provider: "google", label: "Google Gemini", usable: true, accountKind: "api", rows: [{ id: "imagen-5", name: "Imagen 5" }] },
      ],
      lists: {
        customised: false,
        routable: [
          {
            key: "openai-codex/gpt-image-2",
            provider: "openai-codex",
            id: "gpt-image-2",
            name: "GPT Image 2",
            label: "ChatGPT · Direct & via CLIProxyAPI",
            accountKind: "subscription",
            usable: true,
            placed: true,
            billing: "in_your_plan",
            decidedBy: "nothing",
          },
          {
            key: "google/imagen-5",
            provider: "google",
            id: "imagen-5",
            name: "Imagen 5",
            label: "Google Gemini",
            accountKind: "api",
            usable: true,
            placed: false,
            billing: "pay_per_use",
            decidedBy: "allowed",
          },
        ],
        notRoutable: [
          {
            key: "openai/gpt-image-2",
            provider: "openai",
            id: "gpt-image-2",
            name: "GPT Image 2",
            label: "OpenAI API",
            accountKind: "api",
            usable: true,
            placed: false,
            billing: "pay_per_use",
            decidedBy: "account",
          },
        ],
        off: [
          {
            key: "xai/grok-imagine",
            provider: "xai",
            id: "grok-imagine",
            name: "Grok Imagine",
            label: "xAI",
            accountKind: "api",
            usable: false,
            placed: false,
            billing: "pay_per_use",
            decidedBy: "off",
          },
        ],
      },
    },
    "image-description": { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    "video-description": { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    "web-search": { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    "audio-description": { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    transcription: {
      providers: [{ provider: "openai", label: "OpenAI", usable: true, accountKind: "api", rows: [{ id: "whisper-1", name: "Whisper" }] }],
      lists: {
        customised: false,
        routable: [
          {
            key: "openai/whisper-1",
            provider: "openai",
            id: "whisper-1",
            name: "Whisper",
            label: "OpenAI",
            accountKind: "api",
            usable: true,
            placed: false,
            billing: "pay_per_use",
            decidedBy: "allowed",
            uses: ["voice-notes"],
          },
        ],
        notRoutable: [],
      },
    },
    "realtime-transcription": { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    speech: {
      providers: [
        {
          provider: "elevenlabs",
          label: "ElevenLabs",
          usable: true,
          accountKind: "api",
          default: "eleven_v4",
          rows: [{ id: "eleven_v4", name: "Eleven v4" }],
        },
        {
          provider: "openai",
          label: "OpenAI",
          usable: true,
          accountKind: "api",
          default: "gpt-4o-mini-tts",
          rows: [{ id: "gpt-4o-mini-tts", name: "GPT-4o Mini TTS" }],
        },
      ],
      lists: {
        customised: false,
        routable: [
          {
            key: "elevenlabs",
            provider: "elevenlabs",
            name: "ElevenLabs",
            label: "ElevenLabs",
            accountKind: "api",
            usable: true,
            placed: true,
            billing: "pay_per_use",
            decidedBy: "allowed",
            uses: ["spoken-replies", "calls-speaking"],
          },
          {
            key: "microsoft",
            provider: "microsoft",
            name: "Microsoft",
            label: "Microsoft",
            usable: true,
            placed: false,
            billing: "free",
            decidedBy: "nothing",
            uses: ["spoken-replies"],
          },
        ],
        notRoutable: [
          {
            key: "openai",
            provider: "openai",
            name: "OpenAI",
            label: "OpenAI",
            accountKind: "api",
            usable: true,
            placed: false,
            billing: "pay_per_use",
            decidedBy: "account",
            uses: ["spoken-replies", "calls-speaking"],
          },
        ],
      },
    },
    narration: { providers: [] },
    "realtime-voice": { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    embedding: { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
    judgement: { providers: [], lists: { customised: false, routable: [], notRoutable: [] } },
  },
  liveVoice: { lists: { customised: false, routable: [], notRoutable: [] } },
  pdfReading: { lists: { customised: false, routable: [], notRoutable: [] } },
};

const baseGateway = createShellGateway();

const gateway = new Proxy(baseGateway, {
  get(target, prop, receiver) {
    if (prop === "request") {
      return async (method: string, reqParams?: unknown): Promise<ResponseFrame> => {
        if (method === "pools.list") {
          return { type: "res", id: "pools", ok: true, payload: { defaultPoolId: "default", pools: POOLS } };
        }
        if (method === "routing.get") {
          return {
            type: "res",
            id: "r-get",
            ok: true,
            payload: {
              table: ROUTING_TABLE,
              unavailable: [],
              diagnostics: [],
              defaultRules: [
                { id: "auto-title", job: "Chat titles", need: "cheap", scope: "auto-title", overriddenBy: "rule-chat-titles" },
              ],
              notRoutableModels: [],
              allowedModels: [],
              agentsMayAskOutsideRouting: false,
            },
          };
        }
        if (method === "routing.providers") {
          return {
            type: "res",
            id: "r-prov",
            ok: true,
            payload: {
              providers: [
                { id: "agent", label: "Agent", description: "The agent handling the run.", options: "agents" },
                { id: "pool", label: "Pool", description: "The active account pool." },
                { id: "project", label: "Project", description: "The active project." },
                { id: "scope", label: "Run scope", description: "What kind of run this is." },
              ],
              roles: ["chat", "coding", "reasoning", "passthrough"],
            },
          };
        }
        if (method === "routing.test") {
          const ctx = ((reqParams as { context?: Record<string, unknown> } | undefined)?.context ?? {}) as Record<
            string,
            unknown
          >;
          const isStudio = ctx.poolId === "pool-studio-8811";
          return {
            type: "res",
            id: "r-test",
            ok: true,
            payload: {
              route: {
                primary: { provider: "anthropic", model: "claude-opus-5-5" },
                fallbacks: ["openai-codex/gpt-5.3"],
                source: isStudio ? "rule" : "default",
                matchedRuleId: isStudio ? "rule-studio-coding" : undefined,
                poolId: isStudio ? "pool-studio-8811" : "default",
                poolName: isStudio ? "Studio" : "Default Pool",
              },
              routeDecision: {
                source: isStudio ? "rule" : "default_list",
                label: isStudio ? "Rule: Studio coding" : "Default model list",
                effectiveModel: {
                  provider: "anthropic",
                  model: "claude-opus-5-5",
                  label: "Claude Opus 5.5",
                  effort: "high",
                },
              },
              effort: [{ model: "anthropic/claude-opus-5-5", level: "high", source: "entry" }],
              passedOver: [
                {
                  ref: "openai-codex/gpt-5.3",
                  reason: "flagged_unavailable",
                  why: "Cooling after rate limit (resets in 24m)",
                },
              ],
            },
          };
        }
        if (method === "routing.profiles.list") {
          return {
            type: "res",
            id: "r-prof",
            ok: true,
            payload: {
              profiles: [
                {
                  id: "claude-code",
                  label: "Claude Code",
                  harness: "claude",
                  models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"],
                  onLimit: "fallover",
                  usedBy: { harnessAgents: ["arc-coder"], agents: [], rules: [], default: false },
                },
                {
                  id: "fast-review",
                  label: "Fast Review",
                  models: ["anthropic/claude-sonnet-5", "openai-codex/gpt-5.3-codex"],
                  onLimit: "wait",
                  usedBy: { harnessAgents: [], agents: ["reviewer"], rules: [], default: false },
                },
              ],
            },
          };
        }
        if (method === "models.list") {
          return { type: "res", id: "models", ok: true, payload: MODELS_LIST };
        }
        if (method === "onboard.status") {
          return { type: "res", id: "onboard", ok: true, payload: ONBOARD_STATUS };
        }
        if (method === "agents.list") {
          return { type: "res", id: "agents", ok: true, payload: { agents: [{ id: "main" }, { id: "coder" }] } };
        }
        if (method === "models.purposes") {
          return { type: "res", id: "purposes", ok: true, payload: PURPOSES_PAYLOAD };
        }
        if (method === "config.get") {
          return {
            type: "res",
            id: "cfg",
            ok: true,
            payload: {
              hash: "h-p5-1",
              config: {
                agents: {
                  defaults: {
                    thinkingDefault: "medium",
                    models: {
                      "anthropic/claude-opus-5-5": { params: { thinking: "high" } },
                    },
                  },
                },
              },
            },
          };
        }
        if (method === "voice.connections") {
          return { type: "res", id: "vc", ok: true, payload: { providers: [{ provider: "elevenlabs", connected: true }] } };
        }
        if (method === "voice.config.get") {
          return { type: "res", id: "vcfg", ok: true, payload: { config: {} } };
        }
        return baseGateway.request(method, reqParams);
      };
    }
    return Reflect.get(target, prop, receiver);
  },
}) as GatewayClient;

if (params.get("theme") === "dark") {
  document.documentElement.classList.add("dark");
}

function GalleryApp() {
  useEffect(() => {
    document.body.setAttribute("data-gallery-ready", INITIAL_ROUTE);
  }, []);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <GatewayContext.Provider value={gateway}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[INITIAL_ROUTE]}>
              <Routes>
                <Route path="/admin/routing" element={<AdminRouting />} />
                <Route path="/admin/routing/effort" element={<AdminRouting />} />
                <Route path="/admin/routing/profiles" element={<AdminRouting />} />
                <Route path="/admin/routing/other" element={<AdminRouting />} />
                <Route path="/admin/routing/other/:otherTab" element={<AdminRouting />} />
                <Route path="/admin/routing/other/voice/:voiceTab" element={<AdminRouting />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </GatewayContext.Provider>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <GalleryApp />
  </StrictMode>,
);
