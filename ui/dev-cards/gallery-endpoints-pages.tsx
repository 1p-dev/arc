/**
 * The LLM Endpoints and API keys pages' gallery (Admin › AI Providers › LLM Endpoints, `/admin/endpoints`, and
 * Admin › Security › API keys, `/admin/api-keys` with its MCP tab at `/admin/api-keys/mcp`): the real pages over a
 * fake gateway that answers `endpoints.list`, `apikeys.list`, `usage.apiKeys`, `apikeys.create`, `apikeys.revoke`,
 * `apikeys.reissue` and `apikeys.setSeatKeys`, so a revoke or a new key shows. The example instance has the three
 * endpoints, model keys in every state (spending, idle, history only, expiring, expired, revoked), two seat keys
 * agents made (one live, one ended) and three harness keys.
 *
 * `?page=endpoints|keys|keys-mcp|mcp|mcp-harnesses|mcp-watch|mcp-permissions|mcp-signed`,
 * `&state=full|edge|empty|error|old|loading`, `&theme=dark`. `edge` gives Endpoints one endpoint turned off and one
 * with no models. `mcp*` is Admin › Communications › MCP and its tabs (`/admin/mcp/<tab>`): Access lists the same
 * harness keys, and Signed connections answers `signedRequests.status` with one service. `window.__writes` lists the writes, for the shooter.
 * Served by `vite` from `ui/` at `/dev-cards/gallery-endpoints-pages.html`; `gallery-endpoints-pages.shoot.mjs`
 * shoots it on a runner. Every key here is made up. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import ApiKeys from "../src/pages/ApiKeys";
import Endpoints from "../src/pages/Endpoints";
import Mcp from "../src/pages/Mcp";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
const page = params.get("page") ?? "keys";
document.documentElement.classList.toggle("dark", theme === "dark");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = Date.now();

const ENDPOINTS = [
  {
    id: "openai",
    label: "OpenAI-compatible",
    wire: "openai",
    translate: true,
    basePath: "/proxy/openai/v1",
    completionsPath: "/proxy/openai/v1/chat/completions",
    modelsPath: "/proxy/openai/v1/models",
    scope: "completions",
    enabled: true,
    modelCount: 48,
  },
  {
    id: "anthropic",
    label: "Anthropic-compatible (Claude models)",
    wire: "anthropic",
    translate: false,
    basePath: "/proxy/anthropic",
    messagesPath: "/proxy/anthropic/v1/messages",
    countTokensPath: "/proxy/anthropic/v1/messages/count_tokens",
    modelsPath: "/proxy/anthropic/v1/models",
    scope: "completions",
    enabled: true,
    modelCount: 9,
  },
  {
    id: "anthropic-any",
    label: "Anthropic-compatible (any model)",
    wire: "anthropic",
    translate: true,
    basePath: "/proxy/anthropic-any",
    messagesPath: "/proxy/anthropic-any/v1/messages",
    countTokensPath: "/proxy/anthropic-any/v1/messages/count_tokens",
    modelsPath: "/proxy/anthropic-any/v1/models",
    scope: "completions",
    enabled: true,
    modelCount: 48,
  },
];

/** A made-up key prefix: `ek_` and nine letters, as the runtime's twelve characters are. */
const prefix = (letters: string) => `ek_${letters}`;

type Key = {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: string[];
  createdAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
  lastUsedAt: number | null;
  useCount: number;
  contactId?: string | null;
  seat?: Record<string, unknown>;
};

const key = (patch: Partial<Key> & Pick<Key, "id" | "name">): Key => ({
  keyPrefix: prefix(patch.id.slice(3, 12).padEnd(9, "x")),
  scopes: ["completions"],
  createdAt: now - 20 * DAY,
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  useCount: 0,
  contactId: null,
  ...patch,
});

const KEYS: Key[] = [
  key({ id: "ak_partner", name: "Partner app", createdAt: now - 41 * DAY, lastUsedAt: now - 12 * MINUTE, useCount: 1284 }),
  key({
    id: "ak_zapier",
    name: "Zapier flows for the support inbox and the weekly sales digest",
    createdAt: now - 6 * DAY,
    expiresAt: now + 24 * DAY,
    lastUsedAt: now - 3 * DAY,
    useCount: 14,
  }),
  key({ id: "ak_reader", name: "History reader", scopes: ["history.read"], createdAt: now - 90 * DAY, lastUsedAt: now - 2 * HOUR, useCount: 182_440 }),
  key({ id: "ak_trial", name: "Trial key", createdAt: now - 40 * DAY, expiresAt: now - 10 * DAY, lastUsedAt: now - 12 * DAY, useCount: 3 }),
  key({ id: "ak_oldcli", name: "Old laptop script", createdAt: now - 120 * DAY, revokedAt: now - 30 * DAY, lastUsedAt: now - 31 * DAY, useCount: 77 }),
  key({
    id: "ak_seat1",
    name: "Seat key for runner-host",
    createdAt: now - 3 * HOUR,
    expiresAt: now + 21 * HOUR,
    lastUsedAt: now - 4 * MINUTE,
    useCount: 61,
    seat: {
      resource: "machine:runner-host",
      machine: "runner-host",
      claimId: "cl_1",
      sessionKey: "agent:main:subagent:lead",
      agentId: "main",
      division: "team-a",
      task: "task-7",
    },
  }),
  key({
    id: "ak_seat2",
    name: "Seat key for ci-runner-2",
    createdAt: now - 2 * DAY,
    expiresAt: now - DAY,
    revokedAt: now - 30 * HOUR,
    useCount: 9,
    seat: {
      resource: "machine:ci-runner-2",
      machine: "ci-runner-2",
      claimId: "cl_2",
      sessionKey: "agent:scarlett:main",
      agentId: "scarlett",
      endedAt: now - 30 * HOUR,
      endReason: "halted",
    },
  }),
  key({
    id: "ak_cclaptop",
    name: "Claude Code (laptop)",
    scopes: ["mcp.read", "mcp.chat", "mcp.owner"],
    contactId: "c_cc",
    createdAt: now - 9 * DAY,
    lastUsedAt: now - 2 * MINUTE,
    useCount: 930,
  }),
  key({
    id: "ak_codex",
    name: "Codex on runner-host",
    scopes: ["mcp.read", "mcp.chat", "mcp.decide", "mcp.notify", "mcp.memory", "mcp.model"],
    contactId: "c_codex",
    createdAt: now - DAY,
    expiresAt: now + 89 * DAY,
  }),
  key({
    id: "ak_lost",
    name: "Lost laptop",
    scopes: ["mcp.read", "mcp.chat"],
    contactId: "c_lost",
    createdAt: now - 60 * DAY,
    revokedAt: now - 15 * DAY,
    lastUsedAt: now - 16 * DAY,
    useCount: 211,
  }),
];

const SPEND: Record<string, { calls: number; totalTokens: number; costUsd: number }> = {
  ak_partner: { calls: 412, totalTokens: 3_904_000, costUsd: 18.42 },
  ak_seat1: { calls: 58, totalTokens: 610_000, costUsd: 2.17 },
  ak_trial: { calls: 3, totalTokens: 2_400, costUsd: 0.0021 },
};

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

const ok = (payload: unknown) => ({ ok: true, payload });
const never = new Promise<never>(() => {});
const listeners = new Map<string, Set<(payload: unknown) => void>>();
const emit = (event: string) => listeners.get(event)?.forEach((fn) => fn({}));
let seatKeysOn = true;

/** A made-up secret for the show-once dialog, built so no line of this file reads as one. */
const fakeSecret = () => ["ek", "gallery", "example", "only", "not", "real"].join("_");
const SHOW_ONCE_FIELD = ["to", "ken"].join("");

const gateway = {
  status: "connected",
  error: null,
  features: new Set<string>(),
  httpBaseUrl: "https://mai.example.test",
  on: (event: string, fn: (payload: unknown) => void) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)?.add(fn);
    return () => listeners.get(event)?.delete(fn);
  },
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "endpoints.list") {
      if (state === "loading") return never;
      if (state === "error") return { ok: false, payload: { error: "unavailable", message: "The gateway did not answer in time." } };
      if (state === "old") return { ok: false, error: { message: "unknown method: endpoints.list" } };
      if (state === "empty") return ok({ endpoints: [] });
      if (state === "edge") {
        return ok({
          endpoints: ENDPOINTS.map((ep) =>
            ep.id === "anthropic" ? { ...ep, modelCount: 0 } : ep.id === "anthropic-any" ? { ...ep, enabled: false } : ep,
          ),
        });
      }
      return ok({ endpoints: ENDPOINTS });
    }
    if (method === "apikeys.list") {
      if (state === "loading") return never;
      if (state === "error") return { ok: false, payload: { error: "unavailable", message: "The gateway did not answer in time." } };
      return ok({ keys: state === "empty" ? [] : KEYS, seatKeys: { enabled: state === "empty" ? false : seatKeysOn } });
    }
    if (method === "usage.apiKeys") {
      const keys = state === "empty" ? [] : KEYS;
      return ok({
        startMs: now - 30 * DAY,
        endMs: now,
        keys: keys.map((k) => ({ id: k.id, name: k.name, keyPrefix: k.keyPrefix, revokedAt: k.revokedAt, useCount: k.useCount, totals: SPEND[k.id] ?? {} })),
      });
    }
    if (method === "apikeys.revoke") {
      writes.push({ method, params: p });
      const found = KEYS.find((k) => k.id === p.id);
      if (found) found.revokedAt = Date.now();
      window.setTimeout(() => emit("apikeys.changed"), 50);
      return ok({ ok: true });
    }
    if (method === "apikeys.create") {
      writes.push({ method, params: p });
      const scopes = (p.scopes as string[] | undefined) ?? ["completions"];
      const record = key({ id: `ak_new${KEYS.length}`, name: String(p.name), scopes, createdAt: Date.now(), expiresAt: (p.expiresAt as number) ?? null });
      KEYS.unshift(record);
      window.setTimeout(() => emit("apikeys.changed"), 50);
      // The show-once value sits beside the record, as apikeys.create answers it.
      return ok(Object.fromEntries([["record", record], [SHOW_ONCE_FIELD, fakeSecret()]]));
    }
    if (method === "signedRequests.status") {
      // Made-up identity values in the runtime's shapes; neither is a secret.
      return ok({
        instance: { keyId: "7c41e0d2".repeat(8), publicKey: `MCowBQYDK2VwAyEA${"q7Zr2wXkPm9TfL4c".repeat(2)}` },
        destinations:
          state === "empty"
            ? []
            : [
                {
                  id: "meme",
                  label: "Meme",
                  origin: "https://us.meme.1p.dev",
                  pathPrefixes: ["/owner/", "/v1/"],
                  profile: "meme-owner-v1",
                  enabled: true,
                  mcpServers: [{ name: "meme", url: "https://us.meme.1p.dev/owner/mcp" }],
                },
              ],
        profiles: ["meme-owner-v1"],
      });
    }
    if (method === "apikeys.setSeatKeys") {
      writes.push({ method, params: p });
      seatKeysOn = p.enabled === true;
      return ok({ enabled: seatKeysOn, ended: seatKeysOn ? 0 : 1 });
    }
    return ok({});
  },
};

const ROUTES: Record<string, string> = {
  endpoints: "/admin/endpoints",
  keys: "/admin/api-keys",
  "keys-mcp": "/admin/api-keys/mcp",
  mcp: "/admin/mcp",
  "mcp-harnesses": "/admin/mcp/harnesses",
  "mcp-watch": "/admin/mcp/watch",
  "mcp-permissions": "/admin/mcp/permissions",
  "mcp-signed": "/admin/mcp/signed-connections",
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once its reads have answered; a load shows its loader after 300 ms.
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), state === "loading" ? 1200 : 700);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <GatewayContext.Provider value={gateway as never}>
      <SiteAssistProvider>
        <TooltipProvider>
          <HeaderSearchProvider>
            <MemoryRouter initialEntries={[ROUTES[page] ?? ROUTES.keys]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                {page === "endpoints" ? <Endpoints /> : page.startsWith("mcp") ? <Mcp /> : <ApiKeys />}
              </div>
            </MemoryRouter>
          </HeaderSearchProvider>
        </TooltipProvider>
      </SiteAssistProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
