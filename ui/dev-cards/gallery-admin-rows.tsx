/**
 * The admin rows gallery: two admin pages whose rows live checks found uneven, the real components over a fake
 * gateway, so a real browser can measure what jsdom cannot lay out. `ui/e2e/admin-rows.spec.ts` drives it. Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-admin-rows.html`.
 *
 * Query parameters:
 * - `page=embedding` (the default): Admin > Embedding Models (`MemoryModelsSection`), the order of the embedding
 *   models as a kind's routing list: OpenAI's three models and Gemini's two, each row with its Test button.
 *   `embedding.probe` answers a pass with the model's length, so a result line shows on the status line of the row
 *   pressed.
 * - `page=providers`: Admin > Accounts (`ProvidersSection`), several Claude sign-ins in one group, each with its week
 *   bar. Three are cooling down, for 3 days, 2h 44m and 23h 59m (the longest label a cooldown can have), and one is
 *   not.
 *
 * The gateway is the shell galleries' stand-in (`createShellGateway`), with the reads these two pages make answered
 * here; anything else answers an empty object, which both pages treat as "nothing yet".
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { MemoryModelsSection } from "../src/components/settings/MemoryModelsSection";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import type { PurposeListRow } from "../src/gateway/modelPurposesApi";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const page = new URLSearchParams(window.location.search).get("page") === "providers" ? "providers" : "embedding";

const MINUTE = 60_000;
const LOADED_AT = Date.now();

/** `models.purposes`' embedding answer, as a live instance with OpenAI and Gemini connected gives it. */
const EMBEDDING = {
  providers: [
    {
      provider: "openai",
      rows: [
        { id: "text-embedding-3-small", name: "Text Embedding 3 Small", tagline: "Cheap, capable text embeddings", releasedAt: "2024-01-25", dimensions: 1536 },
        { id: "text-embedding-3-large", name: "Text Embedding 3 Large", tagline: "OpenAI's most capable text embeddings", releasedAt: "2024-01-25", dimensions: 3072 },
        { id: "text-embedding-ada-002", name: "Text Embedding Ada 002", tagline: "OpenAI's older embedding model", dimensions: 1536 },
      ],
      default: "text-embedding-3-small",
      usable: true,
      accountKind: "api",
    },
    {
      provider: "google",
      rows: [
        { id: "gemini-embedding-001", name: "Gemini Embedding", tagline: "Google's text embeddings", releasedAt: "2025-07-14", dimensions: 3072 },
        {
          id: "gemini-embedding-2",
          name: "Gemini Embedding 2",
          tagline: "Multimodal embeddings: text, images, audio, video and PDF",
          releasedAt: "2026-04-01",
          dimensions: 3072,
          input: ["text", "image", "audio", "video", "document"],
        },
      ],
      default: "gemini-embedding-001",
      usable: true,
      accountKind: "api",
      current: { saved: "gemini-embedding-2", row: "gemini-embedding-2", status: "current" },
    },
  ],
};

/** The kind's one list, as `models.purposes` gives the page its rows: every model the two connected providers offer, in the order the runtime would use them. */
const EMBEDDING_ROWS: PurposeListRow[] = ["text-embedding-3-small", "text-embedding-3-large", "gemini-embedding-2", "gemini-embedding-001", "text-embedding-ada-002"].map((id) => {
  const provider = EMBEDDING.providers.find((candidate) => candidate.rows.some((row) => row.id === id));
  const model = provider?.rows.find((row) => row.id === id);
  return { key: `${provider?.provider}/${id}`, provider: provider?.provider ?? "", id, name: model?.name ?? id, accountKind: "api", usable: true, placed: false };
});

const DIMENSIONS: Record<string, number> = Object.fromEntries(
  EMBEDDING.providers.flatMap((provider) => provider.rows.map((row) => [row.id, row.dimensions])),
);

/** Several Claude sign-ins, in the group's order: [id, name, plan, cooling for (minutes, or null), week used]. */
const CLAUDE: Array<[string, string, string, number | null, number]> = [
  ["anthropic:studio", "Studio", "Claude Pro", 3 * 24 * 60 + 60, 96],
  ["anthropic:home", "Home", "Claude Pro", null, 18],
  ["anthropic:work", "Work", "Claude Max 20x", 2 * 60 + 44, 91],
  ["anthropic:lab", "Lab", "Claude Max 20x", 23 * 60 + 59, 88],
];

function answer(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "models.purposes":
      return { revision: 1, purposes: { embedding: { ...EMBEDDING, lists: { routable: EMBEDDING_ROWS, notRoutable: [], customised: false } } } };
    case "config.get":
      return { config: {} };
    case "embedding.probe": {
      const model = String(params.model);
      return { result: { ok: true, model, dimensions: DIMENSIONS[model] ?? 1536, latencyMs: 384 } };
    }
    case "onboard.status":
      return {
        providers: CLAUDE.map(([id, name, planLabel]) => ({
          id,
          provider: "anthropic",
          source: "profile",
          type: "oauth",
          customName: name,
          providerSwitchedOff: false,
          account: { provider: "anthropic", profileSource: "oauth", planLabel, fetchedAt: LOADED_AT },
        })),
        accountOrder: { anthropic: CLAUDE.map(([id]) => id) },
      };
    case "cooldowns.list":
      return {
        // A countdown rounds up, so each label reads its whole minutes: 30 seconds short of them.
        cooldowns: CLAUDE.filter(([, , , minutes]) => minutes !== null).map(([id, , , minutes]) => ({
          profileId: id,
          provider: "anthropic",
          label: id.split(":")[1],
          reason: "rate-limit",
          until: LOADED_AT + (minutes as number) * MINUTE - 30_000,
        })),
      };
    case "usage.status":
      return {
        updatedAt: LOADED_AT,
        providers: CLAUDE.map(([id, name, , , week]) => ({
          provider: "anthropic",
          displayName: name,
          profileId: id,
          windows: [{ label: "Week", usedPercent: week }],
        })),
      };
    case "routing.flagships":
      return { flagships: { anthropic: "claude-opus-5-5" } };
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

function Page() {
  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Inline styles for the frame: dev-cards is outside tailwind's content globs, so only classes the app uses
          exist. The width is the settings page's column, as the live screenshots show it. */}
      <div data-gallery-page={page} style={{ maxWidth: 688, margin: "0 auto", padding: "32px 24px" }}>
        {page === "providers" ? <ProvidersSection /> : <MemoryModelsSection />}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <SiteAssistProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={[page === "providers" ? "/admin/accounts" : "/admin/embedding-models"]}>
            <Page />
          </MemoryRouter>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
