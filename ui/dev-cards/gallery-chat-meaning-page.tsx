/**
 * The Search chats by meaning page's gallery (Admin › Memory › Search chats by meaning, `/admin/chat-meaning`): the
 * real page over a fake gateway that answers `chatMeaning.status`, `models.purposes` and the two writes, so the switch
 * and the rebuild show. The example instance is built on Gemini Embedding 2 with 8,422 chat titles and summaries.
 *
 * `?state=off|starting|embedding|done|done-unknown|paused-account|paused-turned-off|paused-ignored|paused-off-and-ignored|paused-failed|paused-index|rebuild|loading|error`,
 * `&theme=dark`. `window.__writes` lists the writes, for the shooter. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-chat-meaning-page.html`; `gallery-chat-meaning.shoot.mjs` shoots it on a runner. Nothing here
 * ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import type { ChatMeaningStatus } from "../src/gateway/chatMeaningApi";
import { GatewayContext } from "../src/gateway/store";
import AdminChatMeaning from "../src/pages/admin/AdminChatMeaning";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const state = params.get("state") ?? "embedding";
document.documentElement.classList.toggle("dark", theme === "dark");

const MIN = 60_000;
const GEMINI = { provider: "google", model: "gemini-embedding-2", key: "gemini/gemini-embedding-2@768" };
const OPENAI = { provider: "openai", model: "text-embedding-3-small", key: "openai/text-embedding-3-small" };
const LISTS = {
  routable: [
    { key: "gemini/gemini-embedding-2", provider: "google", id: "gemini-embedding-2", name: "Gemini Embedding 2", label: "Gemini", usable: true, placed: true },
  ],
  notRoutable: [
    { key: OPENAI.key, provider: "openai", id: OPENAI.model, name: "Text Embedding 3 Small", label: "OpenAI", usable: true, placed: false },
  ],
  customised: false,
};

const ON: ChatMeaningStatus = {
  on: true,
  bound: GEMINI,
  first: { ...GEMINI, key: "gemini/gemini-embedding-2" },
  rebuildTo: null,
  serving: true,
  account: "API",
  units: 8422,
  embedded: 256,
};

function status(): ChatMeaningStatus {
  switch (state) {
    case "off":
      return { ...ON, on: false, bound: null, units: undefined, embedded: undefined };
    case "starting":
      return { ...ON, embedded: 64 };
    case "done":
      return { ...ON, embedded: 8422, lastEmbeddedAt: new Date(Date.now() - 4 * MIN).toISOString() };
    case "done-unknown":
      return { ...ON, embedded: 8422 };
    case "paused-account":
      return {
        ...ON,
        embedded: 3120,
        serving: false,
        account: undefined,
        reason:
          "The index is built on gemini-embedding-2, and Gemini is switched off on the Accounts page. Fix that on the Accounts page. An index is never moved to another model by itself.",
      };
    case "paused-turned-off":
    case "paused-ignored":
    case "paused-off-and-ignored":
      return {
        ...ON,
        first: OPENAI,
        rebuildTo: OPENAI,
        embedded: 3120,
        serving: false,
        modelOff: state === "paused-ignored" ? "ignored" : state === "paused-turned-off" ? "turned-off" : "turned-off-and-ignored",
        account: undefined,
        reason: "The index is built on gemini-embedding-2, and searching by meaning is paused.",
      };
    case "paused-failed":
      return {
        ...ON,
        embedded: 3120,
        problem: "Embedding failed on gemini-embedding-2: 429 Resource has been exhausted (e.g. check quota).",
      };
    case "paused-index":
      return { ...ON, units: undefined, embedded: undefined };
    case "rebuild":
      return {
        ...ON,
        bound: { ...OPENAI },
        first: { ...GEMINI, key: "gemini/gemini-embedding-2" },
        rebuildTo: { ...GEMINI, key: "gemini/gemini-embedding-2" },
        embedded: 8422,
        lastEmbeddedAt: new Date(Date.now() - 2 * 60 * MIN).toISOString(),
      };
    default:
      return { ...ON, ratePerMinute: 64 };
  }
}

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
(window as unknown as { __writes: typeof writes }).__writes = writes;
let current = status();

const ok = (payload: unknown) => ({ ok: true, payload });
const never = new Promise<never>(() => {});

const gateway = {
  status: "connected",
  error: null,
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "chatMeaning.status") {
      if (state === "loading") return never;
      if (state === "error") return { ok: false, error: { message: "The runtime did not answer in time." } };
      return ok({ status: current });
    }
    if (method === "models.purposes") {
      return ok({ purposes: { embedding: { lists: LISTS, providers: [] } } });
    }
    if (method === "chatMeaning.set") {
      writes.push({ method, params: p });
      current = p.on === true ? { ...status(), on: true, bound: current.bound ?? GEMINI, units: 8422, embedded: 0 } : { ...current, on: false };
      return ok({ ok: true, status: current });
    }
    if (method === "chatMeaning.rebuild") {
      writes.push({ method, params: p });
      current = { ...current, bound: GEMINI, rebuildTo: null, embedded: 0, lastEmbeddedAt: undefined };
      return ok({ ok: true, status: current });
    }
    return ok({});
  },
};

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The page draws once the status has answered; a load shows its skeleton after 300 ms.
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
            <MemoryRouter initialEntries={["/admin/chat-meaning"]}>
              <div data-gallery-state={state} className="h-[100dvh] bg-background text-foreground">
                <AdminChatMeaning />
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
