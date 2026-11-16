/**
 * The Webhooks page's gallery (Admin › Communications › Webhooks, `/admin/webhooks`): the real page over a fake
 * gateway that answers `webhook.list`, `flow.runtime.capabilities` and the writes (`webhook.setEnabled`, the three
 * revokes), so a switch or a revoke shows. The example instance has one of every kind: the built-in wake endpoint set
 * in config, a signed notify, an agent turn that is off with a last error, a flow trigger, a one-shot about to expire
 * and a consumer.
 *
 * `?state=full|empty|error|missing|off|loading`, `&theme=dark`. `window.__writes` lists the writes, for the shooter.
 * Served by `vite` from `ui/` at `/dev-cards/gallery-webhooks-page.html`; `gallery-communications.shoot.mjs` shoots it
 * on a runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import Webhooks from "../src/pages/Webhooks";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
document.documentElement.classList.toggle("dark", theme === "dark");

const PUBLIC = "https://tenant.example.test";
const now = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Endpoint = Record<string, unknown> & { id: string; enabled: boolean };

const ENDPOINTS: Endpoint[] = [
  {
    id: "whk_wake",
    name: "wake",
    url: `${PUBLIC}/webhooks/wake`,
    kind: "agent_turn",
    source: "config",
    owner: null,
    creator: null,
    auth: { mode: "bearer" },
    enabled: true,
    fireCount: 3,
    lastFiredAt: now - 2 * DAY,
    lastError: null,
    createdAt: now - 40 * DAY,
    expiresAt: null,
    revocable: false,
  },
  {
    id: "whk_8d2f61c0",
    name: "github-push",
    url: `${PUBLIC}/webhooks/github-push`,
    kind: "notify",
    source: "agent",
    owner: "main",
    creator: "main",
    auth: { mode: "hmac", signingHeader: "X-Hub-Signature-256" },
    enabled: true,
    fireCount: 128,
    lastFiredAt: now - 35 * MIN,
    lastError: null,
    createdAt: now - 12 * DAY,
    expiresAt: null,
    revocable: true,
  },
  {
    id: "whk_41aa90e7",
    name: "uptime-alerts-7c1e2b9a4f",
    url: `${PUBLIC}/webhooks/uptime-alerts-7c1e2b9a4f`,
    kind: "agent_turn",
    source: "agent",
    owner: "ops",
    creator: "ops",
    auth: { mode: "path" },
    enabled: false,
    fireCount: 9,
    lastFiredAt: now - 3 * DAY,
    lastError: "The agent turn timed out after 120 seconds",
    createdAt: now - 20 * DAY,
    expiresAt: null,
    revocable: true,
  },
];

const FLOW_TRIGGERS = [
  {
    kind: "flow_trigger",
    name: "website-enquiries",
    url: `${PUBLIC}/webhooks/website-enquiries`,
    createdAt: now - 9 * DAY,
    lastFiredAt: now - 5 * HOUR,
    fireCount: 17,
    signed: false,
    revocable: false,
    flowName: "Website enquiries",
    flowPath: "flows/website-enquiries/FLOW.md",
    subscriptionId: "sub_flow_1",
  },
];

const ONE_SHOTS = [
  {
    kind: "one_shot",
    name: "approval-3f9c2e",
    url: `${PUBLIC}/webhooks/approval-3f9c2e`,
    createdAt: now - 20 * MIN,
    lastFiredAt: null,
    fireCount: 0,
    signed: false,
    revocable: true,
    runId: "run_8c1e44f02b7d",
    correlationId: "corr_1",
    expiresAt: now + 40 * MIN,
  },
];

const CONSUMERS = [
  {
    kind: "consumer",
    name: "calendar-sync",
    url: `${PUBLIC}/webhooks/calendar-sync`,
    createdAt: now - 30 * DAY,
    lastFiredAt: now - 6 * HOUR,
    fireCount: 412,
    signed: true,
    signingHeader: "X-Goog-Channel-Token",
    revocable: true,
    subscriptionId: "sub_cal_1",
    consumer: { kind: "callback", id: "calendar-sync" },
    ownerTag: "calendar",
  },
];

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

const ok = (payload: unknown) => ({ ok: true, payload });
const never = new Promise<never>(() => {});

function list() {
  const full = state === "full";
  const endpoints = full ? ENDPOINTS : [];
  const flowTriggers = full ? FLOW_TRIGGERS : [];
  const oneShots = full ? ONE_SHOTS : [];
  const consumers = full ? CONSUMERS : [];
  return {
    publicUrl: state === "off" ? null : PUBLIC,
    counts: { oneShot: oneShots.length, flowTrigger: flowTriggers.length, consumer: consumers.length, endpoint: endpoints.length },
    oneShots,
    flowTriggers,
    consumers,
    endpoints,
  };
}

const gateway = {
  status: "connected",
  error: null,
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "webhook.list") {
      if (state === "loading") return never;
      if (state === "error") return { ok: false, payload: { error: "unavailable", message: "The webhook store did not answer" } };
      if (state === "missing") return { ok: false, error: { message: "unknown method: webhook.list" } };
      return ok(list());
    }
    if (method === "flow.runtime.capabilities") {
      return ok({
        capabilities: {
          webhooks:
            state === "off"
              ? { available: false, reason: "Inbound webhooks are switched off on this instance (hooks.enabled is false)." }
              : { available: true },
        },
      });
    }
    if (method === "webhook.setEnabled") {
      writes.push({ method, params: p });
      const row = ENDPOINTS.find((endpoint) => endpoint.id === p.id);
      if (row) row.enabled = p.enabled === true;
      return ok({ ok: true });
    }
    if (method === "webhook.endpoint.revoke") {
      writes.push({ method, params: p });
      const at = ENDPOINTS.findIndex((endpoint) => endpoint.id === p.id);
      if (at >= 0) ENDPOINTS.splice(at, 1);
      return ok({ revoked: true });
    }
    if (method === "webhook.revoke" || method === "webhook.consumer.revoke") {
      writes.push({ method, params: p });
      return ok({ revoked: true });
    }
    return ok({});
  },
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once webhook.list has answered; a load shows its loader after 300 ms.
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))),
      state === "loading" ? 1200 : 700,
    );
    return () => window.clearTimeout(id);
  }, []);
  return (
    <GatewayContext.Provider value={gateway as never}>
      <SiteAssistProvider>
        <TooltipProvider>
          <HeaderSearchProvider>
            <MemoryRouter initialEntries={["/admin/webhooks"]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                <Webhooks />
              </div>
              <Toaster />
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
