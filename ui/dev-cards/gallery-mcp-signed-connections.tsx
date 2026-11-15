/**
 * The MCP page's gallery for its Signed connections section (Admin › Communications › MCP, `/admin/mcp`): the real
 * page over a fake gateway that answers `apikeys.list` and `signedRequests.status`, `.destination.set` and
 * `.destination.remove` the way the runtime does (every call answers the whole status), so a switch, a save or a
 * removal shows. The example instance has three services: Meme with its MCP server, a second service with a server
 * on a long address, and one switched off with no server.
 *
 * `?state=full|empty|unavailable|error|loading|offline`, `&theme=dark`. `error` refuses every read until
 * `window.__heal()` is called, so Try again can be shot (StrictMode reads twice on mount, so a count would not do).
 * `window.__writes` lists the writes and `window.__reads` the reads, for the shooter. Served by `vite` from
 * `ui/` at `/dev-cards/gallery-mcp-signed-connections.html`; `gallery-mcp-signed-connections.shoot.mjs` shoots it
 * on a runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Toaster } from "sonner";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { GatewayContext } from "../src/gateway/store";
import Mcp from "../src/pages/Mcp";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "full";
document.documentElement.classList.toggle("dark", theme === "dark");

type Destination = {
  id: string;
  label: string;
  origin: string;
  pathPrefixes: string[];
  profile: string;
  enabled: boolean;
  mcpServers: Array<{ name: string; url: string }>;
};

// Made-up identity values in the runtime's shapes: a hex key ID and a base64url public key. Neither is a secret.
const INSTANCE =
  state === "unavailable"
    ? { unavailable: true }
    : { keyId: "7c41e0d2".repeat(8), publicKey: `MCowBQYDK2VwAyEA${"q7Zr2wXkPm9TfL4c".repeat(2)}` };

let destinations: Destination[] =
  state === "empty"
    ? []
    : state === "unavailable"
      ? [
          {
            id: "meme",
            label: "Meme",
            origin: "https://us.meme.1p.dev",
            pathPrefixes: ["/owner/", "/v1/"],
            profile: "meme-owner-v1",
            enabled: true,
            mcpServers: [{ name: "meme", url: "https://us.meme.1p.dev/owner/mcp" }],
          },
        ]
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
          {
            id: "studio",
            label: "Studio renders",
            origin: "https://render-farm.eu-west.studio-renders.example.com",
            pathPrefixes: ["/api/v2/jobs/", "/api/v2/assets/", "/hooks/"],
            profile: "meme-owner-v1",
            enabled: true,
            mcpServers: [{ name: "studio", url: "https://render-farm.eu-west.studio-renders.example.com/api/v2/mcp" }],
          },
          {
            id: "partner",
            label: "Partner analytics",
            origin: "https://api.partner.example",
            pathPrefixes: ["/reports/"],
            profile: "meme-owner-v1",
            enabled: false,
            mcpServers: [],
          },
        ];

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
const reads: string[] = [];
let healed = state !== "error";
Object.assign(window, { __writes: writes, __reads: reads, __heal: () => (healed = true) });

const status = () => ({ ok: true, payload: { instance: INSTANCE, destinations, profiles: ["meme-owner-v1"] } });
const never = new Promise<never>(() => {});

const gateway = {
  status: state === "offline" ? "disconnected" : "connected",
  error: null,
  httpBaseUrl: "https://mai.example.net",
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "apikeys.list") return { ok: true, payload: { keys: [] } };
    if (method === "signedRequests.status") {
      reads.push(method);
      if (state === "loading") return never;
      if (!healed) {
        return { ok: false, error: { code: "UNAVAILABLE", message: "The config could not be read just now. Try again." } };
      }
      return status();
    }
    if (method === "signedRequests.destination.set") {
      writes.push({ method, params: p });
      const { mcpPath, ...fields } = p as Omit<Destination, "mcpServers"> & { mcpPath?: string | null };
      const before = destinations.find((row) => row.id === fields.id);
      const mcpServers =
        mcpPath === undefined
          ? (before?.mcpServers ?? [])
          : mcpPath
            ? [{ name: fields.id, url: new URL(mcpPath, fields.origin).toString() }]
            : [];
      const next = { ...fields, mcpServers };
      destinations = before ? destinations.map((row) => (row.id === fields.id ? next : row)) : [...destinations, next];
      return status();
    }
    if (method === "signedRequests.destination.remove") {
      writes.push({ method, params: p });
      destinations = destinations.filter((row) => row.id !== p.id);
      return status();
    }
    return { ok: true, payload: {} };
  },
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The section draws once signedRequests.status has answered; a load shows its skeleton after 300 ms.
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
            <MemoryRouter initialEntries={["/admin/mcp/signed-connections"]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                <Mcp />
              </div>
              <Toaster position="bottom-right" />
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
