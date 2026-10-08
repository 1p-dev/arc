/**
 * The forms-3 gallery: the faults of the second live check (planning/ui-cards/lanes/live-check-2.md) that lane
 * cards-forms-3 owns, drawn by the real surface (`UiSurface`, the engine, the binding and the registry) in the
 * chat's card frame. Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/`
 * at `/dev-cards/gallery-forms-3.html`. Shot by `gallery-forms-3.shoot.mjs`.
 *
 * - `enter`: the live three-step form (chat 355b0c4b, `ui_gnojzcyj2rjxidkfvclj`); Enter moves it on and focus
 *   lands in the next field (DECISIONS 43, 51). The line under it names the focused element after every key.
 *
 * `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles/tokens.css";
import "../src/components/ui-cards/styles/surfaces.css";
import "../src/components/ui-cards/styles/chat.css";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");
const shows = (section: string) => !only || only.includes(section);

/** The live form's spec, as `ui.cards.get` returned it on mai (the `form` template, version 3). */
const FORM_SPEC: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["field-0", "field-1", "field-2"], title: "A few details", submitLabel: "Send answers", allowSkip: true },
    { id: "field-0", component: "TextField", label: "Your name", required: true, placeholder: "What should I call you?", variant: "shortText", value: { path: "/answers/name" } },
    { id: "field-1", component: "TextField", label: "Your city", required: true, placeholder: "City", variant: "shortText", value: { path: "/answers/city" } },
    { id: "field-2", component: "TextField", label: "Your favourite colour", required: true, placeholder: "Colour", variant: "shortText", value: { path: "/answers/favourite_colour" } },
  ],
};

function record(uiId: string, spec: CardSpec, data: Record<string, unknown>, over: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "easy-chat@1",
    uiId,
    sessionKey: "agent:main:aa:gallery",
    projectId: null,
    title: "Tell me about yourself",
    spec,
    data,
    finalActions: ["submit"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-10-08T11:05:30.910Z",
    updatedAt: "2026-10-08T11:05:30.910Z",
    answeredEntryId: null,
    ...over,
  };
}

const narrow = () => window.matchMedia("(max-width: 767px)").matches;

/** The card as the chat frames a form (chat/UiCardEntry.tsx: `ui-card uc-mount uc-frame`), compact on a phone. */
function Framed({ card, onAction }: { card: CardRecord; onAction: (press: UiPress) => void }) {
  const [compact, setCompact] = useState(narrow);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 767px)");
    const change = () => setCompact(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return (
    <div className="ui-card uc-mount uc-frame" data-ui-cards="mount" data-ui-id={card.uiId} data-state={card.state} data-frame="frame">
      <UiSurface card={card} onAction={onAction} readOnly={card.state !== "open"} density={compact ? "compact" : "comfortable"} live />
    </div>
  );
}

/** What has focus, in words: a field's label, a button's name, or the tag. */
function focusName(): string {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return "the page (body)";
  const label = (el as HTMLInputElement).labels?.[0]?.innerText?.replace(/\s*\*$/, "").trim() ?? el.getAttribute("aria-label") ?? el.innerText?.trim();
  return `${el.tagName.toLowerCase()} "${label ?? ""}"`;
}

function FocusLog({ presses }: { presses: UiPress[] }) {
  const [focus, setFocus] = useState(focusName);
  useEffect(() => {
    const update = () => setFocus(focusName());
    // Focus that leaves without landing anywhere (a field inside a step turned inert) shows as the body.
    const left = () => setTimeout(update, 0);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", left);
    return () => {
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", left);
    };
  }, []);
  const last = presses.at(-1);
  return (
    <p className="g-log" data-focus-log>
      focus: {focus}
      {last ? `\nsent: ${last.name} ${JSON.stringify(last.values)}` : ""}
    </p>
  );
}

function Section({ name, note, children }: { name: string; note: string; children: ReactNode }) {
  return (
    <section className="g-section g-chat" data-section={name}>
      <p className="g-label">
        {name}
        <small>{note}</small>
      </p>
      {children}
    </section>
  );
}

function EnterSection() {
  const [presses, setPresses] = useState<UiPress[]>([]);
  return (
    <Section name="enter" note="the live three-step form; Enter moves on and focus lands in the next field">
      <Framed card={record("ui_gnojzcyj2rjxidkfvclj", FORM_SPEC, { answers: { name: "", city: "", favourite_colour: "" } })} onAction={(press) => setPresses((all) => [...all, press])} />
      <FocusLog presses={presses} />
    </Section>
  );
}

function Gallery() {
  useEffect(() => {
    document.body.dataset.galleryReady = "true";
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Cards gallery: forms-3</h1>
      </div>
      {shows("enter") ? <EnterSection /> : null}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
