/**
 * The Vault pages' gallery (Admin › Security › Vault, `/admin/vault/*`): the real pages over the shell galleries' fake
 * gateway, with the vault's own HTTP endpoint (`/__jobs__/vault/admin`, `/__jobs__/vault/capture/*`) answered here
 * from fake items. Nothing in it is a secret: the items are names, tags and dates, and the page never reads a value.
 *
 * `?page=items|requests|activity|item|item-requests|item-activity` (default items), `&state=full|empty|locked|error|
 * down|loading` (error: the items or the item fail to read; down: the vault's status fails), `&request=<id>`,
 * `&theme=dark`. `window.__writes` lists the vault actions the page sent (never a value), for the shooter. Served by
 * `vite` from `ui/` at `/dev-cards/gallery-vault.html`; `gallery-vault.shoot.mjs` shoots it on a runner. Nothing here
 * ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import Vault from "../src/pages/Vault";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
const page = params.get("page") ?? "items";
const requestParam = params.get("request");
document.documentElement.classList.toggle("dark", theme === "dark");

const HOME = DEFAULT_PROJECT_ID;
const GARDEN = "project-garden";
const NOW = Date.parse("2026-11-15T12:00:00Z");
const hoursAgo = (h: number) => NOW - h * 3_600_000;

const AGENTS = [
  { id: "main", name: "Mai", identity: { name: "Mai" } },
  { id: "scout", name: "Scout", identity: { name: "Scout" } },
  { id: "builder", name: "Builder", identity: { name: "Builder" } },
  { id: "support", name: "Support desk", identity: { name: "Support desk" } },
];

type Kind = "api-key" | "password" | "private-key" | "certificate" | "oauth-bundle" | "credential-bundle" | "secure-note" | "secret-text";

function item(
  id: string,
  kind: Kind,
  title: string,
  extra: {
    project?: string;
    description?: string;
    tags?: string[];
    aliases?: string[];
    version?: number;
    updated?: number;
    status?: "active" | "disabled";
    legacy?: boolean;
    duplicate?: boolean;
    from?: { sourceType: string; sourceName?: string; provider?: string };
    operatorOnly?: boolean;
  } = {},
) {
  return {
    ref: { source: "vault" as const, provider: "player-one" as const, id },
    projectId: extra.project ?? HOME,
    accessMode: extra.operatorOnly ? "operator-managed" : "owner-managed",
    creator: { principalType: "operator" as const },
    status: extra.status ?? "active",
    currentVersion: extra.version ?? 1,
    policyEpoch: 1,
    createdAt: hoursAgo(24 * 40),
    updatedAt: extra.updated ?? hoursAgo(30),
    metadata: {
      kind,
      exposure: extra.legacy ? "legacy-exposed" : "secure-only",
      title,
      description: extra.description,
      tags: extra.tags ?? [],
      aliases: extra.aliases ?? [],
      provenance: extra.from || extra.duplicate
        ? { sourceType: extra.from?.sourceType ?? "env", sourceName: extra.from?.sourceName, provider: extra.from?.provider, ...(extra.duplicate ? { conflictGroupId: "dup-1" } : {}) }
        : undefined,
    },
  };
}

const OPENAI = "6f1c2a90-4b7e-4d21-9c55-1a2b3c4d5e6f";
const ITEMS = [
  item(OPENAI, "api-key", "OpenAI production key", {
    description: "The billing account's key for chat and embeddings. Agents use it through the provider, never directly.",
    tags: ["openai", "production", "billing"],
    aliases: ["OPENAI_API_KEY", "primary GPT key"],
    version: 3,
    updated: hoursAgo(5),
  }),
  item("1d9e7c33-0a8b-4f6e-8d2c-7b6a5f4e3d2c", "api-key", "Anthropic key (older copy)", {
    description: "Imported from the provider environment. The old variable is still set on this machine.",
    tags: ["anthropic"],
    aliases: ["ANTHROPIC_API_KEY"],
    legacy: true,
    from: { sourceType: "env", sourceName: "provider environment", provider: "anthropic" },
  }),
  item("a3b4c5d6-e7f8-4a1b-9c2d-3e4f5a6b7c8d", "private-key", "Deploy SSH key", {
    description: "Signs in to the build hosts for deploys.",
    tags: ["deploy", "ssh"],
    aliases: ["mai-deploy"],
    version: 2,
  }),
  item("b5c6d7e8-f9a0-4b1c-8d2e-4f5a6b7c8d9e", "api-key", "Stripe test key", {
    project: GARDEN,
    tags: ["billing", "test"],
    status: "disabled",
  }),
  item("c7d8e9f0-a1b2-4c3d-9e4f-5a6b7c8d9e0f", "password", "Mailgun SMTP sign-in", {
    description: "Outgoing mail for the newsletter.",
    tags: ["email"],
  }),
  item("d9e0f1a2-b3c4-4d5e-8f6a-7b8c9d0e1f2a", "oauth-bundle", "Google Calendar connection", {
    tags: ["google", "calendar"],
    operatorOnly: true,
  }),
  item("e1f2a3b4-c5d6-4e7f-9a8b-9c0d1e2f3a4b", "secure-note", "Office door codes", {
    project: GARDEN,
    description: "Front door and the bike store.",
  }),
  item("f3a4b5c6-d7e8-4f9a-8b0c-1d2e3f4a5b6c", "credential-bundle", "Analytics database", {
    tags: ["postgres"],
    duplicate: true,
    from: { sourceType: "config", sourceName: "1p.json" },
  }),
  item("0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d", "certificate", "Studio TLS certificate", { tags: ["tls"] }),
  item("2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e", "secret-text", "Webhook signing phrase", { tags: ["webhooks"] }),
];

const actor = (principalType: string, principalId?: string, projectId?: string) => ({ principalType, principalId, projectId });

const REQUESTS = [
  {
    id: "req-builder-openai",
    itemId: OPENAI,
    itemTitle: "OpenAI production key",
    requester: actor("agent", "scout", HOME),
    target: actor("agent", "builder", GARDEN),
    effect: "allow",
    actions: ["discover", "use"],
    reason: "Builder runs the nightly evaluation in Garden and needs the key there.",
    status: "pending",
    createdAt: hoursAgo(2),
    expiresAt: hoursAgo(-70),
  },
  {
    id: "req-block-support",
    itemId: "a3b4c5d6-e7f8-4a1b-9c2d-3e4f5a6b7c8d",
    itemTitle: "Deploy SSH key",
    requester: actor("agent", "main", HOME),
    target: actor("agent", "support", HOME),
    effect: "deny",
    actions: ["use"],
    reason: "Support desk should never deploy.",
    status: "pending",
    createdAt: hoursAgo(20),
    expiresAt: hoursAgo(-50),
  },
];

const CAPABILITIES = [{ id: "process-inspection", label: "Process inspection" }];
const CAPABILITY_REQUESTS = [
  {
    id: "cap-builder",
    capabilityId: "process-inspection",
    requester: actor("agent", "builder", HOME),
    target: actor("agent", "builder", HOME),
    effect: "allow",
    reason: "Reads another process's /proc entry to find why the test server hangs.",
    status: "pending",
    createdAt: hoursAgo(1),
    expiresAt: hoursAgo(-71),
  },
];
const CAPABILITY_GRANTS = [
  {
    id: "capg-main",
    capabilityId: "process-inspection",
    principalType: "agent",
    principalId: "main",
    projectId: HOME,
    effect: "allow",
    createdBy: actor("operator"),
    createdAt: hoursAgo(24 * 6),
  },
];

const GRANTS = [
  { id: "g-home", itemId: OPENAI, principalType: "project", principalId: HOME, projectId: HOME, effect: "allow", actions: ["discover", "use"], createdBy: actor("operator"), createdAt: hoursAgo(24 * 30) },
  { id: "g-main", itemId: OPENAI, principalType: "agent", principalId: "main", projectId: HOME, effect: "allow", actions: ["discover", "use"], createdBy: actor("operator"), createdAt: hoursAgo(24 * 20) },
  { id: "g-scout", itemId: OPENAI, principalType: "agent", principalId: "scout", projectId: GARDEN, effect: "allow", actions: ["discover", "use"], createdBy: actor("agent", "main", HOME), createdAt: hoursAgo(24 * 3) },
  { id: "g-trusted", itemId: OPENAI, principalType: "trusted-agents", effect: "allow", actions: ["discover"], createdBy: actor("operator"), createdAt: hoursAgo(24 * 9) },
  { id: "g-block", itemId: OPENAI, principalType: "agent", principalId: "support", projectId: HOME, effect: "deny", actions: ["use"], createdBy: actor("operator"), createdAt: hoursAgo(24 * 2) },
];

const BINDINGS = [
  {
    id: "b-openai-http",
    itemId: OPENAI,
    createdItemVersion: 3,
    policyEpoch: 1,
    revision: 1,
    projectId: HOME,
    principalType: "agent",
    principalId: "main",
    consumer: "model provider",
    purpose: "Chat and embeddings through the OpenAI provider",
    policy: { protocol: "http", transport: "structured", scheme: "https", host: "api.openai.com", port: 443, methods: ["POST"], pathPrefixes: ["/v1/"], injection: { type: "bearer" }, envAliases: [], allowPrivateNetwork: false, allowSameOriginRedirects: false, maxRequestBytes: 1, maxResponseBytes: 1, responseMode: "full" },
    limits: { maxConcurrentRequests: 4 },
    idleTimeoutMs: 1,
    absoluteTimeoutMs: 1,
    createdAt: hoursAgo(24 * 20),
  },
  {
    id: "b-openai-cmd",
    itemId: OPENAI,
    createdItemVersion: 2,
    policyEpoch: 1,
    revision: 1,
    principalType: "agent",
    principalId: "scout",
    consumer: "player-one-vault",
    purpose: "The evaluation script",
    policy: { protocol: "command" },
    limits: { maxConcurrentRequests: 1 },
    idleTimeoutMs: 1,
    absoluteTimeoutMs: 1,
    createdAt: hoursAgo(24 * 9),
    revokedAt: hoursAgo(24 * 4),
  },
];

const SESSIONS = [
  { id: "s-1", bindingId: "b-openai-http", itemId: OPENAI, itemVersion: 3, policyEpoch: 1, bindingRevision: 1, principalId: "main", runtimeIdentity: "gateway", agentId: "main", projectId: HOME, consumer: "model provider", purpose: "Chat", createdAt: hoursAgo(1), lastUsedAt: hoursAgo(0.2), idleExpiresAt: hoursAgo(-1), expiresAt: hoursAgo(-6) },
];

const HISTORY = [
  { id: "h-1", itemId: OPENAI, type: "request-created", actor: actor("agent", "scout", HOME), target: actor("agent", "builder", GARDEN), effect: "allow", actions: ["discover", "use"], requestId: "req-builder-openai", timestamp: hoursAgo(2), detail: "Builder runs the nightly evaluation in Garden and needs the key there." },
  { id: "h-2", itemId: OPENAI, type: "grant-created", actor: actor("operator"), target: actor("agent", "support", HOME), effect: "deny", actions: ["use"], grantId: "g-block", timestamp: hoursAgo(48) },
  { id: "h-3", itemId: OPENAI, type: "request-approved", actor: actor("operator"), target: actor("agent", "scout", GARDEN), actions: ["discover", "use"], requestId: "req-old", grantId: "g-scout", timestamp: hoursAgo(72) },
  { id: "h-4", itemId: OPENAI, type: "request-created", actor: actor("agent", "main", HOME), target: actor("agent", "scout", GARDEN), actions: ["discover", "use"], requestId: "req-old", timestamp: hoursAgo(74) },
  { id: "h-5", itemId: "c7d8e9f0-a1b2-4c3d-9e4f-5a6b7c8d9e0f", type: "grant-revoked", actor: actor("operator"), target: actor("project", GARDEN, GARDEN), grantId: "g-old", timestamp: hoursAgo(24 * 5) },
  { id: "h-6", itemId: "c7d8e9f0-a1b2-4c3d-9e4f-5a6b7c8d9e0f", type: "grant-created", actor: actor("operator"), target: actor("project", GARDEN, GARDEN), actions: ["discover"], grantId: "g-old", timestamp: hoursAgo(24 * 8) },
  { id: "h-7", itemId: "d9e0f1a2-b3c4-4d5e-8f6a-7b8c9d0e1f2a", type: "access-mode-changed", actor: actor("operator"), timestamp: hoursAgo(24 * 9) },
];

const AUDIT = Array.from({ length: 11 }, (_, n) => ({
  id: `a-${n}`,
  timestamp: hoursAgo(n * 3 + 0.5),
  itemId: n % 4 === 3 ? undefined : n % 2 ? "a3b4c5d6-e7f8-4a1b-9c2d-3e4f5a6b7c8d" : OPENAI,
  action: ["resolve", "use", "replace", "grant"][n % 4],
  principalType: n % 3 === 0 ? "operator" : "agent",
  principalId: n % 3 === 0 ? "operator" : ["main", "scout", "builder"][n % 3],
  consumer: n % 2 ? "player-one-vault" : "model provider",
  outcome: n === 4 ? "denied" : n === 7 ? "error" : "allowed",
  detailCode: n === 4 ? "no_grant" : undefined,
}));

const MIGRATION = {
  installation: { profile: "legacy-compatible", source: "default", persisted: true, valid: true },
  providerEnvironment: { summary: { ready: 2, needsReview: 1, imported: 5 } },
  playerOneConfig: { summary: { conflicts: 1, failed: 0 } },
};

const empty = state === "empty";
const writes: Array<{ action: string }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;
const never = new Promise<never>(() => {});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function itemsFor(body: Record<string, unknown>) {
  const query = typeof body.query === "string" ? body.query.toLowerCase() : "";
  const rows = (empty ? [] : ITEMS).filter((row) => {
    if (body.kind && row.metadata.kind !== body.kind) return false;
    if (!query) return true;
    const m = row.metadata;
    return [m.title, m.description ?? "", ...m.tags, ...m.aliases].some((text) => text.toLowerCase().includes(query));
  });
  return { ok: true, items: rows, total: rows.length };
}

const MUTATIONS = new Set(["update", "enable", "disable", "access_mode", "delete", "grant", "revoke", "access_request_decide", "capability_request_decide", "capability_grant_revoke", "binding_revoke", "session_revoke", "migration_import", "reload_keys"]);

async function vaultAdmin(body: Record<string, unknown>): Promise<Response> {
  const action = String(body.action);
  if (MUTATIONS.has(action)) writes.push({ action });
  if (action === "status") {
    if (state === "loading") return never;
    if (state === "down") return json(503, { message: "The vault service did not answer." });
    if (state === "locked") return json(200, { ok: true, status: { state: "locked", itemCount: ITEMS.length, reason: "key_provider_unavailable" } });
    return json(200, { ok: true, status: { state: "unlocked", itemCount: empty ? 0 : ITEMS.length, protection: "local_keyring", activeKeyId: "k-2026-07-17" } });
  }
  if (state === "loading" && action === "item") return never;
  if (state === "error" && (action === "items" || action === "item")) return json(500, { message: "The vault could not read its items." });
  switch (action) {
    case "items":
      return json(200, itemsFor(body));
    case "item": {
      const id = (body.ref as { id?: string } | undefined)?.id;
      const row = ITEMS.find((candidate) => candidate.ref.id === id);
      return row ? json(200, { ok: true, item: row }) : json(404, { message: "There is no such item." });
    }
    case "references":
      return json(200, { ok: true, references: [{ referenceId: "r-1", kind: "native-ref", source: "auth-profile", location: "Accounts › OpenAI (billing)", purpose: "Chat and embeddings" }] });
    case "grants":
      return json(200, { ok: true, grants: (body.ref as { id?: string })?.id === OPENAI ? GRANTS : [] });
    case "bindings":
      return json(200, { ok: true, bindings: (body.ref as { id?: string })?.id === OPENAI ? BINDINGS : [] });
    case "sessions":
      return json(200, { ok: true, sessions: SESSIONS });
    case "access_requests": {
      const ref = (body.ref as { id?: string } | undefined)?.id;
      return json(200, { ok: true, requests: empty ? [] : REQUESTS.filter((row) => !ref || row.itemId === ref) });
    }
    case "capability_requests":
      return json(200, { ok: true, capabilities: CAPABILITIES, requests: empty ? [] : CAPABILITY_REQUESTS });
    case "capability_grants":
      return json(200, { ok: true, capabilities: CAPABILITIES, grants: empty ? [] : CAPABILITY_GRANTS });
    case "access_history": {
      const ref = (body.ref as { id?: string } | undefined)?.id;
      return json(200, { ok: true, events: empty ? [] : HISTORY.filter((row) => !ref || row.itemId === ref) });
    }
    case "audit":
      return json(200, { ok: true, records: empty ? [] : AUDIT });
    case "migration_status":
    case "migration_import":
      return json(200, { ok: true, migration: empty ? { installation: { ...MIGRATION.installation, profile: "vault-native" } } : MIGRATION });
    default:
      return json(200, { ok: true, item: ITEMS[0], grant: GRANTS[0], request: REQUESTS[0], revoked: "x", deleted: ITEMS[0].ref, binding: BINDINGS[0], revoked_session: true, status: { state: "unlocked", itemCount: ITEMS.length, protection: "local_keyring", activeKeyId: "k-2026-07-17" } });
  }
}

const realFetch = window.fetch.bind(window);
window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("/__jobs__/vault/admin")) {
    return vaultAdmin(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
  }
  if (url.includes("/__jobs__/vault/capture/begin")) {
    writes.push({ action: "capture" });
    return json(200, { uploadPath: "/__jobs__/vault/capture/upload/gallery" });
  }
  if (url.includes("/__jobs__/vault/capture/upload")) {
    return json(200, { receipt: { id: "rc-1", ref: ITEMS[0].ref, itemVersion: 1, capturedAt: NOW }, item: ITEMS[0] });
  }
  return realFetch(input, init);
}) as typeof window.fetch;

const gateway = createShellGateway({ chats: false });
Object.assign(gateway as object, { httpBaseUrl: window.location.origin, token: "gallery-placeholder" });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  if (method === "agents.list") return { type: "res", id: method, ok: true, payload: { agents: AGENTS, defaultId: "main" } };
  return shellRequest(method, p);
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const ENTRIES: Record<string, string> = {
  items: "/admin/vault/items",
  requests: "/admin/vault/requests",
  activity: "/admin/vault/activity",
  item: `/admin/vault/${OPENAI}`,
  "item-requests": `/admin/vault/${OPENAI}/requests`,
  "item-activity": `/admin/vault/${OPENAI}/activity`,
};
const entry = `${ENTRIES[page] ?? ENTRIES.items}${requestParam ? `?request=${encodeURIComponent(requestParam)}` : ""}`;

function Gallery() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once the vault's reads have answered; a load shows its loader after 300 ms.
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), state === "loading" ? 1200 : 900);
    return () => {
      window.clearTimeout(id);
      agentsMonitor.stop();
    };
  }, []);
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <HeaderSearchProvider>
              <MemoryRouter initialEntries={[entry]}>
                <ProjectProvider>
                  <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                    <Routes>
                      <Route path="/admin/vault/*" element={<Vault />} />
                    </Routes>
                  </div>
                  <Toaster />
                </ProjectProvider>
              </MemoryRouter>
            </HeaderSearchProvider>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
