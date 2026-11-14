/**
 * The Providers page with each account's Used for panel and the last step of adding a provider (routing experience,
 * lane 5; frames 1 and 2 of `routing-experience-mockups.md`): the real `ProvidersSection` over a fake gateway that
 * keeps its own places, so a switch, the dialog that asks once and the step's Done all write and read back. Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-providers-used-for.html`. `gallery-providers-used-for.shoot.mjs` shoots it.
 *
 * The instance is the mockups': a Claude subscription, a ChatGPT subscription, and an OpenAI API key added beside
 * them. Query parameters:
 * - `state=page` (the default): the key confirmed with Spoken replies and Memory search on (frame 1).
 * - `state=added`: the key just connected, its step closed before Done: every use that can bill is held off and its
 *   row offers the step again; pressing that opens frame 2.
 * - `theme=dark` applies the app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const added = params.get("state") === "added";
const LOADED_AT = Date.now();

type Place = "routable" | "not_routable";
type Use = { kind: string; place: Place; phrase: string; proposed?: Place; coveredBy?: string[]; position?: number };

const PLAN = "in_your_plan";
const KEY = "pay_per_use";

// What each account serves, as the runtime answers it, and where each is placed.
const USES: Record<string, Use[]> = {
  "anthropic:max": [
    { kind: "chat", place: "routable", phrase: PLAN },
    { kind: "image-description", place: "routable", phrase: PLAN },
    { kind: "pdf-reading", place: "routable", phrase: PLAN },
  ],
  "openai-codex:plus": [
    { kind: "chat", place: "routable", phrase: PLAN },
    { kind: "image-generation", place: "routable", phrase: PLAN },
    { kind: "image-description", place: "routable", phrase: PLAN },
    { kind: "pdf-reading", place: "routable", phrase: PLAN },
  ],
  "openai:default": [
    { kind: "chat", place: "not_routable", phrase: KEY, proposed: "not_routable", coveredBy: ["anthropic:max", "openai-codex:plus"] },
    { kind: "image-generation", place: "not_routable", phrase: KEY, proposed: "not_routable", coveredBy: ["openai-codex:plus"] },
    { kind: "transcription", place: "not_routable", phrase: KEY, proposed: "not_routable" },
    { kind: "spoken-replies", place: added ? "not_routable" : "routable", phrase: KEY, proposed: "routable", position: 1 },
    { kind: "embedding", place: added ? "not_routable" : "routable", phrase: KEY, proposed: "routable", position: 1 },
  ],
};
const stepOpen: Record<string, boolean> = { "openai:default": added };

function usedFor(profileId: string) {
  const open = stepOpen[profileId] === true;
  return {
    ok: true,
    profileId,
    stepOpen: open,
    // What the runtime answers for each row: its place, how it bills, why it is off, and where it comes in the order.
    rows: (USES[profileId] ?? []).map((use) => {
      const canBill = use.phrase === KEY;
      const routable = use.place === "routable";
      const held = open && canBill && use.proposed === "routable" && !routable;
      const why = routable ? undefined : held ? "held" : use.coveredBy ? "plan_covers" : "placed_off";
      return {
        kind: use.kind,
        place: use.place,
        routable,
        phrase: use.phrase,
        canBill,
        decidedBy: routable ? "nothing" : "account",
        ...(open && use.proposed ? { proposed: use.proposed } : {}),
        ...(held ? { held: true } : {}),
        ...(why ? { why } : {}),
        ...(why === "plan_covers" ? { coveredBy: use.coveredBy } : {}),
        ...(routable && use.position ? { position: use.position } : {}),
      };
    }),
  };
}

const REFUSE_UNTIL_REBUILD = Symbol("refuse until the rebuild is confirmed");
const INDEX_ON_THE_KEY = {
  agentId: "main",
  built: { provider: "openai", model: "text-embedding-3-small" },
  wants: { provider: "gemini", model: "gemini-embedding-001" },
};

const account = (planLabel: string, email: string) => ({ provider: "", profileSource: "oauth", email, planLabel, fetchedAt: LOADED_AT });

function answer(method: string, request: Record<string, unknown>): unknown {
  const profileId = typeof request.profileId === "string" ? request.profileId : "";
  switch (method) {
    case "onboard.status":
      return {
        providers: [
          {
            id: "anthropic:max",
            provider: "anthropic",
            source: "profile",
            type: "oauth",
            providerSwitchedOff: false,
            routable: true,
            accountKind: "subscription",
            account: account("Max", "frank@example.com"),
            catalogueBilling: { perToken: true, plan: true },
            catalogueAccount: { plan: "oauth" },
          },
          {
            id: "openai-codex:plus",
            provider: "openai-codex",
            source: "profile",
            type: "oauth",
            providerSwitchedOff: false,
            routable: true,
            accountKind: "subscription",
            catalogueAccount: { plan: "always" },
            account: account("Plus", "frank@example.com"),
          },
          {
            id: "openai:default",
            provider: "openai",
            source: "profile",
            type: "api_key",
            providerSwitchedOff: false,
            accountKind: "api",
            place: "not_routable",
            routable: false,
            ...(stepOpen["openai:default"] ? { placeStepOpen: true } : {}),
          },
        ],
        accountOrder: {},
      };
    case "providers.usedFor":
      return usedFor(profileId);
    case "providers.setAccountPlace": {
      // A memory index is built on the key's provider: memory search is switched off only with the rebuild confirmed.
      if (request.kind === "embedding" && request.place === "not_routable" && request.confirmRebuild !== true) {
        return REFUSE_UNTIL_REBUILD;
      }
      const use = USES[profileId]?.find((entry) => entry.kind === request.kind);
      if (use) use.place = request.place as Place;
      return { ok: true, profileId, kind: request.kind, place: request.place, clearedAllowed: [] };
    }
    case "providers.confirmPlaces": {
      for (const entry of (request.places as Array<{ kind: string; place: Place }>) ?? []) {
        const use = USES[profileId]?.find((row) => row.kind === entry.kind);
        if (use) use.place = entry.place;
      }
      stepOpen[profileId] = false;
      return { ...usedFor(profileId), closed: true };
    }
    case "models.purposes":
      return { revision: 1, purposes: {} };
    case "config.get":
      return { config: {} };
    case "usage.status":
      return {
        updatedAt: LOADED_AT,
        providers: [{ provider: "anthropic", displayName: "Claude", profileId: "anthropic:max", windows: [{ label: "Week", usedPercent: 42 }] }],
      };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, request ?? {});
  if (own === REFUSE_UNTIL_REBUILD) {
    return {
      type: "res",
      id: method,
      ok: false,
      error: {
        code: "INVALID_REQUEST",
        message: "A memory index is built on this provider.",
        details: { reason: "embedding_rebuild_needs_confirmation", indexes: [INDEX_ON_THE_KEY] },
      },
    } as ResponseFrame;
  }
  return own === undefined ? shellRequest(method, request ?? {}) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Inline styles for the frame: dev-cards is outside tailwind's content globs. The width is the settings page's
          column on a desktop and the whole screen, less the page gutter, on a phone. */}
      <div data-gallery-page="providers" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
        <ProvidersSection />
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
