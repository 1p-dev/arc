/**
 * The forms-3 gallery: the faults of the second live check (planning/ui-cards/lanes/live-check-2.md) that lane
 * cards-forms-3 owns, drawn by the real surface (`UiSurface`, the engine, the binding and the registry) in the
 * chat's card frame. Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/`
 * at `/dev-cards/gallery-forms-3.html`. Shot by `gallery-forms-3.shoot.mjs`.
 *
 * - `enter`: the live three-step form (chat 355b0c4b, `ui_gnojzcyj2rjxidkfvclj`); Enter moves it on and focus
 *   lands in the next field (DECISIONS 43, 51). The line under it names the focused element after every key.
 * - `draft`: the same form and a Connect Stripe form with a VaultField, inside a wrapper that draws a different
 *   parent tree at the phone width (as ChatArtifactWorkspace draws a different Thread), so crossing the width
 *   remounts the cards as it does in the chat. The line under them shows the mounts and what sessionStorage
 *   holds under `uc-draft:`.
 * - `viewer`: a card with two pictures above the composer's own text input (`ComposerTextInput`) under an
 *   assistant-ui external store. `window.__startReply()` starts a reply the way a second tab's send or a teammate's
 *   report does, without touching focus; Esc in the composer stops it. The line under it says whether the reply
 *   runs, how often it was stopped, whether the viewer is open and where focus is. Pictures are
 *   `https://images.example.com/demo/*.png`, which the shooter serves.
 *
 * `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, ComposerPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import "../src/index.css";
import "../src/components/ui-cards/styles/tokens.css";
import "../src/components/ui-cards/styles/surfaces.css";
import "../src/components/ui-cards/styles/chat.css";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import Card from "../src/components/ui-cards/components/Card";
import Image from "../src/components/ui-cards/components/Image";
import { ComposerTextInput } from "../src/components/assistant-ui/thread/composer-input";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");
const shows = (section: string) => !only || only.includes(section);

/** The live form's spec, as `ui.cards.get` returned it on mai (the form shown before recipes, version 3). */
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
    catalogue: "player-one-chat@1",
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

/** The vault capture stands in for the host's: the secret goes nowhere, the field says it was stored. */
const stageSecret = async () => ({ ok: true });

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
      <UiSurface card={card} onAction={onAction} readOnly={card.state !== "open"} density={compact ? "compact" : "comfortable"} captureSecret={stageSecret /* secret-scan-ok: the host service, not a value */} live />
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

const VAULT_SPEC: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "FormFlow", action: { event: { name: "connect" } }, children: ["body"], title: "Connect Stripe", submitLabel: "Connect" },
    { id: "body", component: "Column", children: ["who", "secret"] },
    { id: "who", component: "TextField", label: "Account name", required: true, placeholder: "Acme Ltd", variant: "shortText", value: { path: "/account" } },
    { id: "secret", component: "VaultField", label: "Secret key", kind: "api-key", required: true, value: { path: "/__vault/stripe_secret" } },
  ],
};

/** As ChatArtifactWorkspace: a phone draws the thread inside its tabs, a desktop inside its panels, so crossing the width remounts it. */
function WidthSwitchedTree({ children }: { children: ReactNode }) {
  const [phone, setPhone] = useState(narrow);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 767px)");
    const change = () => setPhone(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return phone ? (
    <div data-tree="phone">
      <div>{children}</div>
    </div>
  ) : (
    <section data-tree="desktop">{children}</section>
  );
}

let mounts = 0;
function MountCount() {
  useEffect(() => {
    mounts += 1;
    window.dispatchEvent(new Event("gallery-mount"));
  }, []);
  return null;
}

function DraftLog() {
  const [text, setText] = useState("");
  useEffect(() => {
    const read = () => {
      const keys = Object.keys(sessionStorage).filter((key) => key.startsWith("uc-draft:")).sort();
      setText(`mounts: ${mounts}\n` + (keys.length ? keys.map((key) => `${key} = ${sessionStorage.getItem(key)}`).join("\n") : "uc-draft: (none)"));
    };
    read();
    const timer = setInterval(read, 150);
    window.addEventListener("gallery-mount", read);
    return () => {
      clearInterval(timer);
      window.removeEventListener("gallery-mount", read);
    };
  }, []);
  return (
    <p className="g-log" data-draft-log>
      {text}
    </p>
  );
}

function DraftSection() {
  const [presses, setPresses] = useState<UiPress[]>([]);
  const keep = (press: UiPress) => setPresses((all) => [...all, press]);
  return (
    <Section name="draft" note="a half-filled form across the phone width and a reload; the secret is never kept">
      <WidthSwitchedTree>
        <MountCount />
        <Framed card={record("ui_draftgalleryform0001", FORM_SPEC, { answers: { name: "", city: "", favourite_colour: "" } })} onAction={keep} />
        <div style={{ height: 16 }} />
        <Framed card={record("ui_draftgalleryvault001", VAULT_SPEC, { account: "" }, { title: "Connect Stripe", finalActions: ["connect"] })} onAction={keep} />
      </WidthSwitchedTree>
      <DraftLog />
      {presses.length ? <p className="g-log">sent: {presses.map((press) => `${press.name} ${JSON.stringify(press.values)}`).join("\n")}</p> : null}
    </Section>
  );
}

const HOST = { onAction: () => {}, readOnly: false, density: "comfortable", live: true } as const;
const identity = (message: ThreadMessageLike) => message;

function ViewerLog({ running, stops }: { running: boolean; stops: number }) {
  const [state, setState] = useState("");
  useEffect(() => {
    const read = () => setState(`viewer: ${document.querySelector(".uc-lightbox") ? "open" : "closed"} · focus: ${focusName()}`);
    read();
    const timer = setInterval(read, 100);
    return () => clearInterval(timer);
  }, []);
  return (
    <p className="g-log" data-viewer-log>
      reply: {running ? "running" : "not running"} · stopped {stops} time{stops === 1 ? "" : "s"}
      {"\n"}
      {state}
    </p>
  );
}

function ViewerSection() {
  const [running, setRunning] = useState(false);
  const [stops, setStops] = useState(0);
  useEffect(() => {
    (window as unknown as { __startReply: () => void }).__startReply = () => setRunning(true);
  }, []);
  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages: [],
    isRunning: running,
    convertMessage: identity,
    onNew: async () => {},
    onCancel: async () => {
      setRunning(false);
      setStops((n) => n + 1);
    },
  });
  return (
    <Section name="viewer" note="a reply starts while a picture is open full screen; Esc is the viewer's">
      <AssistantRuntimeProvider runtime={runtime}>
        <div className="ui-card">
          <Card {...HOST} id="stay">
            <Image {...HOST} id="room" url="https://images.example.com/demo/food-at-ember-rye.png" description="Ember and Rye, the dining room" variant="smallFeature" />
            <Image {...HOST} id="dish" url="https://images.example.com/demo/crispy-squid.png" description="Crispy squid" variant="smallFeature" />
          </Card>
        </div>
        <ComposerPrimitive.Root>
          <ComposerTextInput
            placeholder="Write to Mai"
            autoFocus
            style={{ display: "block", width: "100%", marginTop: 16, padding: "10px 12px", borderRadius: 16, border: "1px solid hsl(var(--border))", background: "hsl(var(--background))", font: "400 15px/1.5 Inter, system-ui, sans-serif", resize: "none" }}
          />
        </ComposerPrimitive.Root>
        <ViewerLog running={running} stops={stops} />
      </AssistantRuntimeProvider>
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
      {shows("draft") ? <DraftSection /> : null}
      {shows("viewer") ? <ViewerSection /> : null}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
