/**
 * Real AdminHarnesses page rendered over a fake gateway for real-browser verification
 * (desktop 1280x800 and phone 390x844 coarse pointer, light and dark themes).
 *
 * Query params:
 * - `route`: `/admin/harnesses` | `/admin/harnesses?tab=harnesses` | `/admin/harnesses?tab=machines` | `/admin/harnesses/claude`
 * - `mode`: `fallback` (overview RPC not landed yet -> shows quiet "Not available yet") | `full` (overview RPC live)
 * - `theme`: `light` | `dark`
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Link, MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, Layers } from "lucide-react";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import { ComposerActionTooltip } from "../src/components/chat/ComposerActionTooltip";
import { HarnessPoolChip } from "../src/components/pools/HarnessPoolChip";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { DevModeProvider } from "../src/contexts/DevModeContext";
import { DevelopmentModeProvider } from "../src/contexts/DevelopmentModeContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import {
  HarnessManagerSourceProvider,
  type HarnessManagerDataSource,
  type HarnessesOverviewResponse,
  type HarnessesQuotaResponse,
  type HarnessesSignInsListResponse,
  type MachinesListResponse,
} from "../src/gateway/harnessManager";
import type { HarnessPoolView } from "../src/gateway/harnessPool";
import { GatewayContext } from "../src/gateway/store";
import AdminHarnesses from "../src/pages/admin/AdminHarnesses";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const route = params.get("route") ?? "/admin/harnesses";
const mode = params.get("mode") === "fallback" ? "fallback" : "full";
const viewMode = params.get("view") ?? "admin";

document.documentElement.classList.toggle("dark", theme === "dark");
try {
  localStorage.setItem("aa-theme", theme);
} catch {
  /* ignore */
}

const NOW = Date.UTC(2026, 11, 14, 21, 30, 0);

const POOLS = [
  {
    id: "default",
    name: "Claude Code Pool",
    isDefault: true,
    accountOrder: ["anthropic:work", "anthropic:spare"],
    strategy: { kind: "inherit" },
    accountCount: 2,
    readyCount: 2,
  },
  {
    id: "codex-pool",
    name: "Codex Pool",
    isDefault: false,
    accountOrder: ["openai-codex:main"],
    strategy: { kind: "inherit" },
    accountCount: 1,
    readyCount: 1,
  },
  {
    id: "team-b",
    name: "Team B Pool",
    isDefault: false,
    accountOrder: ["anthropic:team-b"],
    strategy: { kind: "inherit" },
    accountCount: 1,
    readyCount: 1,
  },
];

const CLAUDE_VIEW: HarnessPoolView = {
  harness: "claude",
  scope: "harness:claude",
  transportMode: "endpoint-routed",
  poolId: "default",
  poolName: "Claude Code Pool",
  routingProfile: "claude-code",
  profile: "claude-code",
  rule: {
    id: "harness-claude",
    enabled: true,
    when: [{ provider: "scope", value: "harness:claude" }],
    use: { models: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"] },
  },
  onLimit: "fallover",
  readyAccounts: [
    { profileId: "anthropic:work", provider: "anthropic", label: "Work Plan", planLabel: "Claude Max", phrase: "in_your_plan", state: "ready" },
    { profileId: "anthropic:spare", provider: "anthropic", label: "Spare Plan", planLabel: "Claude Max", phrase: "in_your_plan", state: "ready" },
  ],
  list: [],
  pools: [],
  sessions: [
    {
      sessionKey: "agent:coder-alpha:acp:run-1",
      label: "Build harness page",
      state: "running",
      mode: "persistent",
      liveTurn: true,
      lastActivityAt: NOW - 45_000,
      accounts: [{ provider: "anthropic", profileId: "anthropic:work" }],
    },
  ],
  settings: {
    maker: "Anthropic",
    reporting: { on: false, source: "default", switches: "DISABLE_TELEMETRY=1, DO_NOT_TRACK=1", sources: [] },
    connectors: { on: false, source: "default", service: "claude.ai", switches: "ENABLE_CLAUDEAI_MCP_SERVERS=false", doc: "" },
  },
  now: NOW,
};

const CODEX_VIEW: HarnessPoolView = {
  ...CLAUDE_VIEW,
  harness: "codex",
  scope: "harness:codex",
  poolId: "codex-pool",
  poolName: "Codex Pool",
  routingProfile: "codex",
  profile: "codex",
  rule: {
    id: "harness-codex",
    enabled: true,
    when: [{ provider: "scope", value: "harness:codex" }],
    use: { models: ["openai-codex/gpt-6.2-sol"] },
  },
  readyAccounts: [
    { profileId: "openai-codex:main", provider: "openai-codex", label: "ChatGPT Pro", planLabel: "ChatGPT Pro", phrase: "in_your_plan", state: "ready" },
  ],
  sessions: [],
  settings: {
    maker: "OpenAI",
    reporting: { on: false, source: "default", switches: "", sources: [] },
  },
};

const GEMINI_VIEW: HarnessPoolView = {
  ...CLAUDE_VIEW,
  harness: "gemini",
  scope: "harness:gemini",
  poolId: "default",
  poolName: "Claude Code Pool",
  routingProfile: "gemini-cli",
  profile: "gemini-cli",
  rule: null,
  readyAccounts: [
    { profileId: "google:main", provider: "google", label: "Gemini Plan", phrase: "in_your_plan", state: "ready" },
  ],
  sessions: [],
  settings: {
    maker: "Google",
    reporting: { on: false, source: "default", switches: "", sources: [] },
  },
};

const ANTIGRAVITY_VIEW: HarnessPoolView = {
  harness: "antigravity",
  scope: "harness:antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: "node-linux",
  machines: [
    {
      nodeId: "node-linux",
      displayName: "workstation-linux",
      online: true,
      signedIn: true,
      quotaState: "healthy",
      activeSessions: 2,
      staleSessions: 0,
    },
    {
      nodeId: "node-win",
      displayName: "workstation-win",
      online: true,
      signedIn: true,
      quotaState: "healthy",
      activeSessions: 1,
      staleSessions: 0,
    },
  ],
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [
    {
      sessionKey: "agent:agy-alpha:acp:run-2",
      label: "Verify tabs",
      state: "running",
      mode: "persistent",
      liveTurn: true,
      lastActivityAt: NOW - 15_000,
      accounts: [],
    },
  ],
  now: NOW,
};

const OVERVIEW_DATA: HarnessesOverviewResponse = {
  now: NOW,
  projects: [
    { id: "proj-alpha", name: "Project Alpha", defaultPoolId: null, defaultPoolName: null },
    { id: "proj-beta", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
  ],
  availableMachines: [
    { name: "local", kind: "local", online: true },
    { name: "workstation-linux", kind: "sidekick", online: true },
    { name: "workstation-win", kind: "sidekick", online: true },
  ],
  coders: [
    {
      agentId: "coder-alpha",
      name: "Coder",
      harnessId: "claude",
      harnessName: "Claude Code",
      transportMode: "endpoint-routed",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [{ id: "proj-alpha", name: "Project Alpha", defaultPoolId: null }],
      agentPoolId: null,
      effectivePool: { poolId: "default", poolName: "Claude Code Pool", source: "harness", unreadable: false },
      seat: { running: 2, limit: 12 },
      runningCount: 1,
      runningSessions: [{ sessionKey: "agent:coder-alpha:acp:run-1", label: "Build harness page", lastActivityAt: NOW - 45_000 }],
    },
    {
      agentId: "reviewer-alpha",
      name: "Reviewer",
      harnessId: "codex",
      harnessName: "Codex",
      transportMode: "endpoint-routed",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [{ id: "proj-alpha", name: "Project Alpha", defaultPoolId: null }],
      agentPoolId: null,
      effectivePool: { poolId: "codex-pool", poolName: "Codex Pool", source: "harness", unreadable: false },
      seat: { running: 2, limit: 12 },
      runningCount: 0,
      runningSessions: [],
    },
    {
      agentId: "agy-beta",
      name: "Antigravity (Beta)",
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      transportMode: "machine-signed-in",
      machine: "workstation-win",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [{ id: "proj-beta", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" }],
      agentPoolId: null,
      machineSignIn: { storeId: "file", email: "team-b@example.com", plan: "Google AI Ultra", isolated: true },
      seat: { running: 1, limit: null },
      runningCount: 1,
      runningSessions: [{ sessionKey: "agent:agy-beta:acp:run-3", lastActivityAt: NOW - 20_000 }],
    },
    {
      agentId: "agy-alpha",
      name: "Antigravity",
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      transportMode: "machine-signed-in",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [
        { id: "proj-alpha", name: "Project Alpha", defaultPoolId: null },
        { id: "proj-beta", name: "Project Beta", defaultPoolId: "team-b", defaultPoolName: "Team B Pool" },
      ],
      agentPoolId: null,
      machineSignIn: { storeId: "default", email: "team-a@example.com", plan: "Google AI Ultra", isolated: true },
      seat: { running: 2, limit: 12 },
      runningCount: 2,
      runningSessions: [{ sessionKey: "agent:agy-alpha:acp:run-2", lastActivityAt: NOW - 15_000 }],
    },
  ],
};

const fakeGateway = {
  status: "connected" as const,
  error: null,
  httpBaseUrl: "http://127.0.0.1:3439",
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, reqParams?: Record<string, unknown>) => {
    if (method === "pools.list") {
      return { ok: true, payload: { defaultPoolId: "default", pools: POOLS, agentPools: {} } };
    }
    if (method === "routing.get") {
      return { ok: true, payload: { rules: [CLAUDE_VIEW.rule, CODEX_VIEW.rule] } };
    }
    if (method === "routing.profiles.list") {
      return {
        ok: true,
        payload: {
          profiles: [
            { id: "claude-code", label: "Claude Code", harness: "claude", models: ["anthropic/claude-opus-5-5"], onLimit: "fallover", usedBy: [] },
            { id: "codex", label: "Codex", harness: "codex", models: ["openai-codex/gpt-6.2-sol"], onLimit: "fallover", usedBy: [] },
          ],
        },
      };
    }
    if (method === "agents.list") {
      return {
        ok: true,
        payload: {
          agents: [
            {
              id: "coder-alpha",
              name: "Coder",
              executionKind: "acp",
              harness: { id: "claude", displayName: "Claude Code", seeded: false, machine: "workstation-linux", mayChange: "folder", reach: "folder", readOnly: false, model: null, models: [], mcpServers: [] },
            },
            {
              id: "reviewer-alpha",
              name: "Reviewer",
              executionKind: "acp",
              harness: { id: "codex", displayName: "Codex", seeded: false, machine: "workstation-linux", mayChange: "folder", reach: "folder", readOnly: false, model: null, models: [], mcpServers: [] },
            },
            {
              id: "agy-alpha",
              name: "Antigravity",
              executionKind: "acp",
              harness: { id: "antigravity", displayName: "Antigravity CLI", seeded: false, machine: "workstation-linux", mayChange: "folder", reach: "folder", readOnly: false, model: null, models: [], mcpServers: [], ownSignIn: true },
            },
          ],
        },
      };
    }
    if (method === "agent.harness.get") {
      return { ok: true, payload: { choices: { machines: ["workstation-linux", "workstation-win"] } } };
    }
    if (method === "harnesses.pool.get") {
      const h = String(reqParams?.harness ?? "claude");
      if (h === "antigravity") return { ok: true, payload: ANTIGRAVITY_VIEW };
      if (h === "codex") return { ok: true, payload: CODEX_VIEW };
      if (h === "gemini") return { ok: true, payload: GEMINI_VIEW };
      if (h === "claude") return { ok: true, payload: CLAUDE_VIEW };
      return {
        ok: true,
        payload: {
          ...GEMINI_VIEW,
          harness: h,
          scope: `harness:${h}`,
          poolName: "Default Pool",
          readyAccounts: [{ profileId: `${h}:main`, provider: h, state: "ready" }],
        },
      };
    }
    if (method === "models.list") return { ok: true, payload: { models: [] } };
    if (method === "onboard.status" || method === "usage.status") return { ok: true, payload: { providers: [] } };
    if (method === "routing.profiles.set" || method === "harnesses.settings.set" || method === "agent.harness.set" || method === "pools.assignAgent") {
      return { ok: true, payload: { ok: true } };
    }
    return { ok: false, error: { message: `unknown method: ${method}` } };
  },
};

const MACHINES_LIST_DATA: MachinesListResponse = {
  now: NOW,
  machines: [
    {
      name: "workstation-linux",
      kind: "sidekick",
      nodeId: "node-linux",
      online: true,
      connectionState: "online",
      osLabel: "Ubuntu 24.04",
      setup: [{ name: "antigravity", kind: "harness", installed: true, checkedAt: NOW }],
      notes: "",
      runningCount: 3,
      seatLimit: 12,
      seats: [{ sessionKey: "agent:agy-alpha:acp:run-2", agentId: "agy-alpha" }],
    },
    {
      name: "workstation-win",
      kind: "sidekick",
      nodeId: "node-win",
      online: true,
      connectionState: "online",
      osLabel: "Windows 11",
      setup: [{ name: "antigravity", kind: "harness", installed: true, checkedAt: NOW }],
      notes: "",
      runningCount: 1,
      seatLimit: null,
      seats: [{ sessionKey: "agent:agy-beta:acp:run-3", agentId: "agy-beta" }],
    },
    {
      name: "local",
      kind: "local",
      online: true,
      connectionState: "online",
      osLabel: "This server",
      setup: [],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    },
    {
      name: "remote-box",
      kind: "ssh",
      online: false,
      connectionState: "unprobed",
      osLabel: "Ubuntu 22.04",
      runsCommands: false,
      setup: [],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    },
  ],
};

const SIGN_INS_DATA: HarnessesSignInsListResponse = {
  now: NOW,
  harness: "antigravity",
  signIns: [
    {
      id: "workstation-linux:default",
      storeId: "default",
      harness: "antigravity",
      machine: "workstation-linux",
      nodeId: "node-linux",
      storeKind: "default",
      isolated: true,
      label: "Isolated store",
      signedIn: true,
      email: "team-a@example.com",
      plan: "Google AI Ultra",
      probeStatus: "ok",
      agentIds: ["agy-alpha"],
      limitHitsToday: 0,
    },
    {
      id: "workstation-win:file",
      storeId: "file",
      harness: "antigravity",
      machine: "workstation-win",
      nodeId: "node-win",
      storeKind: "file",
      isolated: true,
      label: "Isolated store",
      signedIn: true,
      email: "team-b@example.com",
      plan: "Google AI Ultra",
      probeStatus: "ok",
      agentIds: ["agy-beta"],
      limitHitsToday: 0,
    },
  ],
};

const QUOTA_DATA: HarnessesQuotaResponse = {
  harness: "antigravity",
  now: NOW,
  hold: { thresholdPercent: 5 },
  machines: [
    {
      nodeId: "node-linux",
      storeId: "default",
      displayName: "workstation-linux",
      online: true,
      quota: {
        status: "ok",
        observedAt: NOW - 60_000,
        readAt: NOW - 60_000,
        groups: [
          {
            id: "gemini",
            name: "Gemini Models",
            minRemainingPercent: 56,
            holdingStarts: false,
            buckets: [
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 56, usedPercent: 44, remainingFraction: 0.56, resetAt: NOW + 120 * 3_600_000 },
              { id: "gemini-5h", name: "5-hour", window: "5h", remainingPercent: 85, usedPercent: 15, remainingFraction: 0.85, resetAt: NOW + 2 * 3_600_000 },
            ],
          },
          {
            id: "claude-gpt",
            name: "Claude and GPT models",
            minRemainingPercent: 100,
            holdingStarts: false,
            buckets: [
              { id: "3p-weekly", name: "Weekly", window: "weekly", remainingPercent: 100, usedPercent: 0, remainingFraction: 1 },
              { id: "3p-5h", name: "5-hour", window: "5h", remainingPercent: 100, usedPercent: 0, remainingFraction: 1 },
            ],
          },
        ],
      },
    },
    {
      nodeId: "node-win",
      storeId: "file",
      displayName: "workstation-win",
      online: true,
      quota: { status: "not_reported", reason: "unsupported_version", groups: [] },
    },
  ],
};

/**
 * `data=many`: the shape of a real install. Ten projects with no pool of their own, two endpoint coders linked to
 * all of them, one machine sign-in linked to two, and two coders that each belong to one project.
 * `data=mixed`: the same plus a second company's project on its own pool. Codex is linked to it too (projects with
 * different pools), and so is the machine sign-in (both reasons).
 */
const MANY_PROJECTS = [
  { id: "proj-website", name: "Website", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-mobile", name: "Mobile App", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-billing", name: "Billing", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-docs", name: "Docs", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-support", name: "Support Desk", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-data", name: "Data Pipeline", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-design", name: "Design System", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-marketing", name: "Marketing Site", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-tools", name: "Internal Tools", defaultPoolId: null, defaultPoolName: null },
  { id: "proj-research", name: "Research", defaultPoolId: null, defaultPoolName: null },
];
const manyRef = (id: string) => {
  const p = MANY_PROJECTS.find((x) => x.id === id)!;
  return { id: p.id, name: p.name, defaultPoolId: p.defaultPoolId, defaultPoolName: p.defaultPoolName ?? undefined };
};

const MANY_OVERVIEW_DATA: HarnessesOverviewResponse = {
  now: NOW,
  projects: MANY_PROJECTS,
  availableMachines: OVERVIEW_DATA.availableMachines,
  coders: [
    {
      agentId: "claude",
      name: "Claude Code",
      harnessId: "claude",
      harnessName: "Claude Code",
      transportMode: "endpoint-routed",
      machine: null,
      machineKind: "local",
      machineOnline: true,
      mayChange: "folder",
      projects: MANY_PROJECTS.map((p) => manyRef(p.id)),
      agentPoolId: null,
      effectivePool: { poolId: "default", poolName: "Claude Code Pool", source: "harness", unreadable: false },
      seat: { running: 4, limit: 12 },
      runningCount: 3,
      runningSessions: [{ sessionKey: "agent:claude:acp:run-1", label: "Fix the billing export", lastActivityAt: NOW - 30_000 }],
    },
    {
      agentId: "codex",
      name: "Codex",
      harnessId: "codex",
      harnessName: "Codex",
      transportMode: "endpoint-routed",
      machine: null,
      machineKind: "local",
      machineOnline: true,
      mayChange: "folder",
      projects: MANY_PROJECTS.map((p) => manyRef(p.id)),
      agentPoolId: null,
      effectivePool: { poolId: "codex-pool", poolName: "Codex Pool", source: "harness", unreadable: false },
      seat: { running: 1, limit: 12 },
      runningCount: 1,
      runningSessions: [{ sessionKey: "agent:codex:acp:run-2", lastActivityAt: NOW - 90_000 }],
    },
    {
      agentId: "agy-workstation",
      name: "Antigravity",
      harnessId: "antigravity",
      harnessName: "Antigravity CLI",
      transportMode: "machine-signed-in",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [manyRef("proj-website"), manyRef("proj-billing")],
      agentPoolId: null,
      machineSignIn: { storeId: "default", email: "team-a@example.com", plan: "Google AI Ultra", isolated: true },
      seat: { running: 2, limit: 12 },
      runningCount: 2,
      runningSessions: [{ sessionKey: "agent:agy-workstation:acp:run-3", lastActivityAt: NOW - 15_000 }],
    },
    {
      agentId: "web-coder",
      name: "Web coder",
      harnessId: "claude",
      harnessName: "Claude Code",
      transportMode: "endpoint-routed",
      machine: "workstation-linux",
      machineKind: "sidekick",
      machineOnline: true,
      mayChange: "folder",
      projects: [manyRef("proj-website")],
      agentPoolId: null,
      effectivePool: { poolId: "default", poolName: "Claude Code Pool", source: "harness", unreadable: false },
      seat: { running: 1, limit: null },
      runningCount: 1,
      runningSessions: [{ sessionKey: "agent:web-coder:acp:run-4", lastActivityAt: NOW - 60_000 }],
    },
    {
      agentId: "billing-reviewer",
      name: "Billing reviewer",
      harnessId: "codex",
      harnessName: "Codex",
      transportMode: "endpoint-routed",
      machine: null,
      machineKind: "local",
      machineOnline: true,
      mayChange: "folder",
      projects: [manyRef("proj-billing")],
      agentPoolId: null,
      effectivePool: { poolId: "codex-pool", poolName: "Codex Pool", source: "harness", unreadable: false },
      seat: { running: 0, limit: null },
      runningCount: 0,
      runningSessions: [],
    },
  ],
};

const OTHER_COMPANY = { id: "proj-other", name: "Example Org", defaultPoolId: "g1", defaultPoolName: "G1 Pool" };

const MIXED_OVERVIEW_DATA: HarnessesOverviewResponse = {
  ...MANY_OVERVIEW_DATA,
  projects: [...MANY_PROJECTS, OTHER_COMPANY],
  coders: MANY_OVERVIEW_DATA.coders.map((c) =>
    c.agentId === "codex" || c.agentId === "agy-workstation" ? { ...c, projects: [...c.projects, OTHER_COMPANY] } : c,
  ),
};

const dataParam = params.get("data");
const overviewData =
  dataParam === "many" ? MANY_OVERVIEW_DATA : dataParam === "mixed" ? MIXED_OVERVIEW_DATA : OVERVIEW_DATA;

const fakeSource: HarnessManagerDataSource = {
  getMachines: async () => (mode === "full" ? { supported: true, data: MACHINES_LIST_DATA } : { supported: false }),
  getMachine: async () => ({ supported: false }),
  getOverview: async () => (mode === "full" ? { supported: true, data: overviewData } : { supported: false }),
  getEffectivePool: async ({ sessionKey, harness }) =>
    viewMode === "pool-chip-after"
      ? {
          supported: true,
          data: {
            sessionKey,
            harness,
            projectId: "proj-beta",
            source: "project",
            poolId: "team-b",
            poolName: "Team B Pool",
            unreadable: false,
          },
        }
      : { supported: false },
  setMachineSeatLimit: async (name, limit) => ({ name, seatLimit: limit }),
  listSignIns: async () => (mode === "full" ? { supported: true, data: SIGN_INS_DATA } : { supported: false }),
  refreshSignIns: async () => (mode === "full" ? { supported: true, data: SIGN_INS_DATA } : { supported: false }),
  reauthSignIn: async (p) => ({ ok: true, status: "started", machine: p.machine, nodeId: "node-linux", storeId: p.storeId }),
  getQuota: async () => (mode === "full" ? { supported: true, data: QUOTA_DATA } : { supported: false }),
  refreshQuota: async () => (mode === "full" ? { supported: true, data: QUOTA_DATA } : { supported: false }),
};

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

function PoolChipChatScene({ before }: { before: boolean }) {
  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground" data-pool-chip-scene>
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-border/70 px-6">
        <div className="flex items-center gap-2.5 text-sm">
          <img src="/harness-logos/claude.svg" alt="" aria-hidden="true" className="h-4 w-4 rounded" />
          <span className="font-semibold text-foreground">Coder</span>
          <span className="text-muted-foreground">·</span>
          <span className="text-xs text-muted-foreground">Project Beta</span>
        </div>
        <span className="text-xs text-muted-foreground">Claude Code</span>
      </header>

      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-between px-6 pb-8 pt-10">
        <div className="space-y-6">
          <div className="flex justify-end">
            <div className="max-w-lg rounded-2xl bg-muted px-4 py-2.5 text-sm text-foreground">
              Check the latest build output and fix the failing layout test.
            </div>
          </div>
          <div className="max-w-xl space-y-2 text-sm leading-6 text-foreground">
            <p>
              I found the mismatch in the responsive header measurement test and updated the query to target the active
              tab bar. All 18 tests in the suite are now passing.
            </p>
          </div>
        </div>

        <div
          data-pool-chip-composer
          className="mt-8 rounded-[24px] border border-border/80 bg-card px-4 pb-3 pt-3.5 shadow-sm"
        >
          <div className="pb-5 text-sm text-muted-foreground">Message Coder…</div>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1.5 rounded-[9px] px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent"
              >
                <span>Claude Opus 5.5 · High</span>
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              </button>
              {before ? (
                <>
                  <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
                  <ComposerActionTooltip
                    icon={<Layers className="h-4 w-4" />}
                    title="Account pool: Claude Code Pool"
                    description="Claude Code chats run on the pool its harness is bound to: Claude Code Pool. Change it on Admin › Harnesses."
                  >
                    <Link
                      to="/admin/harnesses/claude"
                      data-composer-pool-trigger
                      data-composer-pool-readonly="claude-code"
                      data-pool-name="Claude Code Pool"
                      className="relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <span className="sr-only">Account pool: Claude Code Pool</span>
                      <Layers className="h-4 w-4 shrink-0" aria-hidden />
                    </Link>
                  </ComposerActionTooltip>
                </>
              ) : (
                <HarnessPoolChip harness="claude" sessionKey="agent:coder-alpha:acp:beta-1" />
              )}
            </div>
            <button
              type="button"
              aria-label="Send message"
              className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-primary text-primary-foreground"
            >
              <ArrowUp className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}

function ReadyShell() {
  useEffect(() => {
    const id = window.setTimeout(() => {
      document.body.dataset.galleryReady = "1";
    }, 300);
    return () => window.clearTimeout(id);
  }, []);

  if (viewMode === "pool-chip-before" || viewMode === "pool-chip-after") {
    return <PoolChipChatScene before={viewMode === "pool-chip-before"} />;
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <AdminHarnesses />
      <Toaster />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme={theme} forcedTheme={theme} enableSystem={false}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <DevModeProvider>
            <DevelopmentModeProvider>
              <HeaderSearchProvider>
                <SiteAssistProvider>
                  <GatewayContext.Provider value={fakeGateway as never}>
                    <HarnessManagerSourceProvider value={fakeSource}>
                      <MemoryRouter initialEntries={[route]}>
                        <ReadyShell />
                      </MemoryRouter>
                    </HarnessManagerSourceProvider>
                  </GatewayContext.Provider>
                </SiteAssistProvider>
              </HeaderSearchProvider>
            </DevelopmentModeProvider>
          </DevModeProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
);
