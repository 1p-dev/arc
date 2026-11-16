/**
 * The Phone lines page's gallery (Admin › Communications › Phone lines, `/admin/phone-lines`): the real page over a
 * fake gateway that answers the runtime's `phoneLine.*` methods, so Test, Edit, Remove and Hang up show. The example
 * instance has a ready line with number rules and a recipe, a line that needs registering again, and a page of calls
 * with a live one, an outbound one the operator ended and one the provider ended.
 *
 * `?state=full|empty|nocalls|error|missing|loading`, `&theme=dark`. `window.__writes` lists the writes, for the
 * shooter. Served by `vite` from `ui/` at `/dev-cards/gallery-phone-lines-page.html`;
 * `gallery-communications.shoot.mjs` shoots it on a runner. Nothing here ships.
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
import AdminPhoneLines from "../src/pages/admin/AdminPhoneLines";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
document.documentElement.classList.toggle("dark", theme === "dark");

const PUBLIC = "https://tenant.example.test";
const now = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;

const FRONT_DESK = {
  lineId: "line_7a1c3e9f0b2d",
  agentId: "main",
  name: "Front desk",
  provider: "vapi",
  mode: "brain",
  numbers: ["+442079460000"],
  operatorNumbers: ["+447700900000"],
  keyPrefix: "ek_4f9a2c…",
  status: "ready",
  controlActions: ["say", "end"],
  control: { url: "{{controlUrl}}", actions: { say: { type: "say" }, end: { type: "end-call" } } },
  flushToken: "<flush />",
  callerChats: "per-caller",
  bindings: [
    { number: "+447700900123", chat: "main" },
    { number: "+447700900456", chat: "per-call" },
  ],
  modelUrl: `${PUBLIC}/v1`,
  webhookUrl: `${PUBLIC}/webhooks/line_7a1c3e9f0b2d`,
  createdAt: "2026-09-03T10:00:00.000Z",
};

const OLD_LINE = {
  lineId: "line_c0d4e5f6a7b8",
  agentId: "support",
  provider: "vapi",
  mode: "brain",
  numbers: [],
  operatorNumbers: [],
  keyPrefix: "ek_b81d07…",
  status: "re-register",
  reason: "This line was registered before its secrets moved to the vault; remove it and register it again.",
  controlActions: [],
  callerChats: "per-call",
  bindings: [],
};

const CALLS = [
  {
    id: "call_live",
    lineId: FRONT_DESK.lineId,
    lineName: "Front desk",
    direction: "inbound",
    from: "+447700900001",
    to: "+442079460000",
    startedAt: now - 95_000,
    lastTurnAt: now - 5_000,
    sessionKey: `agent:main:telephony:${FRONT_DESK.lineId}:direct:+447700900001`,
    live: true,
  },
  {
    id: "call_out",
    lineId: FRONT_DESK.lineId,
    lineName: "Front desk",
    direction: "outbound",
    from: "+442079460000",
    to: "+447700900002",
    startedAt: now - 3 * HOUR,
    endedAt: now - 3 * HOUR + 272_000,
    durationMs: 272_000,
    outcome: "operator-hung-up",
    sessionKey: "agent:main:main",
    live: false,
  },
  {
    id: "call_caller",
    lineId: FRONT_DESK.lineId,
    lineName: "Front desk",
    direction: "inbound",
    from: "+447700900003",
    to: "+442079460000",
    startedAt: now - 26 * HOUR,
    endedAt: now - 26 * HOUR + 61_000,
    durationMs: 61_000,
    outcome: "caller-hung-up",
    sessionKey: `agent:main:telephony:${FRONT_DESK.lineId}:direct:+447700900003`,
    live: false,
  },
  {
    id: "call_provider",
    lineId: FRONT_DESK.lineId,
    lineName: "Front desk",
    direction: "inbound",
    from: "+447700900004",
    to: "+442079460000",
    startedAt: now - 6 * 24 * HOUR,
    endedAt: now - 6 * 24 * HOUR + 65_000,
    durationMs: 65_000,
    outcome: "provider-ended",
    providerReason: "twilio-connection-failed",
    sessionKey: `agent:main:telephony:${FRONT_DESK.lineId}:direct:+447700900004`,
    live: false,
  },
];

const TEST_RESULT = {
  lineId: FRONT_DESK.lineId,
  ok: false,
  checks: [
    { check: "public URL", ok: true, detail: `${PUBLIC}/v1 and the webhook` },
    { check: "secrets in the vault", ok: true, detail: "the key and the webhook secret are vault items" },
    { check: "line key", ok: true, detail: "ek_4f9a2c… is active" },
    { check: "webhook subscription", ok: true, detail: "subscribed" },
    { check: "webhook callback", ok: false, detail: "not armed; restart the runtime or register the line again" },
    { check: "control recipe", ok: true, detail: "say and end" },
  ],
};

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;

const ok = (payload: unknown) => ({ ok: true, payload });
const never = new Promise<never>(() => {});
let lines = state === "full" || state === "nocalls" ? [FRONT_DESK, OLD_LINE] : [];

const gateway = {
  status: "connected",
  error: null,
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (state === "loading" && (method === "phoneLine.list" || method === "phoneLine.calls")) return never;
    if (state === "missing" && method.startsWith("phoneLine.")) return { ok: false, error: { message: `unknown method: ${method}` } };
    if (method === "phoneLine.list") {
      if (state === "error") return { ok: false, error: { message: "The phone line store did not answer." } };
      return ok({ lines });
    }
    if (method === "phoneLine.calls") {
      if (state === "error") return { ok: false, error: { message: "The call log did not answer." } };
      return ok({ calls: state === "full" ? CALLS : [] });
    }
    if (method === "phoneLine.test") {
      writes.push({ method, params: p });
      await new Promise((resolve) => setTimeout(resolve, 150));
      return ok(TEST_RESULT);
    }
    if (method === "phoneLine.update") {
      writes.push({ method, params: p });
      const line = { ...FRONT_DESK, ...(typeof p.name === "string" ? { name: p.name } : {}) };
      return ok({ line, changed: Object.keys(p).filter((key) => key !== "lineId") });
    }
    if (method === "phoneLine.remove") {
      writes.push({ method, params: p });
      lines = lines.filter((line) => line.lineId !== p.lineId);
      return ok({ removed: true, lineId: p.lineId });
    }
    if (method === "phoneLine.end") {
      writes.push({ method, params: p });
      return ok({ ended: true });
    }
    return ok({});
  },
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once phoneLine.list and phoneLine.calls have answered; a load shows its loader after 300 ms.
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
            <MemoryRouter initialEntries={["/admin/phone-lines"]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                <AdminPhoneLines />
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
