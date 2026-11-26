/**
 * Google Antigravity's account screens (plan A-1126-42), the real components over a fake gateway, from the sketch Frank
 * approved on 26 Nov 2026:
 *   `?view=card`     Add an account, its card among the subscriptions;
 *   `?view=connect`  the card opened: no sign-in button, no key field, "Set up with my assistant";
 *   `?view=row`      the Accounts page with its row signed in, its usage (bars say what is left) and "Sign in again";
 *   `?view=states`   three computers' rows: Signed in, Needs verifying, Expired.
 * `?view=row&usedFor=open` is the row with its Used for opened (the shooter clicks it). Nothing here ships; it sits
 * outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-antigravity-account.html`.
 * `gallery-antigravity-account.shoot.mjs` shoots it. `theme=dark` applies the app's theme class.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Plug } from "lucide-react";
import "../src/index.css";
import PageHeader from "../src/components/PageHeader";
import { AddAccountDialog } from "../src/components/add-account/AddAccountDialog";
import { ProvidersSection } from "../src/components/settings/ProvidersSection";
import { ProviderAddButton, ProviderAddTriggerProvider, useAccountCount } from "../src/components/settings/provider-add-trigger";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const view = params.get("view") ?? "row";
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const NOW = Date.now();
const PLAN = "in_your_plan";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SIGN_IN_CHAT = { serves: ["chat", "image-description", "pdf-reading"], phrase: PLAN };

/** `providers.available`, trimmed to the subscriptions and one key; Google Antigravity has no row (its card bills itself). */
const AVAILABLE = [
  { id: "anthropic", label: "Anthropic", newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" }, signIn: SIGN_IN_CHAT } },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" }, signIn: { serves: ["chat", "image-generation", "image-description", "pdf-reading"], phrase: PLAN } },
  },
  { id: "xai", label: "xAI", newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" }, signIn: SIGN_IN_CHAT } },
  { id: "openai", label: "OpenAI", newAccount: { key: { serves: ["chat", "image-generation", "embedding"], phrase: "pay_per_use" } } },
];

const subscription = (id: string, provider: string, email: string, planLabel: string) => ({
  id,
  provider,
  source: "profile",
  type: "oauth",
  providerSwitchedOff: false,
  routable: true,
  accountKind: "subscription",
  accountPlan: true,
  account: { provider, profileSource: "oauth", email, planLabel, fetchedAt: NOW },
});

const machine = (nodeId: string, computerName: string, status: string) => ({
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
    status,
    statusAt: NOW - 5 * 60_000,
    plan: "Pro or Ultra (inferred)",
    onlyHarness: "antigravity",
  },
});

const ACCOUNTS =
  view === "states"
    ? [machine("node-1", "studio-laptop", "signed-in"), machine("node-2", "office-desktop", "needs-verifying"), machine("node-3", "old-laptop", "expired")]
    : [
        subscription("anthropic:max", "anthropic", "sam@example.com", "Claude Max 20x"),
        subscription("openai-codex:plus", "openai-codex", "sam@example.com", "ChatGPT Plus"),
        machine("node-1", "studio-laptop", "signed-in"),
        { id: "openai:default", provider: "openai", source: "profile", type: "api_key", preview: "sk-proj-…f3Qa", providerSwitchedOff: false, routable: true, accountKind: "api" },
      ];

/** The usage entries: the two sign-ins by profile id, and each computer's Antigravity read by its node. */
const agUsage = (nodeId: string, computerName: string) => ({
  provider: "antigravity",
  displayName: `Google · ${computerName}`,
  windows: [
    { label: "Gemini Models · Week", usedPercent: 1, resetAt: NOW + 6 * DAY, accountWide: false },
    { label: "Claude and GPT models · 5h", usedPercent: 65, resetAt: NOW + 3 * HOUR + 53 * 60_000, accountWide: false },
    { label: "Claude and GPT models · Week", usedPercent: 38, resetAt: NOW + 3 * DAY, accountWide: false },
  ],
  plan: "Pro or Ultra (inferred)",
  observedAt: NOW - 60_000,
  lastSuccessAt: NOW - 60_000,
  signIn: { harness: "antigravity", nodeId, computerName, agentIds: ["robin"] },
});
const USAGE = {
  updatedAt: NOW,
  providers: [
    { provider: "anthropic", displayName: "Claude", profileId: "anthropic:max", windows: [{ label: "Week", usedPercent: 41, resetAt: NOW + 4 * DAY }], observedAt: NOW },
    { provider: "openai-codex", displayName: "ChatGPT", profileId: "openai-codex:plus", windows: [{ label: "Week", usedPercent: 22, resetAt: NOW + 2 * DAY }], observedAt: NOW },
    agUsage("node-1", "studio-laptop"),
    agUsage("node-2", "office-desktop"),
    agUsage("node-3", "old-laptop"),
  ],
};

const kindRow = (kind: string, phrase: string, routable = true) => ({
  kind,
  place: routable ? "routable" : "not_routable",
  routable,
  phrase,
  canBill: phrase !== PLAN,
  decidedBy: "nothing",
});
function usedFor(profileId: string) {
  if (profileId.startsWith("google-antigravity:")) return { ok: true, profileId, stepOpen: false, rows: [], onlyHarness: "antigravity" };
  const rows =
    profileId === "openai:default"
      ? [kindRow("chat", "pay_per_use", false), kindRow("embedding", "pay_per_use")]
      : [kindRow("chat", PLAN), kindRow("image-description", PLAN), kindRow("pdf-reading", PLAN)];
  return { ok: true, profileId, stepOpen: false, rows };
}

function answer(method: string, request: Record<string, unknown>): unknown | undefined {
  switch (method) {
    case "providers.available":
      return { providers: AVAILABLE };
    case "onboard.status":
      return { providers: ACCOUNTS, accountOrder: {} };
    case "routing.get":
      return { table: { providerOrder: ["anthropic", "openai-codex", "google-antigravity", "openai"], rules: [], lists: [] } };
    case "providers.usedFor":
      return usedFor(typeof request.profileId === "string" ? request.profileId : "");
    case "usage.status":
      return USAGE;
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
  return own === undefined ? shellRequest(method, request ?? {}) : ({ type: "res", id: method, ok: true, payload: own } as ResponseFrame);
}) as GatewayClient["request"];

function AccountsHeader() {
  const count = useAccountCount();
  return (
    <PageHeader
      icon={Plug}
      title={count === null ? "Accounts" : `Accounts (${count})`}
      description="Connect an account with each AI provider and choose what it is used for."
      actions={<ProviderAddButton />}
    />
  );
}

function Page() {
  useEffect(() => {
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"))),
      600,
    );
    return () => window.clearTimeout(id);
  }, []);
  if (view === "card" || view === "connect") {
    return (
      <div data-gallery-page={view} className="h-[100dvh] bg-background text-foreground">
        <AddAccountDialog
          open
          opensOn={view === "card" ? { step: "choose" } : { step: "connect", providerId: "google-antigravity" }}
          onClose={() => {}}
        />
      </div>
    );
  }
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div data-gallery-page={view} style={{ maxWidth: 960, margin: "0 auto", padding: "24px 16px" }}>
        <ProviderAddTriggerProvider>
          <div style={{ marginBottom: 20 }}>
            <AccountsHeader />
          </div>
          <ProvidersSection />
        </ProviderAddTriggerProvider>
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
