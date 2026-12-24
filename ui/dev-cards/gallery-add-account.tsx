/**
 * The Add an account dialog over a fake gateway, from two of its ways in: the Accounts page's title button
 * (`?page=accounts`, the default) and "Add an image provider" under the Images list of Routing & Models
 * (`?page=images`).
 * `?page=images&step=used-for` opens the dialog on the last step for an OpenAI key added from Image Models, so making
 * images leads its Used for list. The providers are a live instance's, each with what a new key or sign-in would serve
 * and how it would bill as `providers.available` sends it. Nothing here ships; it sits outside the app's entry graph
 * and is served by `vite` from `ui/` at `/dev-cards/gallery-add-account.html`. `gallery-add-account.shoot.mjs` shoots
 * it. `theme=dark` applies the app's theme class.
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
import type { PurposeListRow } from "../src/gateway/modelPurposesApi";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { kindsOfGroup } from "../src/lib/provider-groups";
import AdminRouting from "../src/pages/admin/AdminRouting";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const pageName = params.get("page") === "images" ? "images" : "accounts";
const step = params.get("step");
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const PLAN = "in_your_plan";
const KEY = "pay_per_use";
const serve = (kinds: string[], phrase = KEY) => ({ serves: kinds, phrase });
const SIGN_IN_CHAT = ["chat", "image-description", "pdf-reading"];
const card = (description: string, linkText: string, extra: Record<string, unknown> = {}) => ({
  auth: "api_key",
  description,
  keyPlaceholder: "Paste your API key",
  keyHelp: { url: "https://example.invalid/keys", linkText, hint: "create a key, then paste it here." },
  ...extra,
});

/** `providers.available` on a live instance, trimmed to what the dialog reads. */
const AVAILABLE = [
  {
    id: "anthropic",
    label: "Anthropic",
    account: {
      termsNote: "Consumer terms apply to a Claude sign-in: Anthropic may use chats to improve its models unless you opt out.",
      billingNote: "A Claude Pro or Max sign-in uses your plan's usage limits, shared with Claude.",
    },
    links: {
      pricing: "https://www.anthropic.com/pricing",
      status: "https://status.anthropic.com/",
      docs: "https://docs.anthropic.com/",
      terms: "https://www.anthropic.com/legal/commercial-terms",
      dataUse: "https://privacy.anthropic.com/",
      subscriptionTerms: "https://www.anthropic.com/legal/consumer-terms",
    },
    newAccount: { key: serve(["chat", "web-search", "image-description", "pdf-reading"]), signIn: serve(SIGN_IN_CHAT, PLAN) },
  },
  {
    id: "openai-codex",
    label: "OpenAI Codex",
    newAccount: { key: serve(["chat"]), signIn: serve(["chat", "image-generation", "image-description", "pdf-reading"], PLAN) },
  },
  {
    id: "openai",
    label: "OpenAI",
    account: { termsNote: "API terms apply: OpenAI does not train on API data by default.", billingNote: "Billed per token against your OpenAI API credits." },
    links: {
      pricing: "https://openai.com/api/pricing/",
      docs: "https://platform.openai.com/docs",
      status: "https://status.openai.com/",
      keys: "https://platform.openai.com/api-keys",
      terms: "https://openai.com/policies/terms-of-use/",
      dataUse: "https://openai.com/enterprise-privacy/",
    },
    newAccount: {
      key: serve(["chat", "judgement", "web-search", "image-generation", "image-description", "pdf-reading", "transcription", "spoken-replies", "live-voice", "embedding"]),
    },
  },
  { id: "xai", label: "xAI", newAccount: { key: serve(["chat", "web-search", "image-generation", "image-description"]), signIn: serve(SIGN_IN_CHAT, PLAN) } },
  { id: "kimi", label: "Kimi Code", newAccount: { key: serve(["chat"], PLAN) } },
  { id: "moonshot", label: "Kimi API", newAccount: { key: serve(["chat", "web-search"]) } },
  { id: "cloud-ollama", label: "Ollama Cloud", newAccount: { key: serve(["chat", "web-search"], PLAN) } },
  { id: "openrouter", label: "OpenRouter", newAccount: { key: serve(["chat", "image-generation", "image-description", "pdf-reading"]) } },
  { id: "google", label: "Google", newAccount: { key: serve(["chat", "judgement", "web-search", "image-generation", "image-description", "video-description", "pdf-reading", "transcription", "spoken-replies", "embedding"]) } },
  { id: "zai", label: "Z.AI", newAccount: { key: serve(["chat", "image-description"]) } },
  { id: "fal", label: "fal", newAccount: { key: serve(["image-generation"]) } },
  { id: "typesafe", label: "TypeSafe", newAccount: { key: serve(["judgement"]) } },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    card: card("Natural voices for spoken replies and live calls, and Scribe transcription", "Create an ElevenLabs API key", { logo: "elevenlabs.svg" }),
    newAccount: { key: serve(["transcription", "spoken-replies", "live-voice"]) },
  },
  {
    id: "deepgram",
    label: "Deepgram",
    card: card("Fast transcription of voice notes and calls", "Create a Deepgram API key", { logo: "deepgram.svg" }),
    newAccount: { key: serve(["transcription", "live-voice"]) },
  },
  { id: "brave", label: "Brave Search", card: card("Independent web search with its own index", "Create a Brave Search API key", { logo: "brave.svg" }), newAccount: { key: serve(["web-search"]) } },
  { id: "exa", label: "Exa", card: card("Search built for agents, by meaning", "Create an Exa API key", { logo: "exa.svg" }), newAccount: { key: serve(["web-search"]) } },
  { id: "tavily", label: "Tavily", card: card("Web search and page extraction for agents", "Create a Tavily API key", { logo: "tavily.svg" }), newAccount: { key: serve(["web-search"]) } },
  { id: "perplexity", label: "Perplexity", card: card("Answers with sources from the live web", "Create a Perplexity API key"), newAccount: { key: serve(["chat", "web-search"]) } },
  { id: "mistral", label: "Mistral AI", card: card("Mistral's chat, OCR and embedding models", "Create a Mistral API key"), newAccount: { key: serve(["chat", "image-description", "pdf-reading", "embedding"]) } },
  { id: "voyage", label: "Voyage AI", card: card("Embedding models that turn text into vectors for searching by meaning", "Create a Voyage API key"), newAccount: { key: serve(["embedding"]) } },
  {
    id: "cliproxy",
    label: "CLIProxyAPI",
    card: {
      auth: "api_key",
      description: "Connect your own CLIProxyAPI router with its address and client key",
      keyPlaceholder: "CLIProxyAPI client key",
      logo: "cliproxy.png",
      baseUrlField: { label: "Router address", placeholder: "https://router.example.com", hint: "Your CLIProxyAPI router URL (with or without /v1)." },
    },
    newAccount: { key: serve(["chat", "image-generation"]) },
  },
  { id: "custom", label: "Custom", newAccount: { key: serve(["chat", "image-generation"]) } },
];

/** Two accounts already on the page, so the chooser can say ChatGPT is connected. */
const ACCOUNTS = [
  {
    id: "openai-codex:plus",
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    providerSwitchedOff: false,
    routable: true,
    accountKind: "subscription",
    accountPlan: true,
    account: { provider: "openai-codex", profileSource: "oauth", email: "frank@example.com", planLabel: "ChatGPT Plus", fetchedAt: Date.now() },
  },
  { id: "openai:default", provider: "openai", source: "profile", type: "api_key", preview: "sk-proj-…f3Qa", providerSwitchedOff: false, routable: true, accountKind: "api" },
];

/** The OpenAI key's uses, as the last step reads them: what can bill is held until Done. */
const USED_FOR = {
  ok: true,
  profileId: "openai:default",
  stepOpen: true,
  rows: [
    ["chat", "not_routable"],
    ["judgement", "not_routable"],
    ["web-search", "not_routable"],
    ["image-generation", "routable"],
    ["transcription", "routable"],
    ["spoken-replies", "routable"],
    ["embedding", "routable"],
  ].map(([kind, proposed]) => ({
    kind,
    place: "not_routable",
    routable: false,
    phrase: KEY,
    canBill: true,
    proposed,
    ...(proposed === "routable" ? { held: true } : {}),
  })),
};

const row = (r: Partial<PurposeListRow> & Pick<PurposeListRow, "key" | "provider" | "name">): PurposeListRow => ({
  usable: true,
  placed: false,
  decidedBy: "nothing",
  ...r,
});
const IMAGE_LISTS = {
  routable: [
    row({ key: "openai-codex/gpt-image-2", provider: "openai-codex", id: "gpt-image-2", name: "gpt-image-2", label: "ChatGPT", accountKind: "subscription", billing: PLAN }),
    row({ key: "xai/grok-image", provider: "xai", id: "grok-image", name: "Grok image", accountKind: "api", billing: KEY, usable: false, reason: "not-connected" }),
  ],
  notRoutable: [row({ key: "openai/gpt-image-1", provider: "openai", id: "gpt-image-1", name: "gpt-image-1", label: "OpenAI API key", accountKind: "api", billing: KEY, decidedBy: "account" })],
  customised: false,
};

function answer(method: string): unknown | undefined {
  switch (method) {
    case "providers.available":
      return { providers: AVAILABLE };
    case "onboard.status":
      return { providers: ACCOUNTS, accountOrder: {} };
    case "config.get":
      return { hash: "h", config: {} };
    case "onboard.oauth.start":
      return { authUrl: "https://claude.example.invalid/oauth/authorize", sessionId: "gallery", flowType: "code" };
    case "providers.usedFor":
      return USED_FOR;
    case "models.purposes":
      return { revision: 1, purposes: { "image-generation": { providers: [], lists: IMAGE_LISTS } } };
    default:
      return undefined;
  }
}

// The shell's fake gateway answers the rest (the projects the connect step's scope reads among them).
const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  const own = answer(method);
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
      500,
    );
    return () => window.clearTimeout(id);
  }, []);
  if (pageName === "images") {
    return (
      <div data-gallery-page="images" className="h-[100dvh] bg-background text-foreground">
        <AdminRouting />
        {step === "used-for" ? (
          <AddAccountDialog
            open
            opensOn={{ step: "used-for", profileId: "openai:default", accountName: "OpenAI" }}
            onClose={() => {}}
            firstKinds={["image-generation", ...kindsOfGroup("images").filter((kind) => kind !== "image-generation")]}
          />
        ) : null}
      </div>
    );
  }
  return (
    <div className="min-h-screen bg-background text-foreground">
      <div data-gallery-page="accounts" style={{ maxWidth: 760, margin: "0 auto", padding: "24px 16px" }}>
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
      <MemoryRouter initialEntries={[pageName === "images" ? "/admin/routing/other/images" : "/admin/accounts"]}>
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
