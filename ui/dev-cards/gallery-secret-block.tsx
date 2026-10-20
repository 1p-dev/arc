/**
 * The secret-block gallery: the long vault field (the canon's VaultField `variant: "longText"`) drawn as the chat
 * draws a card (the mount, the frame, the chat's own head, then the real `UiSurface`, engine, binding and registry)
 * between two lines of a mock reply. Every card is first stored as `ui_show` would store it, through the canon's
 * `validateCardStructure`. The page holds no key: `gallery-secret-block.shoot.mjs` generates a throwaway one at run
 * time and pastes it, or chooses a file, the way a person would.
 *
 * - `empty`: the paste target and Choose file, with the "Save permanently" offer.
 * - `held`: a key pasted: only its summary and Clear.
 * - `refused`: a file that is not text chosen: the field says so and holds nothing.
 * - `stored`: a key pasted and the form sent: "Stored in the vault", then the card answered.
 * - `answered`: drawn answered, as on a reload: the key reads back as the lock and "Saved to vault".
 * - `locked`: a field the host gave no vault name: not connected, nothing to paste into.
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-secret-block.html`.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import AnsweredTag from "../src/components/ui-cards/components/AnsweredTag";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Case = { id: string; note: string; answered?: boolean; unwired?: boolean };

const CASES: Case[] = [
  { id: "empty", note: "the paste target and Choose file" },
  { id: "held", note: "a key pasted: its summary and Clear, never the key" },
  { id: "refused", note: "a file that is not text: refused, nothing held" },
  { id: "stored", note: "pasted and sent: stored in the vault, then answered" },
  { id: "answered", note: "drawn answered, as on a reload", answered: true },
  { id: "locked", note: "no vault to reach: not connected", unwired: true },
];

const COMPONENTS = [
  { id: "root", component: "FormFlow", action: { event: { name: "save" } }, title: "Sample Banking", submitLabel: "Save to Vault", children: ["fields"] },
  { id: "fields", component: "Column", children: ["app", "key"] },
  { id: "app", component: "TextField", label: "Application ID", value: { path: "/answers/app" } },
  {
    id: "key",
    component: "VaultField",
    variant: "longText",
    kind: "private-key",
    label: "Private key",
    description: "The .pem file Sample Banking gave you when you registered the application.",
    required: true,
    persist: { name: "sample-banking-key", kind: "private-key", label: "Save permanently" },
    value: { path: "/__vault/sample-banking-key" },
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const data = { answers: { app: "4f1c2b9e-0d3a-4e57-9a61-2b7c8d9e0f1a" } };
  const stored = validateCardStructure({ components: COMPONENTS, data });
  if (!stored.ok) return { errors: stored.errors };
  const spec = stored.card as unknown as CardSpec;
  // The locked case breaks the binding after storage, as a surface with no vault capture would draw the field: the canon
  // refuses such a card, and the view must still take no key.
  const drawn = c.unwired ? { ...spec, components: spec.components.map((x) => (x.id === "key" ? { ...x, value: { path: "/answers/key" } } : x)) } : spec;
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_secretblockcase${String(serial).padStart(3, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: "Sample Banking",
      spec: drawn,
      data,
      finalActions: ["save"],
      wait: true,
      round: 1,
      revision: 1,
      state: c.answered ? "answered" : "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-20T00:00:00.000Z",
      updatedAt: "2026-10-20T00:00:00.000Z",
      answeredEntryId: c.answered ? "entry-1" : null,
    } as CardRecord,
  };
}

const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

/** What the page's captureSecret was handed, said by size only, so the shoot can check it took the key whole. */
declare global {
  interface Window {
    __captured?: Array<{ name: string; bytes: number; lines: number }>;
  }
}
window.__captured = [];

function Mount({ c, record: stored }: { c: Case; record: CardRecord }) {
  const [record, setRecord] = useState(stored);
  const [sending, setSending] = useState<string | undefined>();
  const [answered, setAnswered] = useState<string | undefined>(c.answered ? "save" : undefined);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((timer) => clearTimeout(timer)), []);
  const onAction = (press: UiPress) => {
    if (!record.finalActions.includes(press.name)) return;
    setSending(press.name);
    timers.current.push(window.setTimeout(() => setRecord((r) => ({ ...r, state: "pending" })), 350));
    timers.current.push(
      window.setTimeout(() => {
        setRecord((r) => ({ ...r, state: "answered", answeredEntryId: "entry-1" }));
        setAnswered(press.name);
        setSending(undefined);
      }, 900),
    );
  };
  const framing = cardFrame(record);
  const head = cardHead(record);
  const settled = record.state === "answered";
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>I need the application ID and its private key. The key goes straight into Player One Vault.</p>
      </div>
      <div
        data-ui-cards="mount"
        data-ui-id={record.uiId}
        data-state={record.state}
        data-tag={settled ? "answered" : undefined}
        data-frame={framing}
        className={framing === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
      >
        {head ? <CardHead head={head} /> : null}
        <UiSurface
          card={record}
          onAction={onAction}
          captureSecret={({ name, value }) => {
            window.__captured?.push({ name, bytes: new TextEncoder().encode(value).length, lines: value.split("\n").length });
            return Promise.resolve();
          }}
          readOnly={record.state !== "open" || sending !== undefined}
          density={window.innerWidth < 640 ? "compact" : "comfortable"}
          answered={settled ? answered : undefined}
          answeredSecrets={c.answered ? ["sample-banking-key"] : undefined /* secret-scan-ok: vault field names, never values */}
          sending={sending}
          live
        />
        {settled ? <AnsweredTag id="answered" text="Answered" reopenable onAction={() => {}} readOnly={false} density="comfortable" live /> : null}
      </div>
      <div className={PROSE}>
        <p>Nothing of the key is kept in the chat.</p>
      </div>
    </div>
  );
}

function Gallery() {
  const cases = BUILT.filter(({ c }) => !only || only.includes(c.id));
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Secret-block gallery · {theme}</h1>
      </div>
      {cases.map(({ c, record, errors }) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          {record ? <Mount c={c} record={record} /> : <pre className="g-log" role="alert">{JSON.stringify(errors, null, 1)}</pre>}
        </section>
      ))}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
