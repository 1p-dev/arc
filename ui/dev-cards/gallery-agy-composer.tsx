/**
 * An Antigravity CLI chat's composer (Frank, 27 Nov 2026: "effort isnt shown here", and Antigravity agents wore the
 * default face): the agent's picture as the runtime draws it (its mark centred on its tint, `picture-draw.ts`), and the
 * real model and effort picker over the models a new chat on agy offers, each with the level it starts on, as
 * `agent.harness.models` answers (runtime `own-chat-models.ts`). Served by `vite` from `ui/` at
 * `/dev-cards/gallery-agy-composer.html`; `gallery-agy-composer.shoot.mjs` shoots it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { ModelEffortPicker } from "../src/components/chat/model-picker/ModelEffortPicker";
import { acpHarnessAvatarUrl } from "../src/lib/acp-harness";
import type { HarnessChatModels } from "../src/lib/harness-chat-models";
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

/** Antigravity CLI's tint (runtime `canon/harnesses/antigravity.ts`, `avatarTint`). */
const TINT = "#E4ECEA";
const own = (value: string) => `antigravity/${value}`;
const LEVELS4 = ["low", "medium", "high", "xhigh"];
const LEVELS3 = ["low", "medium", "high"];

/** What the runtime answers for a new chat of an agent on agy, before any session of it is open. */
const HARNESS: HarnessChatModels = {
  agentId: "agy-pc",
  harness: "antigravity",
  models: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash", "claude-opus-5-5", "claude-sonnet-5-5"].map(own),
  source: "harness",
  agentDefault: own("gemini-4-neon"),
  efforts: {
    [own("gemini-4-neon")]: LEVELS4,
    [own("gemini-4-carbon")]: LEVELS3,
    [own("gemini-4-hydrogen")]: LEVELS4,
    [own("gemini-3.8-flash")]: LEVELS3,
    [own("claude-opus-5-5")]: LEVELS3,
    [own("claude-sonnet-5-5")]: LEVELS3,
  },
  effortLevels: LEVELS4,
  defaultEfforts: {
    [own("gemini-4-neon")]: "high",
    [own("gemini-4-carbon")]: "medium",
    [own("gemini-4-hydrogen")]: "high",
    [own("gemini-3.8-flash")]: "medium",
    [own("claude-opus-5-5")]: "high",
    [own("claude-sonnet-5-5")]: "high",
  },
  names: {
    [own("gemini-4-neon")]: "Gemini 4 Neon",
    [own("gemini-4-carbon")]: "Gemini 4 Carbon",
    [own("gemini-4-hydrogen")]: "Gemini 4 Hydrogen",
    [own("gemini-3.8-flash")]: "Gemini 3.8 Flash",
    [own("claude-opus-5-5")]: "Claude Opus 5.5",
    [own("claude-sonnet-5-5")]: "Claude Sonnet 5.5",
  },
  catalogue: {
    [own("gemini-4-neon")]: "google/gemini-4-neon",
    [own("gemini-4-carbon")]: "google/gemini-4-carbon",
    [own("gemini-4-hydrogen")]: "google/gemini-4-hydrogen",
    [own("gemini-3.8-flash")]: "google/gemini-3.8-flash",
    [own("claude-opus-5-5")]: "anthropic/claude-opus-5-5",
    [own("claude-sonnet-5-5")]: "anthropic/claude-sonnet-5-5",
  },
  // Google scopes ACP clients to Gemini; agy's other models are offered with one line (canon `models.own.outside`).
  notes: {
    [own("claude-opus-5-5")]: "Served now; Google says ACP clients get Gemini only, so it may be withdrawn.",
    [own("claude-sonnet-5-5")]: "Served now; Google says ACP clients get Gemini only, so it may be withdrawn.",
  },
  billing: "in_your_plan",
};

function row(provider: string, id: string, name: string, levels: string[], level: string) {
  return {
    provider,
    id,
    name,
    connected: true,
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    releasedAt: "2026-11-01",
    capabilities: { agentic: "native", coding: "native" },
    effort: { levels, native: level, default: level },
  };
}

const ROWS = [
  row("google", "gemini-4-neon", "Gemini 4 Neon", LEVELS4, "high"),
  row("google", "gemini-4-carbon", "Gemini 4 Carbon", LEVELS3, "medium"),
  row("google", "gemini-4-hydrogen", "Gemini 4 Hydrogen", LEVELS4, "high"),
  row("google", "gemini-3.8-flash", "Gemini 3.8 Flash", LEVELS3, "medium"),
  row("anthropic", "claude-opus-5-5", "Claude Opus 5.5", ["low", "medium", "high", "xhigh", "max"], "xhigh"),
  row("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", ["low", "medium", "high", "xhigh", "max"], "high"),
];

const gateway = createShellGateway();
{
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });
  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "models.list") return reply(method, { models: ROWS });
    if (method === "models.get") {
      // As the runtime answers: agy's own refs are no catalogue row; the picker shows the row it is matched to.
      return reply(method, { model: ROWS.find((m) => m.provider === params.provider && m.id === params.id) ?? null });
    }
    if (method === "routing.test") return reply(method, { route: null, effort: [], chosenBy: null });
    return original(method, params);
  };
}
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** The agent's picture as the runtime draws it: the mark in a 640 px box centred on a 1024 px square of the tint. */
function DrawnPicture({ size }: { size: number }) {
  return (
    <div
      data-agy-picture
      style={{ width: size, height: size, background: TINT, borderRadius: "50%", display: "grid", placeItems: "center", overflow: "hidden" }}
    >
      <img src={acpHarnessAvatarUrl("antigravity")} alt="" style={{ width: (size * 640) / 1024, height: (size * 640) / 1024 }} />
    </div>
  );
}

function Composer() {
  return (
    <div style={{ maxWidth: 760, margin: "48px auto", padding: "0 16px", display: "flex", flexDirection: "column", gap: 24 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        <DrawnPicture size={96} />
        <div>
          <div className="text-lg font-semibold">agy-pc</div>
          <div className="text-sm text-muted-foreground">Antigravity CLI</div>
        </div>
        <DrawnPicture size={32} />
      </div>
      <div data-gallery-composer className="rounded-[24px] border bg-card p-3 shadow-sm">
        <div className="px-2 pb-6 pt-1 text-muted-foreground">Message agy-pc…</div>
        <div className="flex items-center gap-2">
          <ModelEffortPicker harness={HARNESS} />
        </div>
      </div>
    </div>
  );
}

function Page() {
  return (
    <GatewayContext.Provider value={gateway as unknown as GatewayClient}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/chat/agent/agy-pc"]}>
            <SiteSettingsProvider>
              <ProjectProvider>
                <SessionProvider>
                  <ChatModelProvider agentId="agy-pc">
                    <div className="min-h-[100dvh] bg-background text-foreground">
                      <Composer />
                    </div>
                  </ChatModelProvider>
                </SessionProvider>
              </ProjectProvider>
            </SiteSettingsProvider>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
