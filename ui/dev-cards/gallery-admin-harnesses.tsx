/**
 * Admin > Harnesses over a fake gateway: a harness's pool of accounts with one cooling, its option at a limit, its
 * model and its sessions. The real page renders; the gateway answers what it reads (`harnesses.pool.get`,
 * `routing.get`, `models.list`, `onboard.status`) and records what it writes (`routing.set`, `cooldowns.clear`), shaped
 * like the runtime's (runtime/src/gateway/harness-pool/view.ts).
 *
 * `?harness=claude|codex|opencode` (the tab), `&state=` full (two accounts, one cooling, the option Switch account),
 * wait (the option Wait), waiting (every account cooling, two sessions waiting), empty (no rule, no accounts, no
 * sessions), loading, error; `&theme=dark`. `window.__writes` lists the writes, for the shooter. Served by `vite` from
 * `ui/` at `/dev-cards/gallery-admin-harnesses.html`; `gallery-admin-harnesses.shoot.mjs` shoots it on a runner.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DevModeProvider } from "../src/contexts/DevModeContext";
import { DevelopmentModeProvider } from "../src/contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import type { HarnessPoolView } from "../src/gateway/harnessPool";
import type { RoutingRule, RoutingTable } from "../src/gateway/routing";
import { agentsMonitor } from "../src/monitors/instances";
import AdminHarnesses from "../src/pages/admin/AdminHarnesses";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const harness = params.get("harness") ?? "claude";
const state = params.get("state") ?? "full";
document.documentElement.classList.toggle("dark", theme === "dark");
try {
  localStorage.setItem("aa-theme", theme);
  localStorage.setItem(
    "oc:gateway",
    JSON.stringify({ url: "wss://mai.example.net/ws", sidecarUrl: "https://mai.example.net", sessionKey: "team-agent-main", language: "English" }),
  );
} catch {
  /* a private window: the page falls back to its defaults */
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.now();

// Per harness: the provider its accounts are of, the accounts, and the model its rule names.
const PROFILES = {
  claude: {
    provider: "anthropic",
    model: "anthropic/claude-opus-5[high]",
    accounts: [
      { profileId: "anthropic:work", label: "work@example.com", canBill: false },
      { profileId: "anthropic:spare", label: "Spare team seat", canBill: false, restingUntil: START + 2 * HOUR + 44 * MINUTE, reason: "weekly-limit" },
    ],
  },
  codex: {
    provider: "openai-codex",
    model: "openai-codex/gpt-5-codex",
    accounts: [
      { profileId: "openai-codex:main", label: "ChatGPT Pro", canBill: false },
      { profileId: "openai-codex:backup", label: "Backup key", canBill: true, restingUntil: START + 48 * MINUTE, reason: "5h-limit" },
    ],
  },
} as const;
type Profile = (typeof PROFILES)[keyof typeof PROFILES];
const profile: Profile = PROFILES[harness as keyof typeof PROFILES] ?? PROFILES.claude;

type Account = { profileId: string; label?: string; canBill: boolean; restingUntil?: number; reason?: string };
let accounts: Account[] = state === "empty" ? [] : profile.accounts.map((account) => ({ ...account }));
if (state === "waiting") {
  accounts = accounts.map((account) => ({ ...account, restingUntil: account.restingUntil ?? START + 25 * MINUTE, reason: account.reason ?? "5h-limit" }));
}

const rule = (onLimit?: "wait" | "fallover"): RoutingRule => ({
  id: `harness-${harness}`,
  enabled: true,
  when: [{ provider: "scope", value: `harness:${harness}` }],
  use: { models: [profile.model] },
  ...(onLimit ? { onLimit } : {}),
});
let table: RoutingTable = {
  rules: state === "empty" ? [] : [rule(state === "wait" ? "wait" : undefined)],
};

const first = accounts[0]?.profileId ?? "";
const second = accounts[1]?.profileId ?? "";
const session = (key: string, label: string | undefined, patch: Record<string, unknown>) => ({
  sessionKey: `agent:${harness}:acp:${key}`,
  label,
  state: "idle",
  mode: "persistent",
  liveTurn: false,
  lastActivityAt: START - 12 * MINUTE,
  accounts: first ? [{ provider: profile.provider, profileId: first }] : [],
  ...patch,
});
const SESSIONS =
  state === "empty"
    ? []
    : state === "waiting"
      ? [
          session("0a1", "Write the billing migration", {
            lastActivityAt: START - 3 * MINUTE,
            waiting: { until: START + 25 * MINUTE, since: START - 3 * MINUTE, reason: "all-accounts-resting" },
          }),
          session("0b2", "Review the checkout PR", {
            accounts: second ? [{ provider: profile.provider, profileId: second }] : [],
            lastActivityAt: START - 9 * MINUTE,
            waiting: { until: START + 25 * MINUTE, since: START - 9 * MINUTE, reason: "all-accounts-resting" },
          }),
          session("0c3", undefined, { lastActivityAt: START - 2 * HOUR }),
        ]
      : [
          session("0a1", "Fix the login redirect bug", { state: "running", liveTurn: true, lastActivityAt: START - 40_000 }),
          session("0b2", "Add retry to the webhook sender", { lastActivityAt: START - 12 * MINUTE }),
          session("0c3", undefined, { accounts: [], lastActivityAt: START - 3 * HOUR }),
          session("0d4", "Tidy the settings tests", { state: "running", liveTurn: false, lastActivityAt: START - 5 * HOUR }),
        ];

function view(): HarnessPoolView {
  const found = (table.rules ?? []).find((r) => r.when.some((w) => w.provider === "scope" && w.value === `harness:${harness}`)) ?? null;
  return {
    harness,
    scope: `harness:${harness}`,
    rule: found,
    onLimit: found?.onLimit ?? "fallover",
    pools: accounts.length > 0 ? [{ provider: profile.provider, accounts }] : [],
    sessions: SESSIONS,
    now: Date.now(),
  };
}

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;
const ok = (payload: unknown) => ({ ok: true, payload });
const never = new Promise<never>(() => {});

// Invented models in the shapes the routing list reads (see gallery-routable-3).
const BAR = { levels: ["low", "medium", "high"], native: "medium", default: "medium" };
const model = (provider: string, id: string, name: string) => ({
  provider,
  id,
  name,
  contextWindow: 400_000,
  reasoning: true,
  capabilities: { agentic: "native" },
  effort: BAR,
  connected: true,
  billing: "in_your_plan",
});
const MODELS = [
  model("anthropic", "claude-opus-5", "Claude Opus"),
  model("anthropic", "claude-sonnet-5", "Claude Sonnet"),
  model("openai-codex", "gpt-5-codex", "GPT-5 Codex"),
];
const PLAN = { perToken: false, plan: true };
const PROVIDERS = [
  { id: "anthropic:work", provider: "anthropic", source: "profile", type: "oauth", catalogueBilling: PLAN, routable: true },
  { id: "openai-codex:main", provider: "openai-codex", source: "profile", type: "oauth", catalogueBilling: PLAN, routable: true },
];

const listeners = new Set<(payload: unknown) => void>();
const gateway = {
  status: "connected",
  error: null as string | null,
  serverInfo: { version: "4.0.31", host: "mai", connId: "conn-1" },
  features: { methods: [], events: [] },
  snapshot: null,
  on: (event: string, handler: (payload: unknown) => void) => {
    if (event === "cooldowns.changed") listeners.add(handler);
    return () => listeners.delete(handler);
  },
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "harnesses.pool.get") {
      if (state === "loading") return never;
      if (state === "error") return { ok: false, error: { code: "UNAVAILABLE", message: "The runtime could not read the pool." } };
      return ok(view());
    }
    if (method === "routing.get") return ok({ table, unavailable: [], diagnostics: [], defaultRules: [], notRoutableModels: [], allowedModels: [] });
    if (method === "routing.set") {
      writes.push({ method, params: p });
      table = p.table as RoutingTable;
      return ok({ diagnostics: [] });
    }
    if (method === "cooldowns.clear") {
      writes.push({ method, params: p });
      accounts = accounts.map((account) => {
        if (account.profileId !== p.profileId) return account;
        const { restingUntil: _until, reason: _reason, ...ready } = account;
        return ready;
      });
      for (const listener of listeners) listener({ type: "clear" });
      return ok({});
    }
    if (method === "models.list") return ok({ models: MODELS });
    if (method === "onboard.status") return ok({ providers: PROVIDERS });
    if (method === "agents.list") return ok({ defaultId: "eira", mainKey: "main", agents: [] });
    return ok({});
  },
};
agentsMonitor.start(gateway as never);

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // A load shows its skeleton after 300 ms.
    const wait = state === "loading" ? 1200 : 800;
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), wait);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <ThemeProvider attribute="class" defaultTheme={theme} storageKey="aa-theme">
      <GatewayContext.Provider value={gateway as never}>
        <DevModeProvider>
          <DevelopmentModeProvider>
            <SiteAssistProvider>
              <TooltipProvider>
                <HeaderSearchProvider>
                  <MemoryRouter initialEntries={[harness === "claude" ? "/admin/harnesses" : `/admin/harnesses/${harness}`]}>
                    <div data-gallery-page="harnesses" data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                      <AdminHarnesses />
                    </div>
                    <Toaster />
                  </MemoryRouter>
                </HeaderSearchProvider>
              </TooltipProvider>
            </SiteAssistProvider>
          </DevelopmentModeProvider>
        </DevModeProvider>
      </GatewayContext.Provider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
