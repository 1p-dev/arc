/**
 * Admin > Harnesses over a fake gateway: a harness's own list of accounts (the operator adds, takes out and orders it),
 * its option at a limit, its model and its sessions. The real page renders; the gateway answers what it reads
 * (`harnesses.pool.get`, `routing.get`, `models.list`, `onboard.status`) and records what it writes (`routing.set`,
 * `cooldowns.clear`, `harnesses.pool.add`, `.remove`, `.order`), shaped like the runtime's
 * (runtime/src/gateway/harness-pool/view.ts, edits.ts). The fake refuses what the runtime refuses: an add of an
 * account that bills with no phrase is `needs_yes`, one naming another phrase than the account's is `changed`.
 *
 * `?harness=claude|codex|opencode` (the tab), `&state=` full (two accounts of the family, one cooling, accounts to
 * add), mixed (a family account, a billing key with its yes, one held for its OK, one the harness's models do not
 * come from, one turned off, one signed out), wait (the option Wait), waiting (every account cooling, two sessions
 * waiting), empty (no rule, no accounts to run on, accounts to add), loading, error; `&theme=dark`;
 * `&view=card` draws the chat card an agent raises to add an account that bills (`&phrase=plan_can_cost_extra`,
 * `&position=1`). `window.__writes` lists the writes, for the shooter. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-admin-harnesses.html`; `gallery-admin-harnesses.shoot.mjs` shoots it on a runner. Nothing here
 * ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import { SystemNoticeCard } from "../src/components/assistant-ui/thread/cards";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DevModeProvider } from "../src/contexts/DevModeContext";
import { DevelopmentModeProvider } from "../src/contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import type { HarnessPoolAddable, HarnessPoolListEntry, HarnessPoolView } from "../src/gateway/harnessPool";
import type { RoutingRule, RoutingTable } from "../src/gateway/routing";
import { agentsMonitor } from "../src/monitors/instances";
import AdminHarnesses from "../src/pages/admin/AdminHarnesses";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const harness = params.get("harness") ?? "claude";
const state = params.get("state") ?? "full";
const viewName = params.get("view") ?? "page";
// `&refuse=order|add|remove` makes the fake refuse that write, as the runtime does when the list moved under the page.
const refuse = params.get("refuse");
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

// Per harness: the provider its accounts are of, and the model its rule names.
const PROFILES = {
  claude: { provider: "anthropic", model: "anthropic/claude-opus-5[high]" },
  codex: { provider: "openai-codex", model: "openai-codex/gpt-5-codex" },
  gemini: { provider: "google", model: "google/gemini-3.5-pro" },
} as const;
type Profile = (typeof PROFILES)[keyof typeof PROFILES];
const profile: Profile = PROFILES[harness as keyof typeof PROFILES] ?? PROFILES.claude;

type Phrase = "in_your_plan" | "pay_per_use" | "plan_can_cost_extra";
/** Every account connected on Accounts, whether or not this harness lists it. */
type Connected = {
  profileId: string;
  provider: string;
  label: string;
  email?: string;
  planLabel?: string;
  phrase: Phrase;
  family?: true;
  served?: boolean;
  state?: HarnessPoolListEntry["state"];
  restingUntil?: number;
  reason?: string;
  routerAccount?: HarnessPoolListEntry["routerAccount"];
};
const own = profile.provider;
const FAMILY_PLAN: Connected[] =
  own === "anthropic"
    ? [
        { profileId: "anthropic:work", provider: own, label: "work@example.com", phrase: "in_your_plan", family: true },
        {
          profileId: "anthropic:spare",
          provider: own,
          label: "Spare team seat",
          phrase: "in_your_plan",
          family: true,
          state: "cooling",
          restingUntil: START + 2 * HOUR + 44 * MINUTE,
          reason: "weekly-limit",
        },
      ]
    : [
        { profileId: "openai-codex:main", provider: own, label: "ChatGPT Pro", phrase: "in_your_plan", family: true },
        {
          profileId: "openai-codex:backup",
          provider: own,
          label: "Backup seat",
          phrase: "in_your_plan",
          family: true,
          state: "cooling",
          restingUntil: START + 48 * MINUTE,
          reason: "5h-limit",
        },
      ];
const OTHERS: Connected[] = [
  { profileId: `${own}:team-key`, provider: own, label: "Team API key", phrase: "pay_per_use" },
  { profileId: "openai:key", provider: "openai", label: "OpenAI API key", phrase: "pay_per_use" },
  { profileId: "gemini:personal", provider: "gemini", label: "Personal Gemini", phrase: "in_your_plan" },
];
const MIXED: Connected[] = [
  FAMILY_PLAN[0],
  { profileId: `${own}:work-key`, provider: own, label: "Work API key", phrase: "pay_per_use" },
  { profileId: `${own}:held-key`, provider: own, label: "Held API key", phrase: "pay_per_use", state: "needs-ok" },
  { profileId: "openai:key", provider: "openai", label: "OpenAI API key", phrase: "pay_per_use" },
  { profileId: `${own}:old-seat`, provider: own, label: "Old team seat", phrase: "in_your_plan", family: true, state: "parked" },
  { profileId: `${own}:lapsed`, provider: own, label: "Lapsed seat", phrase: "in_your_plan", family: true, state: "signed-out" },
];

const ROUTER_CONNECTED: Connected[] =
  harness === "claude"
    ? [
        { profileId: "anthropic:work", provider: "anthropic", label: "Work Claude", email: "work@example.com", planLabel: "Claude Max", phrase: "in_your_plan", family: true, served: true },
        {
          profileId: "cliproxy:a1",
          provider: "cliproxy",
          label: "Frank",
          email: "frank@example.com",
          phrase: "in_your_plan",
          family: true,
          served: true,
          routerAccount: { prefix: "a1", type: "claude", plan: "max", email: "frank@example.com", routerLabel: "CLIProxyAPI" },
        },
        {
          profileId: "cliproxy:a3",
          provider: "cliproxy",
          label: "Backup Claude",
          email: "backup@example.com",
          phrase: "in_your_plan",
          served: true,
          state: "cooling",
          restingUntil: START + 2 * HOUR + 15 * MINUTE,
          reason: "5h-limit",
          routerAccount: { prefix: "a3", type: "claude", plan: "pro", email: "backup@example.com", routerLabel: "CLIProxyAPI" },
        },
        {
          profileId: "cliproxy:a4",
          provider: "cliproxy",
          label: "Paused Claude",
          email: "paused@example.com",
          phrase: "in_your_plan",
          served: false,
          routerAccount: { prefix: "a4", type: "claude", email: "paused@example.com", routerLabel: "CLIProxyAPI", disabledInRouter: true },
        },
        {
          profileId: "cliproxy:a5",
          provider: "cliproxy",
          label: "Empty Claude",
          phrase: "in_your_plan",
          served: false,
          routerAccount: { prefix: "a5", type: "claude", routerLabel: "CLIProxyAPI", notServing: true },
        },
        {
          profileId: "cliproxy:a7",
          provider: "cliproxy",
          label: "Claude Team",
          email: "team@example.com",
          phrase: "in_your_plan",
          served: true,
          routerAccount: { prefix: "a7", type: "claude", plan: "max", email: "team@example.com", routerLabel: "CLIProxyAPI" },
        },
        {
          profileId: "cliproxy:a6",
          provider: "cliproxy",
          label: "SENT",
          email: "sent@example.com",
          phrase: "in_your_plan",
          served: false,
          routerAccount: { prefix: "a6", type: "codex", plan: "plus", email: "sent@example.com", routerLabel: "CLIProxyAPI" },
        },
        {
          profileId: "cliproxy:a2",
          provider: "cliproxy",
          label: "D1",
          email: "d1@example.com",
          phrase: "in_your_plan",
          served: false,
          routerAccount: { prefix: "a2", type: "antigravity", plan: "Ultra", email: "d1@example.com", routerLabel: "CLIProxyAPI" },
        },
        {
          profileId: "cliproxy:a9",
          provider: "cliproxy",
          label: "Claude API key",
          phrase: "pay_per_use",
          served: true,
          routerAccount: { prefix: "a9", type: "claude", routerLabel: "CLIProxyAPI" },
        },
      ]
    : harness === "codex"
      ? [
          { profileId: "openai-codex:main", provider: "openai-codex", label: "SENT", email: "sent-direct@example.com", planLabel: "ChatGPT Pro", phrase: "in_your_plan", family: true, served: true },
          {
            profileId: "cliproxy:a6",
            provider: "cliproxy",
            label: "SENT Router",
            email: "sent@example.com",
            phrase: "in_your_plan",
            family: true,
            served: true,
            routerAccount: { prefix: "a6", type: "codex", plan: "plus", email: "sent@example.com", routerLabel: "CLIProxyAPI" },
          },
          {
            profileId: "cliproxy:a8",
            provider: "cliproxy",
            label: "Codex Spare",
            email: "codex-spare@example.com",
            phrase: "in_your_plan",
            served: true,
            routerAccount: { prefix: "a8", type: "codex", plan: "pro", email: "codex-spare@example.com", routerLabel: "CLIProxyAPI" },
          },
          {
            profileId: "cliproxy:a1",
            provider: "cliproxy",
            label: "Frank",
            email: "frank@example.com",
            phrase: "in_your_plan",
            served: false,
            routerAccount: { prefix: "a1", type: "claude", plan: "max", email: "frank@example.com", routerLabel: "CLIProxyAPI" },
          },
          {
            profileId: "cliproxy:a2",
            provider: "cliproxy",
            label: "D1",
            email: "d1@example.com",
            phrase: "in_your_plan",
            served: false,
            routerAccount: { prefix: "a2", type: "antigravity", plan: "Ultra", email: "d1@example.com", routerLabel: "CLIProxyAPI" },
          },
        ]
      : [
          { profileId: "google:default", provider: "google", label: "Google API key", phrase: "pay_per_use", served: true },
          {
            profileId: "cliproxy:a10",
            provider: "cliproxy",
            label: "Gemini Workspace",
            email: "gemini@example.com",
            phrase: "in_your_plan",
            served: true,
            routerAccount: { prefix: "a10", type: "gemini", email: "gemini@example.com", routerLabel: "CLIProxyAPI" },
          },
          {
            profileId: "cliproxy:a2",
            provider: "cliproxy",
            label: "D1",
            email: "d1@example.com",
            phrase: "in_your_plan",
            served: false,
            routerAccount: { prefix: "a2", type: "antigravity", plan: "Ultra", email: "d1@example.com", routerLabel: "CLIProxyAPI" },
          },
          {
            profileId: "cliproxy:a1",
            provider: "cliproxy",
            label: "Frank",
            email: "frank@example.com",
            phrase: "in_your_plan",
            served: false,
            routerAccount: { prefix: "a1", type: "claude", plan: "max", email: "frank@example.com", routerLabel: "CLIProxyAPI" },
          },
          {
            profileId: "cliproxy:a6",
            provider: "cliproxy",
            label: "SENT",
            email: "sent@example.com",
            phrase: "in_your_plan",
            served: false,
            routerAccount: { prefix: "a6", type: "codex", plan: "plus", email: "sent@example.com", routerLabel: "CLIProxyAPI" },
          },
        ];

const connected: Connected[] =
  state === "router"
    ? ROUTER_CONNECTED
    : state === "mixed"
      ? [...MIXED, ...OTHERS.filter((one) => !MIXED.some((m) => m.profileId === one.profileId))]
      : [...FAMILY_PLAN, ...OTHERS];
// The ids the harness lists, in its try order; the rest are what Add offers.
let listIds: string[] =
  state === "empty"
    ? []
    : state === "router"
      ? harness === "claude"
        ? ["anthropic:work", "cliproxy:a1", "cliproxy:a3", "cliproxy:a4", "cliproxy:a5"]
        : harness === "codex"
          ? ["openai-codex:main", "cliproxy:a6"]
          : ["google:default"]
      : state === "mixed"
        ? MIXED.map((one) => one.profileId)
        : FAMILY_PLAN.map((one) => one.profileId);
if (state === "waiting") {
  for (const one of FAMILY_PLAN) {
    one.state = "cooling";
    one.restingUntil = one.restingUntil ?? START + 25 * MINUTE;
    one.reason = one.reason ?? "5h-limit";
  }
}
// What the runtime keeps with an account that bills the operator said yes to.
const yes = new Map<string, { at: number; via: "page" | "card"; phrase: Phrase }>(
  state === "mixed" ? [[`${own}:work-key`, { at: START - 26 * HOUR, via: "page", phrase: "pay_per_use" }]] : [],
);
const accountOf = (profileId: string) => connected.find((one) => one.profileId === profileId);
const canBill = (phrase: Phrase) => phrase !== "in_your_plan";

function entry(one: Connected): HarnessPoolListEntry {
  const held = yes.get(one.profileId);
  return {
    profileId: one.profileId,
    provider: one.provider,
    label: one.label,
    ...(one.email ? { email: one.email } : {}),
    ...(one.planLabel ? { planLabel: one.planLabel } : {}),
    phrase: one.phrase,
    canBill: canBill(one.phrase),
    family: one.family === true,
    ...(held ? { yes: held } : {}),
    ...(one.state === "needs-ok" ? { needsOk: true as const } : {}),
    served: one.served ?? one.provider === own,
    state: one.state ?? "ready",
    ...(one.restingUntil ? { restingUntil: one.restingUntil } : {}),
    ...(one.reason ? { reason: one.reason } : {}),
    ...(one.routerAccount ? { routerAccount: one.routerAccount } : {}),
  };
}
const addableOf = (one: Connected): HarnessPoolAddable => ({
  profileId: one.profileId,
  provider: one.provider,
  label: one.label,
  ...(one.email ? { email: one.email } : {}),
  ...(one.planLabel ? { planLabel: one.planLabel } : {}),
  phrase: one.phrase,
  canBill: canBill(one.phrase),
  served: one.served ?? one.provider === own,
  ...(canBill(one.phrase) ? { fingerprint: "key:0123456789abcdef" } : {}),
  ...(one.routerAccount ? { routerAccount: one.routerAccount } : {}),
});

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

const first = listIds[0] ?? "";
const second = listIds[1] ?? "";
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

// Reporting to the harness's maker (A-1125-41a): both off unless the operator turns one on (`reporting=on` starts it on).
const choices: { reporting?: "on" | "off"; connectors?: "on" | "off" } = params.get("reporting") === "on" ? { reporting: "on" } : {};
const setting = (choice: "on" | "off" | undefined) => ({ on: choice === "on", source: choice ? ("chosen" as const) : ("default" as const), ...(choice ? { choice } : {}) });
function settingsOf(): HarnessPoolView["settings"] {
  if (harness === "gemini") {
    return {
      maker: "Google",
      reporting: {
        ...setting(choices.reporting),
        switches: "telemetry.enabled = false in settings.json",
        sources: ["https://geminicli.com/docs/"],
      },
    };
  }
  if (harness === "opencode") return { maker: "OpenCode", noReporting: "OpenCode sends no usage reports of its own." };
  if (harness === "codex") {
    return {
      maker: "OpenAI",
      reporting: {
        ...setting(choices.reporting),
        switches: "[analytics] enabled = false and [feedback] enabled = false in config.toml",
        alsoStops: "Also stops its /feedback command.",
        sources: ["https://learn.chatgpt.com/docs/config-file/config-reference"],
      },
    };
  }
  return {
    maker: "Anthropic",
    reporting: {
      ...setting(choices.reporting),
      switches:
        "DISABLE_TELEMETRY=1, DISABLE_ERROR_REPORTING=1, DISABLE_FEEDBACK_COMMAND=1, CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1, DO_NOT_TRACK=1",
      alsoStops:
        "Also stops its auto-update and release notes, the /feedback, /bug and /share commands, the session survey, and its feature flags (Remote Control, /restart, /import).",
      note: "Its error reports go out only on a direct Pro, Max or Ultra sign-in.",
      sources: ["https://code.claude.com/docs/en/data-usage"],
    },
    connectors: {
      ...setting(choices.connectors),
      service: "claude.ai",
      switches: "ENABLE_CLAUDEAI_MCP_SERVERS=false",
      doc: "https://code.claude.com/docs/en/env-vars",
    },
  };
}

function view(): HarnessPoolView {
  const found = (table.rules ?? []).find((r) => r.when.some((w) => w.provider === "scope" && w.value === `harness:${harness}`)) ?? null;
  const listed = listIds.flatMap((id) => accountOf(id) ?? []);
  return {
    harness,
    scope: `harness:${harness}`,
    rule: found,
    onLimit: found?.onLimit ?? "fallover",
    list: listed.map(entry),
    addable: connected.filter((one) => !listIds.includes(one.profileId)).map(addableOf),
    pools:
      listed.some((one) => one.provider === own)
        ? [
            {
              provider: own,
              accounts: listed
                .filter((one) => one.provider === own && one.state !== "parked" && one.state !== "signed-out" && one.state !== "needs-ok")
                .map((one) => ({
                  profileId: one.profileId,
                  label: one.label,
                  canBill: canBill(one.phrase),
                  ...(one.restingUntil ? { restingUntil: one.restingUntil, reason: one.reason } : {}),
                })),
            },
          ]
        : [],
    sessions: SESSIONS,
    settings: settingsOf(),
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
  model("google", "gemini-3.5-pro", "Gemini 3.5 Pro"),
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
      const one = accountOf(String(p.profileId));
      if (one) {
        delete one.restingUntil;
        delete one.reason;
        if (one.state === "cooling") delete one.state;
      }
      for (const listener of listeners) listener({ type: "clear" });
      return ok({});
    }
    if (method === "harnesses.pool.add" || method === "harnesses.pool.remove" || method === "harnesses.pool.order") {
      writes.push({ method, params: p });
      const refused = (code: string, message: string, phrase?: Phrase) => ({
        ok: false,
        payload: { code, ...(phrase ? { phrase } : {}) },
        error: { code: "INVALID_REQUEST", message },
      });
      if (refuse && method.endsWith(`.${refuse}`)) return refused("invalid", "Not in the list: anthropic:gone. The order names accounts already in it.");
      const listedNow = () => ({ ok: true, harness, changed: true, list: listIds.map((id) => accountOf(id)).filter(Boolean).map((one) => ({ profileId: one.profileId, provider: one.provider, phrase: one.phrase, canBill: canBill(one.phrase), family: one.family === true })) });
      if (method === "harnesses.pool.order") {
        const order = (p.order as string[]) ?? [];
        const unknown = order.filter((id) => !listIds.includes(id));
        if (unknown.length > 0) return refused("invalid", `Not in the list: ${unknown.join(", ")}.`);
        listIds = [...order, ...listIds.filter((id) => !order.includes(id))];
        return ok(listedNow());
      }
      const one = accountOf(String(p.profileId));
      if (!one) return refused("unknown_account", `There is no account ${String(p.profileId)}.`);
      if (method === "harnesses.pool.remove") {
        listIds = listIds.filter((id) => id !== one.profileId);
        return ok(listedNow());
      }
      // The page's own add is the operator's yes, for how the account billed when the page showed it.
      if (p.phrase && p.phrase !== one.phrase) return refused("changed", `${one.label} bills another way than when this was asked. Ask again.`, one.phrase);
      if (canBill(one.phrase)) {
        yes.set(one.profileId, { at: Date.now(), via: "page", phrase: one.phrase });
        if (one.state === "needs-ok") delete one.state;
      }
      const at = typeof p.position === "number" ? p.position : listIds.includes(one.profileId) ? listIds.indexOf(one.profileId) : listIds.length;
      const rest = listIds.filter((id) => id !== one.profileId);
      listIds = [...rest.slice(0, Math.max(0, Math.min(rest.length, at))), one.profileId, ...rest.slice(Math.max(0, Math.min(rest.length, at)))];
      return ok(listedNow());
    }
    if (method === "harnesses.settings.set") {
      writes.push({ method, params: p });
      const key = p.setting === "connectors" ? "connectors" : "reporting";
      if (p.value === "default") delete choices[key];
      else choices[key] = p.value === "on" ? "on" : "off";
      return ok({ ok: true });
    }
    if (method === "models.list") return ok({ models: MODELS });
    if (method === "onboard.status") return ok({ providers: PROVIDERS });
    if (method === "agents.list") return ok({ defaultId: "eira", mainKey: "main", agents: [] });
    return ok({});
  },
};
agentsMonitor.start(gateway as never);

/** The chat card an agent raises to add an account that bills (`harness_pools` add), as a thread draws it. */
function HarnessPoolCard() {
  const phrase = params.get("phrase") ?? "pay_per_use";
  const position = params.get("position");
  const question =
    "Helper asks to add the account Work API key, which bills per use, to Claude Code's accounts, so that Claude Code uses it by itself in the list's order";
  return (
    <div data-gallery-page="harness-pool-card" className="mx-auto w-full max-w-[44rem] space-y-3 p-4">
      <SystemNoticeCard
        system={{
          type: "permission-request",
          severity: "info",
          data: {
            source: "permission-request",
            event: "requested",
            requestId: "req-harness-pool",
            requesterId: "helper",
            requesterName: "Helper",
            targetId: "helper",
            targetName: "Helper",
            question,
            asked: "add the account Work API key to Claude Code's accounts",
            change: {
              kind: "harness-pool",
              harness: "claude",
              harnessLabel: "Claude Code",
              profileId: "anthropic:work-key",
              provider: "anthropic",
              label: "Work API key",
              phrase,
              ...(position ? { position: Number(position) } : {}),
            },
            reason: "You asked for Claude Code to use the work key when the plan runs out",
            expiresAtMs: Date.now() + 30 * 60 * 1000,
          },
        }}
        text={`${question}. The operator answers on the card.`}
      />
    </div>
  );
}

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
                    {viewName === "card" ? (
                      <div className="min-h-[100dvh] bg-background text-foreground">
                        <HarnessPoolCard />
                      </div>
                    ) : (
                      <div data-gallery-page="harnesses" data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                        <AdminHarnesses />
                      </div>
                    )}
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
