/**
 * The two-list component on the two pages that use it, over a fake gateway, so a real browser can measure what jsdom
 * cannot lay out. `ui/e2e/routable-lists.spec.ts` drives it. Nothing here ships; it sits outside the app's entry graph
 * and is served by `vite` from `ui/` at `/dev-cards/gallery-routable-lists.html`.
 *
 * Query parameters:
 * - `page=providers` (the default): Admin > Providers (`ProvidersSection`), a Claude sign-in pair and a Claude API key
 *   kept out of automatic choices, and an OpenAI key. The fake gateway keeps what `providers.setAccountPlace` and
 *   `providers.setAccountOrder` write, so a move shows.
 * - `page=chain`: Agent Models' default chain (`ModelRoutingEditor`), five entries with an effort level each.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ModelRoutingEditor } from "../src/components/ModelRoutingEditor";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import type { ModelChoice } from "../src/monitors/hooks";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const page = new URLSearchParams(window.location.search).get("page") === "chain" ? "chain" : "providers";

const LOADED_AT = Date.now();
const CLAUDE_KIND = { catalogueAccount: { plan: "oauth" }, catalogueBilling: { perToken: true, plan: true } };

/** The accounts, as onboard.status answers them; the key beside the sign-ins starts in the lower list. */
const places: Record<string, "routable" | "not_routable"> = { "anthropic:key": "not_routable" };
let anthropicOrder = ["anthropic:max", "anthropic:pro", "anthropic:key"];

function accounts() {
  const row = (id: string, provider: string, type: string, name: string, kinds: string[], extra: Record<string, unknown> = {}) => ({
    id,
    provider,
    source: "profile",
    type,
    customName: name,
    providerSwitchedOff: false,
    catalogueKinds: kinds,
    ...extra,
    ...(places[id] ? { place: places[id] } : {}),
    routable: places[id] !== "not_routable",
    ...(places[id] === "not_routable" ? { notRoutableReason: "placed_not_routable" } : {}),
  });
  return [
    row("anthropic:max", "anthropic", "oauth", "Max", ["chat"], {
      ...CLAUDE_KIND,
      account: { provider: "anthropic", profileSource: "oauth", planLabel: "Claude Max 20x", fetchedAt: LOADED_AT },
    }),
    row("anthropic:pro", "anthropic", "oauth", "Pro", ["chat"], {
      ...CLAUDE_KIND,
      account: { provider: "anthropic", profileSource: "oauth", planLabel: "Claude Pro", fetchedAt: LOADED_AT },
    }),
    row("anthropic:key", "anthropic", "api_key", "Work key", ["chat"], CLAUDE_KIND),
    row("openai:key", "openai", "api_key", "Studio", ["chat", "embedding", "web-search"], {
      catalogueAccount: {},
      catalogueBilling: { perToken: true },
    }),
  ];
}

function answer(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: accounts(), accountOrder: { anthropic: anthropicOrder } };
    case "providers.setAccountPlace":
      places[String(params.profileId)] = params.place as "routable" | "not_routable";
      return { ok: true };
    case "providers.setAccountOrder":
      if (params.provider === "anthropic") anthropicOrder = params.order as string[];
      return { ok: true };
    case "routing.get":
      return { table: { providerOrder: ["anthropic", "openai"] } };
    case "config.get":
      return { config: {} };
    case "routing.flagships":
      return { flagships: { anthropic: "claude-opus-5-5", openai: "gpt-5.5" } };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, params: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method, params);
  return own === undefined ? shellRequest(method, params) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

const EFFORT = { levels: ["low", "medium", "high", "xhigh"], native: "medium", default: "medium" };
const MODELS: ModelChoice[] = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "anthropic", effort: EFFORT },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic", effort: EFFORT },
  { id: "gpt-5.5-codex-max", name: "GPT 5.5 Codex Max", provider: "openai-codex", effort: EFFORT },
  { id: "gpt-5.5", name: "GPT 5.5", provider: "openai", effort: EFFORT },
  { id: "gemini-3-pro", name: "Gemini 3 Pro", provider: "google", effort: EFFORT },
];
const CHAIN = [
  "anthropic/claude-opus-5-5[high]",
  "anthropic/claude-sonnet-5-5",
  "openai-codex/gpt-5.5-codex-max[medium]",
  "openai/gpt-5.5",
  "google/gemini-3-pro[low]",
];

function Chain() {
  const [list, setList] = useState(CHAIN);
  return <ModelRoutingEditor modelList={list} onChange={setList} connectedModels={MODELS} label="Default chain" subtitle="Primary model first, then fallbacks in order." />;
}

function Page() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Inline styles for the frame: dev-cards is outside tailwind's content globs. The width is the settings page's
          column on a desktop and the whole screen, less the page gutter, on a phone. */}
      <div data-gallery-page={page} style={{ maxWidth: 688, margin: "0 auto", padding: "24px 16px" }}>
        {page === "chain" ? <Chain /> : <ProvidersSection />}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <SiteAssistProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={["/admin/providers"]}>
            <Page />
          </MemoryRouter>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
