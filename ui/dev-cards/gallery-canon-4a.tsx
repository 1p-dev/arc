/**
 * The canon-4a gallery: the props DECISIONS 67 adds to Stepper, Tabs and FormFlow, drawn as the chat draws a card,
 * in the mount (`ui-card uc-mount`, or the frame) with the chat's own head (`chat/CardHead.tsx` when `chat/head.ts`
 * says so) and then the real `UiSurface`, the engine, the binding and the
 * registry, between two lines of a mock reply. Every card is first stored as `ui_show` would store it: through the
 * canon's own `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing. The
 * recipes are the runtime's own files (`runtime/assets/ui-cards/recipes`), drawn as they ship.
 *
 * - `status`: the status recipe as it ships, finished, against the demo's status section at rest.
 * - `status-running`: the same card part way, the third phase current and the bar at five eighths.
 * - `steps`: a Stepper's states down the card (a step's description, an error) and the bar across it.
 * - `schedule`, `plan-review`: the two recipes whose weeks are tabs, a pill under each week's title, against the
 *   demo's plan section.
 * - `tabs`: a badge's states on a tab: every tone, a bare label, a tab with none, a long title cut short, and more
 *   weeks than a phone's width holds, so the row scrolls with its pills.
 * - `form`: the form recipe as it ships, its two steps named ("Step 1 of 2 · Account").
 * - `form-demo`: the demo's three steps (Account, Keys, Review), the form recipe with a review step added, for the
 *   head's line against the demo's "Step 1 of 3 · Account".
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-canon-4a.html`;
 * `gallery-canon-4a.shoot.mjs` shoots it beside the demo and measures both. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import FORM from "../../runtime/assets/ui-cards/recipes/fields.json";
import PLAN_REVIEW from "../../runtime/assets/ui-cards/recipes/plan-to-approve.json";
import SCHEDULE from "../../runtime/assets/ui-cards/recipes/time-slots.json";
import STATUS from "../../runtime/assets/ui-cards/recipes/progress.json";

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
  summary?: string;
  before: string;
  after: string;
  components: unknown[];
  data?: Record<string, unknown>;
  finalActions?: string[];
  wait?: boolean;
};

type Recipe = { name: string; title: string; summary?: string; components: unknown[]; data?: Record<string, unknown>; finalActions?: string[] };

/** A recipe as an agent sends it unchanged, with the demo's reply lines around it. */
function fromRecipe(id: string, recipe: Recipe, note: string, before: string, after: string, data?: Record<string, unknown>): Case {
  const finalActions = recipe.finalActions ?? [];
  return { id, note, title: recipe.title, summary: recipe.summary, before, after, components: recipe.components, data: data ?? recipe.data ?? {}, finalActions, wait: finalActions.length > 0 };
}

const PHASES = [{ label: "Read the old site" }, { label: "Copy 1,240 product photos" }, { label: "Rebuild the menu pages" }, { label: "Check every link" }];

/** The demo's status part way (its tick 5 of 8): the third phase running, the bar at five eighths. */
const RUNNING = {
  ...(STATUS as Recipe).data,
  description: "About 3 min left",
  state: { label: "Running", tone: "info", busy: true },
  current: 2,
  progress: 0.625,
  stats: [
    { label: "Photos", value: "840", note: "of 1,240", badge: { label: "", tone: "warning" } },
    { label: "Pages", value: "44", note: "of 86", badge: { label: "", tone: "warning" } },
    { label: "Links", value: "0", note: "checked", badge: { label: "", tone: "warning" } },
    { label: "Broken", value: "0", note: "so far", badge: { label: "", tone: "warning" } },
  ],
};

const stepper = (id: string, props: Record<string, unknown>) => ({ id, component: "Stepper", ...props });
const text = (id: string, words: string) => ({ id, component: "Text", text: words });
const caption = (id: string, text: string) => ({ id, component: "Text", text, variant: "caption" });

const CASES: Case[] = [
  fromRecipe("status", STATUS as Recipe, "the status recipe as it ships, finished", "On it. This card updates as I go; you can keep chatting.", "Broken links get fixed before I switch the domain over."),
  fromRecipe("status-running", STATUS as Recipe, "the same card part way: the third phase current, the bar at five eighths", "On it. This card updates as I go; you can keep chatting.", "Broken links get fixed before I switch the domain over.", RUNNING),
  {
    id: "steps",
    note: "down the card with descriptions and an error; across it with its bar",
    title: "Steppers",
    before: "Every way the steps can read.",
    after: "Only the bar moves, and only when the data does.",
    components: [
      { id: "root", component: "Column", children: ["c1", "s1", "c2", "s2", "c3", "s3", "c4", "s4"] },
      caption("c1", "Down the card, a description under a step and one that needs attention"),
      stepper("s1", {
        direction: "vertical",
        current: 1,
        steps: [
          { label: "Export the old orders", state: "done", description: "4,812 orders, 2019 to today" },
          { label: "Match the customers", description: "By email, then by name and postcode" },
          { label: "Import the payments", state: "error", description: "12 cards were declined; I'll ask you about them" },
          { label: "Send the welcome email" },
        ],
      }),
      caption("c2", "Down the card with its bar, nothing begun"),
      stepper("s2", { direction: "vertical", steps: PHASES, current: 0, progress: 0 }),
      caption("c3", "Across the card with its bar"),
      stepper("s3", { steps: [{ label: "Theme" }, { label: "Ideas" }, { label: "Review posts" }], current: 1, progress: 0.5 }),
      caption("c4", "A long step wraps under its mark at a phone's width"),
      stepper("s4", { direction: "vertical", current: 1, steps: [{ label: "Copy the photos from the old shop's media library into the new storage bucket" }, { label: "Rebuild the menu pages" }] }),
    ],
  },
  fromRecipe("schedule", SCHEDULE as Recipe, "the schedule recipe as it ships: a pill under each week", "Next week's ideas are ready.", "Approve and I'll write the posts."),
  fromRecipe("plan-review", PLAN_REVIEW as Recipe, "the plan-review recipe as it ships: a pill under each week", "Next week's ideas are ready. The week cards switch instantly; all three weeks came with the card.", "Approve and I'll write the posts."),
  {
    id: "tabs",
    note: "every tone, a bare label, a tab with none, a long title, more weeks than a phone holds",
    title: "Rota",
    summary: "Six weeks · the kitchen",
    before: "Every way a week's pill can read.",
    after: "The pills ride the row when it scrolls.",
    components: [
      {
        id: "root",
        component: "Tabs",
        tabs: [
          { title: "Week 1 · Sep 21", child: "w1", badge: { label: "Done", tone: "success" } },
          { title: "Week 2 · Sep 28", child: "w2", badge: { label: "Needs you", tone: "warning" } },
          { title: "Week 3 · Oct 5", child: "w3", badge: { label: "Short-staffed", tone: "danger" } },
          { title: "Week 4 · Oct 12", child: "w4", badge: "Draft" },
          { title: "Week 5 · Oct 19 to 25, half term and the bank holiday", child: "w5", badge: { label: "Brand new", tone: "brand" } },
          { title: "Week 6 · Oct 26", child: "w6" },
        ],
      },
      text("w1", "Seven shifts, all covered."),
      text("w2", "Two shifts to confirm."),
      text("w3", "Three shifts with nobody on them."),
      text("w4", "A first draft, not sent."),
      text("w5", "Planned around the holiday."),
      text("w6", "Not planned yet."),
    ],
  },
  fromRecipe("form", FORM as Recipe, "the form recipe as it ships, its steps named", "I need the account details and two keys. The keys go straight into Easy Vault.", "Each key goes to the vault as you leave its field; nothing is kept in the chat."),
  {
    ...fromRecipe("form-demo", FORM as Recipe, "the demo's three steps: the recipe with a review step", "I need the account details and two keys. The keys go straight into Easy Vault.", "Each key goes to the vault as you leave its field; nothing is kept in the chat."),
    components: [
      ...(FORM as Recipe).components.map((component) =>
        (component as { id: string }).id === "root" ? { ...(component as object), children: ["account-step", "keys-step", "review-step"], steps: [{ title: "Account" }, { title: "Keys" }, { title: "Review" }] } : component,
      ),
      { id: "review-step", component: "Column", children: ["review-account", "review-note"] },
      { id: "review-account", component: "Text", text: { path: "/answers/account" }, variant: "h4" },
      { id: "review-note", component: "Text", text: "The agent receives the account, the mode and two vault references.", variant: "caption" },
    ],
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_canon4acase${String(serial).padStart(6, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      summary: c.summary,
      spec: stored.card as unknown as CardSpec,
      data: c.data ?? {},
      finalActions: c.finalActions ?? [],
      wait: c.wait ?? false,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: null,
    } as CardRecord,
  };
}

/** Each case stored once, as `ui_show` would store it. */
const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

function Mount({ c, record }: { c: Case; record: CardRecord }) {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
  const head = cardHead(record);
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
          {head ? <CardHead head={head} /> : null}
          <UiSurface card={withHeadLine(record)} onAction={onAction} readOnly={false} density="comfortable" live />
        </div>
        <div className={PROSE}>
          <p>{c.after}</p>
        </div>
      </div>
      {log.length ? <pre className="g-log text-muted-foreground">{log.join("\n")}</pre> : null}
    </>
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
        <h1>Canon-4a gallery · {theme}</h1>
      </div>
      {cases.map(({ c, record, errors }) => {
        return (
          <section key={c.id} className="g-section g-chat" data-section={c.id}>
            <p className="g-label">
              {c.id}
              <small>{c.note}</small>
            </p>
            {record ? <Mount c={c} record={record} /> : <pre className="g-log" role="alert">{JSON.stringify(errors, null, 1)}</pre>}
          </section>
        );
      })}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
