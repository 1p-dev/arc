/**
 * The "Disconnect …? Some things still use it" confirm (`DisconnectReferencesDialog`), open, in the shape mai's
 * answer had on 7 Dec 2026 (Frank's 13:14 shot): six chats with long titles and two routing places, the default order
 * and Codex's accounts. `?case=many` adds a harness agent, a cron job, more chats, a list, a rule and a setting, so the
 * list is cut with "and N more". `&theme=dark`. Every title here is made up. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-disconnect-dialog.html`; `gallery-disconnect-dialog.shoot.mjs` shoots and measures it on a
 * runner. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "../src/index.css";
import { DisconnectReferencesDialog } from "../src/components/settings/DisconnectReferencesDialog";
import type { GatewayClient } from "../src/gateway/client";
import { referencesLeftOf } from "../src/gateway/disconnectReferences";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const many = params.get("case") === "many";
document.documentElement.classList.toggle("dark", theme === "dark");

const TITLES = [
  "hey, can you make a picture of a top down laptop on a wooden desk with a coffee cup and a notebook beside it",
  "Compare the three quotes for the kitchen and tell me which one leaves out the worktop fitting and the extra sockets",
  "Draft a reply to the landlord about the boiler service date and ask whether the gas safety certificate was renewed",
  "Plan the trip to Gozo for the long weekend with ferry times, a place to eat near Xlendi and a backup if it rains",
  "Summarise this week's router logs",
  "Why did the nightly backup to the NAS take twice as long on Tuesday and Wednesday compared with the week before",
  "Turn the meeting notes from Thursday into a short list of actions with an owner and a date for each one",
  "Find a cheaper phone plan with at least 50 GB of data that works in Italy and Spain without roaming charges",
];
const chats = TITLES.slice(0, many ? 8 : 6).map((title, i) => ({ key: `agent:main:aa:gallery-chat-${i + 1}`, title }));

const references = [
  ...chats.map((chat) => ({ group: "chats", where: `chat ${chat.key} providerOverride` })),
  { group: "routing", where: "routing setting default" },
  { group: "routing", where: "routing setting harnessPool:codex" },
  ...(many
    ? [
        { group: "harnessAgents", where: "harness agent robin (codex/gpt-5.5-codex)" },
        { group: "cronJobs", where: "cron job Morning summary of overnight runs and failed checks (codex/gpt-5.5)" },
        { group: "routing", where: "routing list fast-and-cheap" },
        { group: "routing", where: "routing rule code-review-at-night" },
        { group: "settings", where: "1p.json agents.defaults.imageModel" },
      ]
    : []),
];
const counts = {
  harnessAgents: many ? 1 : 0,
  cronJobs: many ? 1 : 0,
  chats: chats.length,
  routing: many ? 4 : 2,
  settings: many ? 1 : 0,
};
const left = referencesLeftOf({
  ok: false,
  payload: {
    error: "references_left",
    message: "",
    check: { from: "codex", counts, references, more: 0, unread: [], fingerprint: "gallery" },
  },
});

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  if (method === "session_index.get") {
    const chat = chats.find((c) => c.key === p.sessionKey);
    const session = chat ? { sessionKey: chat.key, title: chat.title } : null;
    return { type: "res", id: method, ok: true, payload: { session } } as ResponseFrame;
  }
  return shellRequest(method, p);
}) as GatewayClient["request"];

function Gallery() {
  useEffect(() => {
    const id = window.setTimeout(
      () => void document.fonts.ready.then(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"))),
      700,
    );
    return () => window.clearTimeout(id);
  }, []);
  return (
    <div className="h-[100dvh] bg-background text-foreground">
      <DisconnectReferencesDialog name="family@example.com" left={left ?? null} onCancel={() => undefined} onConfirm={() => undefined} />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <MemoryRouter>
        <Gallery />
      </MemoryRouter>
    </GatewayContext.Provider>
  </StrictMode>,
);
