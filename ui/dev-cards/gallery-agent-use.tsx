/**
 * The Accounts page's "Let my agents use it" switch beside each account's Used for (A-1127-11), the real
 * `ProvidersSection` over a fake gateway. Three rows:
 * - an Antigravity sign-in an agent switched on, stored as the agent's session key and why, which the row names by
 *   the agent's name ("On since 27 Nov 2026, by Mai."), with Google's note and links;
 * - a second Antigravity sign-in nobody has set ("Off by default");
 * - a Claude subscription ("On by default").
 * Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-agent-use.html`. `gallery-agent-use.shoot.mjs` shoots it. `theme=dark` applies the app's theme.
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
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const NOW = Date.now();
const PLAN = "in_your_plan";

const GOOGLE_NOTE =
  "Google's terms say this subscription is for you driving Antigravity yourself. If your agents hand it work, Google may suspend Antigravity access on this account (not your account). Other widely used coding tools allow it, and Google's exact terms aren't fully clear, so it's your own risk.";
const GOOGLE_LINKS = {
  label: "Google's answers",
  urls: ["https://discuss.ai.google.dev/t/197826", "https://discuss.ai.google.dev/t/200697"],
};

const machine = (nodeId: string, computerName: string, agentUse: Record<string, unknown>) => ({
  id: `google-antigravity:${nodeId}`,
  provider: "google-antigravity",
  source: "profile",
  type: "machine",
  providerSwitchedOff: false,
  routable: false,
  billing: PLAN,
  accountKind: "subscription",
  machineSignIn: {
    nodeId,
    computerName,
    email: "sam@example.com",
    emailUnchecked: true,
    status: "signed-in",
    statusAt: NOW - 5 * 60_000,
    plan: "Pro or Ultra (inferred)",
    onlyHarness: "antigravity",
  },
  agentUse,
});

// What onboard.status gives: the stored `by` stays as the runtime keeps it, and `setterName` is what the row shows.
const ACCOUNTS = [
  machine("node-1", "studio-laptop", {
    allowed: true,
    default: "off",
    setting: {
      allowed: true,
      by: "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96: Frank's decision in his own chat",
      at: "2026-11-27T11:45:57.000Z",
    },
    setterName: "Mai",
    note: GOOGLE_NOTE,
    noteLinks: GOOGLE_LINKS,
  }),
  machine("node-2", "office-desktop", { allowed: false, default: "off", note: GOOGLE_NOTE, noteLinks: GOOGLE_LINKS }),
  {
    id: "anthropic:max",
    provider: "anthropic",
    source: "profile",
    type: "oauth",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "anthropic", profileSource: "oauth", email: "sam@example.com", planLabel: "Claude Max 20x", fetchedAt: NOW },
    agentUse: { allowed: true, default: "on" },
  },
];

const kindRow = (kind: string) => ({ kind, place: "routable", routable: true, phrase: PLAN, canBill: false, decidedBy: "nothing" });
function usedFor(profileId: string) {
  if (profileId.startsWith("google-antigravity:")) return { ok: true, profileId, stepOpen: false, rows: [], onlyHarness: "antigravity" };
  return { ok: true, profileId, stepOpen: false, rows: [kindRow("chat"), kindRow("image-description"), kindRow("pdf-reading")] };
}

function answer(method: string, request: Record<string, unknown>): unknown {
  switch (method) {
    case "onboard.status":
      return { providers: ACCOUNTS, accountOrder: {} };
    case "routing.get":
      return { table: { providerOrder: ["anthropic", "google-antigravity"], rules: [], lists: [] } };
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "usage.status":
      return { updatedAt: NOW, providers: [] };
    case "config.get":
      return { hash: "h", config: {} };
    case "models.purposes":
      return { revision: 1, purposes: {} };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method, request ?? {});
  return own === undefined ? shellRequest(method, request ?? {}) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

function Page() {
  useEffect(() => {
    document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Inline styles: dev-cards is outside tailwind's content globs. The settings page's column on a desktop. */}
      <div data-gallery-page="agent-use" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
        <ProvidersSection />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter initialEntries={["/admin/accounts"]}>
        <ProjectProvider>
          <SiteAssistProvider>
            <TooltipProvider>
              <Page />
            </TooltipProvider>
          </SiteAssistProvider>
        </ProjectProvider>
      </MemoryRouter>
    </GatewayContext.Provider>
  </StrictMode>,
);
