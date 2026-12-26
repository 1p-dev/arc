/**
 * The kind pages' gallery (the routing experience, section 05, lane 7): every kind's page on the routing list, the real
 * pages over a fake gateway that keeps what `routing.kind.order.set`, `routing.model.setSwitch` and `routing.kind.reset`
 * write, so a move shows. The example instance is the mockups': a Claude subscription, a ChatGPT subscription, Player
 * One's included provider and an OpenAI API key, with a Google AI key signed out and providers never connected (which
 * draw no row). `?page=decision|web-search|images|vision|voice-speaks|voice-text|voice-calls|embedding`,
 * `&theme=dark`; the three voice pages are Admin > Voice > Services with one row's lists open.
 * `window.__writes` lists the writes, for the shooter. Served by `vite` from `ui/` at `/dev-cards/gallery-kind-pages.html`;
 * `gallery-kind-pages.shoot.mjs` shoots it on a runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Binary, Globe, Scale } from "lucide-react";
import "../src/index.css";
import PageHeader from "../src/components/PageHeader";
import { DecisionModelsSection } from "../src/components/settings/DecisionModelsSection";
import { MemoryModelsSection } from "../src/components/settings/MemoryModelsSection";
import { WebSearchSection } from "../src/components/settings/WebSearchSection";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { PurposeListRow, PurposeProvider } from "../src/gateway/modelPurposesApi";
import { GatewayContext } from "../src/gateway/store";
import AdminRouting from "../src/pages/admin/AdminRouting";
import AdminVoice from "../src/pages/admin/AdminVoice";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const pageName = params.get("page") ?? "images";
document.documentElement.classList.toggle("dark", theme === "dark");

const row = (r: Partial<PurposeListRow> & Pick<PurposeListRow, "key" | "provider" | "name">): PurposeListRow => ({
  usable: true,
  placed: false,
  decidedBy: "nothing",
  ...r,
});

type Lists = { routable: PurposeListRow[]; notRoutable: PurposeListRow[]; off: PurposeListRow[]; customised: boolean };
const lists = (
  routable: PurposeListRow[],
  notRoutable: PurposeListRow[] = [],
  customised = false,
  off: PurposeListRow[] = [],
): Lists => ({
  routable,
  notRoutable,
  off,
  customised,
});

// Each kind's rows, as `models.purposes` answers them. A provider never connected is in the answer and draws no row.
const KINDS: Record<string, Lists> = {
  judgement: lists(
    [
      row({ key: "typesafe/jev-1.13", provider: "typesafe", id: "jev-1.13", name: "Jev 1.13", label: "TypeSafe", accountKind: "api", billing: "pay_per_use", placed: true }),
      row({ key: "openai/gpt-6-luna", provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna Decisions", accountKind: "api", billing: "pay_per_use" }),
      row({ key: "google/gemini-decision-1", provider: "google", id: "gemini-decision-1", name: "Gemini Decision 1", accountKind: "api", billing: "pay_per_use", usable: false, reason: "unavailable" }),
      row({ key: "mistral/decide-1", provider: "mistral", id: "decide-1", name: "Mistral Decide", accountKind: "api", billing: "pay_per_use", usable: false, reason: "not-connected" }),
    ],
    [row({ key: "openrouter/microsoft/decision-1", provider: "openrouter", id: "microsoft/decision-1", name: "Microsoft Decision-1", accountKind: "api", billing: "pay_per_use", decidedBy: "blocked", placed: true })],
    true,
  ),
  "web-search": lists(
    [
      row({ key: "gemini", provider: "google", settingId: "gemini", name: "Gemini 3.8 Flash", label: "Google AI", accountKind: "api", billing: "pay_per_use", usable: false, reason: "unavailable" }),
      row({ key: "openai", provider: "openai", name: "GPT-5 search", label: "OpenAI", accountKind: "api", billing: "pay_per_use" }),
      row({ key: "perplexity", provider: "perplexity", name: "Perplexity", label: "Perplexity", accountKind: "api", billing: "pay_per_use", usable: false, reason: "not-connected" }),
      row({ key: "duckduckgo", provider: "duckduckgo", name: "DuckDuckGo", label: "DuckDuckGo", billing: "free" }),
    ],
    [],
  ),
  "image-generation": lists(
    [
      row({ key: "openai-codex/gpt-image-2", provider: "openai-codex", id: "gpt-image-2", name: "gpt-image-2", label: "ChatGPT", accountKind: "subscription", billing: "in_your_plan" }),
      row({ key: "google/gemini-image", provider: "google", id: "gemini-image", name: "Gemini image", label: "Google AI", accountKind: "subscription", billing: "plan_can_cost_extra" }),
      row({ key: "xai/grok-image", provider: "xai", id: "grok-image", name: "Grok image", accountKind: "api", billing: "pay_per_use", usable: false, reason: "not-connected" }),
    ],
    [row({ key: "openai/gpt-image-1", provider: "openai", id: "gpt-image-1", name: "gpt-image-1", label: "OpenAI API key", accountKind: "api", billing: "pay_per_use", decidedBy: "account" })],
    true,
    // Turned off for making images (Frank, 2026-11-15): in neither list, at the foot of the page.
    [
      row({ key: "openai/dall-e-3", provider: "openai", id: "dall-e-3", name: "DALL·E 3", label: "OpenAI API key", accountKind: "api", billing: "pay_per_use", decidedBy: "off", usable: false, placed: true }),
      row({ key: "google/imagen-4", provider: "google", id: "imagen-4", name: "Imagen 4", label: "Google AI", accountKind: "subscription", billing: "plan_can_cost_extra", decidedBy: "off", usable: false, placed: true }),
    ],
  ),
  "image-description": lists(
    [
      row({ key: "anthropic/claude-sonnet-5", provider: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5", label: "Claude", accountKind: "subscription", billing: "in_your_plan" }),
      row({ key: "openai-codex/gpt-5", provider: "openai-codex", id: "gpt-5", name: "GPT-5", label: "ChatGPT", accountKind: "subscription", billing: "in_your_plan" }),
    ],
    [row({ key: "openai/gpt-5", provider: "openai", id: "gpt-5", name: "GPT-5", label: "OpenAI API key", accountKind: "api", billing: "pay_per_use", decidedBy: "account" })],
  ),
  "video-description": lists(
    [row({ key: "google/gemini-3.8-flash", provider: "google", id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", label: "Google AI", accountKind: "api", billing: "pay_per_use", usable: false, reason: "unavailable" })],
    [],
  ),
  "pdf-reading": lists(
    [
      row({ key: "anthropic/claude-sonnet-5", provider: "anthropic", id: "claude-sonnet-5", name: "Claude Sonnet 5", label: "Claude", accountKind: "subscription", billing: "in_your_plan" }),
      row({ key: "openai-codex/gpt-5", provider: "openai-codex", id: "gpt-5", name: "GPT-5", label: "ChatGPT", accountKind: "subscription", billing: "in_your_plan" }),
    ],
    [row({ key: "openai/gpt-5", provider: "openai", id: "gpt-5", name: "GPT-5", label: "OpenAI API key", accountKind: "api", billing: "pay_per_use", decidedBy: "account" })],
  ),
  transcription: lists(
    [
      row({ key: "player-one-voice/whisper-large-v3-turbo", provider: "player-one-voice", id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo", label: "Player One Voice", accountKind: "included", billing: "included" }),
      row({ key: "openai/gpt-4o-transcribe", provider: "openai", id: "gpt-4o-transcribe", name: "gpt-4o-transcribe", label: "OpenAI API key", accountKind: "api", billing: "pay_per_use" }),
    ],
    [row({ key: "elevenlabs/scribe-v2", provider: "elevenlabs", id: "scribe-v2", name: "Scribe v2", label: "ElevenLabs", accountKind: "api", billing: "pay_per_use", decidedBy: "blocked", usable: false, reason: "unavailable" })],
  ),
  "spoken-replies": lists(
    [
      row({ key: "openai", provider: "openai", name: "OpenAI", label: "OpenAI", accountKind: "api", billing: "pay_per_use" }),
      row({ key: "microsoft", provider: "microsoft", name: "Microsoft", label: "Microsoft", billing: "free" }),
      row({ key: "elevenlabs", provider: "elevenlabs", name: "ElevenLabs", label: "ElevenLabs", accountKind: "api", billing: "pay_per_use", usable: false, reason: "not-connected" }),
    ],
    [],
  ),
  "live-voice": lists(
    [
      row({ key: "openai", provider: "openai", name: "OpenAI", label: "OpenAI", accountKind: "api", billing: "pay_per_use" }),
      row({ key: "elevenlabs", provider: "elevenlabs", name: "ElevenLabs", label: "ElevenLabs", accountKind: "api", billing: "pay_per_use", usable: false, reason: "unavailable" }),
    ],
    [],
  ),
  embedding: lists(
    [
      row({ key: "openai/text-embedding-3-small", provider: "openai", id: "text-embedding-3-small", name: "text-embedding-3-small", label: "OpenAI API key", accountKind: "api", billing: "pay_per_use" }),
      row({ key: "gemini/gemini-embedding-2", provider: "google", settingId: "gemini", id: "gemini-embedding-2", name: "Gemini Embedding 2", label: "Google AI", accountKind: "api", billing: "pay_per_use", usable: false, reason: "switched-off" }),
    ],
    [row({ key: "local/embeddinggemma-300m", provider: "local", id: "embeddinggemma-300m", name: "EmbeddingGemma 300M", label: "On this machine", billing: "free", decidedBy: "blocked" })],
  ),
};
const INITIAL = structuredClone(KINDS);

/** OpenAI's models for a voice job, its pick saved where `current` names one. */
const voice = (rows: Array<{ id: string; name: string; tagline?: string }>, def: string, current?: string): PurposeProvider => ({
  provider: "openai",
  label: "OpenAI",
  rows,
  default: def,
  usable: true,
  accountKind: "api",
  ...(current ? { current: { saved: current, row: current, status: "current" as const } } : {}),
});
const SPEECH_MODELS = [
  { id: "gpt-4o-mini-tts", name: "gpt-4o-mini-tts", tagline: "Fast, takes speaking instructions" },
  { id: "tts-1", name: "tts-1" },
  { id: "tts-1-hd", name: "tts-1-hd" },
];

const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
// A row as it was when it was turned off, as the runtime keeps its switch from before: Turn back on with none puts it
// back as it was.
const beforeOff = new Map<string, { place: "routable" | "notRoutable"; row: PurposeListRow }>();
(window as unknown as { __writes: typeof writes }).__writes = writes;

function applyWrite(method: string, p: Record<string, unknown>) {
  const kind = p.kind as string;
  const state = KINDS[kind];
  if (!state) return;
  const all = [...state.routable, ...state.notRoutable, ...state.off];
  const byKey = new Map(all.map((r) => [r.key, r]));
  if (method === "routing.kind.reset") {
    KINDS[kind] = structuredClone(INITIAL[kind]);
    return;
  }
  if (method === "routing.kind.order.set") {
    const order = (p.order as string[]).filter((key) => byKey.has(key));
    const rest = state.routable.filter((r) => !order.includes(r.key));
    KINDS[kind] = { ...state, routable: [...order.map((key) => byKey.get(key)!), ...rest], customised: true };
    return;
  }
  if (method === "routing.model.setSwitch") {
    const key = p.modelKey as string;
    const moved = byKey.get(key);
    if (!moved) return;
    const routable = state.routable.filter((r) => r.key !== key);
    const notRoutable = state.notRoutable.filter((r) => r.key !== key);
    const off = state.off.filter((r) => r.key !== key);
    if (p.switch === "off") {
      beforeOff.set(key, { place: state.routable.includes(moved) ? "routable" : "notRoutable", row: moved });
    }
    const offFrom = moved.switch === "always" || moved.switch === "never" ? { offFrom: moved.switch } : {};
    const back = p.switch === null && state.off.includes(moved) ? beforeOff.get(key) : undefined;
    KINDS[kind] =
      p.switch === "off"
        ? { routable, notRoutable, off: [...off, { ...moved, ...offFrom, decidedBy: "off", usable: false }], customised: true }
        : back?.place === "notRoutable"
          ? { routable, notRoutable: [...notRoutable, back.row], off, customised: true }
          : p.switch === "never"
          ? { routable, notRoutable: [...notRoutable, { ...moved, decidedBy: "blocked", usable: true }], off, customised: true }
          : { routable: [...routable, { ...moved, decidedBy: p.switch === "always" ? "allowed" : "nothing" }], notRoutable, off, customised: true };
  }
}

const gateway = {
  status: "connected",
  features: new Set<string>(),
  on: () => () => {},
  onStatus: () => () => {},
  request: async (method: string, p: Record<string, unknown> = {}) => {
    if (method === "models.purposes") {
      const answer = (kind: string) => ({ providers: [], lists: KINDS[kind] });
      return {
        ok: true,
        payload: {
          revision: 1,
          purposes: {
            judgement: answer("judgement"),
            "web-search": answer("web-search"),
            "image-generation": answer("image-generation"),
            "image-description": answer("image-description"),
            "video-description": answer("video-description"),
            transcription: answer("transcription"),
            speech: { providers: [voice(SPEECH_MODELS, "gpt-4o-mini-tts")], lists: KINDS["spoken-replies"] },
            narration: { providers: [voice(SPEECH_MODELS, "gpt-4o-mini-tts", "tts-1-hd")] },
            "realtime-transcription": { providers: [voice([{ id: "gpt-4o-transcribe", name: "gpt-4o-transcribe" }, { id: "gpt-4o-mini-transcribe", name: "gpt-4o-mini-transcribe" }], "gpt-4o-mini-transcribe")] },
            "realtime-voice": { providers: [voice([{ id: "gpt-realtime", name: "gpt-realtime" }], "gpt-realtime")] },
            "audio-description": { providers: [] },
            embedding: {
              providers: [
                { provider: "openai", rows: [{ id: "text-embedding-3-small", name: "Text Embedding 3 Small" }], default: "text-embedding-3-small", usable: true, accountKind: "api" },
                { provider: "google", settingId: "gemini", rows: [{ id: "gemini-embedding-2", name: "Gemini Embedding 2" }], default: "gemini-embedding-2", usable: false, reason: "switched-off", accountKind: "api" },
              ],
              lists: KINDS.embedding,
            },
          },
          liveVoice: { lists: KINDS["live-voice"] },
          pdfReading: { lists: KINDS["pdf-reading"] },
        },
      };
    }
    if (method === "config.get") return { ok: true, payload: { hash: "h", config: {} } };
    if (method.startsWith("routing.")) {
      writes.push({ method, params: p });
      applyWrite(method, p);
    }
    return { ok: true, payload: {} };
  },
};

/** A Settings page's frame for the pages Settings.tsx draws (Decision Models, Embedding Models) and Agent Models' tab. */
function Frame({ icon, title, description, children }: { icon: typeof Scale; title: string; description: string; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-4xl space-y-6 px-[var(--page-gutter)] py-10">
      <PageHeader icon={icon} title={title} description={description} />
      {children}
    </div>
  );
}

const PAGES: Record<string, { route?: string; body: ReactNode }> = {
  decision: {
    body: (
      <Frame icon={Scale} title="Decision Models" description="The models the decide tool asks typed questions with, answered with probabilities, in the order they are tried when a call names none.">
        <DecisionModelsSection />
      </Frame>
    ),
  },
  "web-search": {
    body: (
      <Frame icon={Globe} title="Agent Models: Web Search" description="The model your agents search the web with. Each search provider runs one model, on its provider's connection.">
        <WebSearchSection />
      </Frame>
    ),
  },
  embedding: {
    body: (
      <Frame icon={Binary} title="Embedding Models" description="The models that turn text into embeddings, lists of numbers that let text be compared by meaning, in the order they are tried for a new search index.">
        <MemoryModelsSection />
      </Frame>
    ),
  },
  images: { route: "/admin/routing/other/images", body: <AdminRouting /> },
  vision: { route: "/admin/routing/other/vision", body: <AdminRouting /> },
  "voice-speaks": { route: "/admin/voice/services?open=speaks", body: <AdminVoice /> },
  "voice-text": { route: "/admin/voice/services?open=text", body: <AdminVoice /> },
  "voice-calls": { route: "/admin/voice/services?open=allowed", body: <AdminVoice /> },
};

function Gallery() {
  const page = PAGES[pageName] ?? PAGES.images;
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    // The pages draw once models.purposes has answered.
    const id = window.setTimeout(() => void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready))), 700);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <GatewayContext.Provider value={gateway as never}>
      <SiteAssistProvider>
        <TooltipProvider>
          <MemoryRouter initialEntries={[page.route ?? "/"]}>
            <div data-gallery-page={pageName} className="h-[100dvh] bg-background text-foreground">
              {page.route ? page.body : <div className="page-backdrop h-full overflow-auto">{page.body}</div>}
            </div>
          </MemoryRouter>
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
