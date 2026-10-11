/**
 * The clickable rows gallery (DECISIONS 90, lane cards-clickable-rows): rows, tiles and repeated items with one link,
 * which open it from anywhere on them, and the rows that stay as they were, drawn as the chat draws a card, in the mount
 * through the real `UiSurface`, between two lines of a mock reply. The cases are `clickable-rows-cases.json` (the
 * operator's chess-engines card first), each stored first through the canon's own `validateCardStructure`, as
 * `ui_show` would store it; the recipes' own rows (linked-rows, rows-that-open, picture-tiles, product-tiles,
 * route-rows) are drawn by gallery-recipes.html. `?theme=dark`, `?only=<case>,<case>`. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-clickable-rows.html`; `gallery-clickable-rows.shoot.mjs` shoots it at rest, under the pointer
 * and with the keyboard's focus, and records what each press opened. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import cases from "./clickable-rows-cases.json";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Case = {
  id: string;
  note: string;
  title: string;
  before: string;
  after: string;
  components: Array<Record<string, unknown>>;
  data?: Record<string, unknown>;
  finalActions?: string[];
};

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_clickablerows${String(serial).padStart(4, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      spec: stored.card as unknown as CardSpec,
      data: c.data ?? {},
      finalActions: c.finalActions ?? [],
      wait: (c.finalActions ?? []).length > 0,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-11T00:00:00.000Z",
      updatedAt: "2026-10-11T00:00:00.000Z",
      answeredEntryId: null,
    } as CardRecord,
  };
}

const BUILT = (cases.cases as Case[]).map((c, index) => ({ c, ...recordOf(c, index + 1) }));

function Mount({ c, record }: { c: Case; record: CardRecord }) {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
  return (
    <>
      <div className="text-foreground text-base" data-reply>
        <div className={PROSE}>
          <p>{c.before}</p>
        </div>
        <div
          data-ui-cards="mount"
          data-ui-id={record.uiId}
          data-state={record.state}
          data-frame={cardFrame(record)}
          className={cardFrame(record) === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
        >
          <UiSurface card={record} onAction={onAction} readOnly={false} density="comfortable" live />
        </div>
        <div className={PROSE}>
          <p>{c.after}</p>
        </div>
      </div>
      {log.length ? <pre className="g-log text-muted-foreground" data-log>{log.join("\n")}</pre> : null}
    </>
  );
}

function Gallery() {
  const shown = BUILT.filter(({ c }) => !only || only.includes(c.id));
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Clickable rows gallery · {theme}</h1>
      </div>
      {shown.map(({ c, record, errors }) => (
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
