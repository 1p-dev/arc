/**
 * The form-keys-2 gallery: the three things the form-keys lane built that lane cards-form-keys-2 ported by hand onto
 * today's FormFlow and Button, drawn as the chat draws a card (the mount, the frame, the chat's own head, then the
 * real `UiSurface`, engine, binding and registry) between two lines of a mock reply. Every card is first stored as
 * `ui_show` would store it, through the canon's `validateCardStructure`. The form is the runtime's own recipe
 * (`runtime/assets/ui-cards/recipes/fields.json`), filled as `ui_show { recipe: "fields", data }` fills it.
 *
 * - `required`: the form recipe with the account name left empty. Enter in it is held, focus stays, and the field says
 *   "Required" under itself (ruling 43); filled, Enter moves on at once with no slide (ruling 51).
 * - `done`: the form recipe; its answer goes the chat's way here: the press (the spinner), the card pending (still the
 *   spinner, the host's own answer), then answered: Done alone, the tag in the head, Back gone.
 * - `answered`: the form recipe drawn answered, as on a reload: its step reads back as plain text, the API key as
 *   "secret" (named by the chat's row), the optional webhook secret "Not given".
 * - `answered-fields`: a one-step form with every field kind answered, read back in one pair of columns.
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-form-keys-2.html`;
 * `gallery-form-keys-2.shoot.mjs` shoots and measures it beside the demo's form. Nothing here ships.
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
import FORM from "../../runtime/assets/ui-cards/recipes/fields.json";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Recipe = { title: string; summary?: string; components: unknown[]; data?: Record<string, unknown>; finalActions?: string[] };
const RECIPE = FORM as Recipe;

type Case = {
  id: string;
  note: string;
  title: string;
  before: string;
  after: string;
  components: unknown[];
  data: Record<string, unknown>;
  finalActions: string[];
  /** Drawn answered, as on a reload: the action, and the secrets the chat's row names. */
  answered?: string;
  answeredSecrets?: string[];
};

const BEFORE = "I need the account details and two keys. The keys go straight into Player One Vault.";
const AFTER = "Each key goes to the vault as you leave its field; nothing is kept in the chat.";

const field = (id: string, component: string, props: Record<string, unknown>) => ({ id, component, ...props });

const CASES: Case[] = [
  { id: "required", note: "the account name empty: Enter is held there and the field says so", title: RECIPE.title, before: BEFORE, after: AFTER, components: RECIPE.components, data: { answers: { account: "", mode: "test" } }, finalActions: RECIPE.finalActions ?? [] },
  { id: "done", note: "press Connect: the spinner through pending, then Done alone", title: RECIPE.title, before: BEFORE, after: AFTER, components: RECIPE.components, data: RECIPE.data ?? {}, finalActions: RECIPE.finalActions ?? [] },
  {
    id: "answered",
    note: "drawn answered, as on a reload: the keys step read back",
    title: RECIPE.title,
    before: BEFORE,
    after: AFTER,
    components: RECIPE.components,
    data: RECIPE.data ?? {},
    finalActions: RECIPE.finalActions ?? [],
    answered: "submit",
    answeredSecrets: ["api_key"],
  },
  {
    id: "answered-fields",
    note: "every field kind answered, in one pair of columns",
    title: "Your booking",
    before: "Here is what you sent me.",
    after: "I'll book it now.",
    components: [
      { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, title: "Your booking", submitLabel: "Book", children: ["all"] },
      { id: "all", component: "Column", children: ["name", "notes", "help", "room", "extras", "when", "nights", "terms", "go", "settings", "card", "code"] },
      field("name", "TextField", { label: "Name on the booking", value: { path: "/a/name" } }),
      field("notes", "TextField", { label: "Notes for the hotel", variant: "longText", value: { path: "/a/notes" } }),
      field("help", "Text", { text: "We pass these on to the front desk.", variant: "caption" }),
      field("room", "Segmented", { label: "Room", options: [{ label: "Double", value: "double" }, { label: "Twin", value: "twin" }], value: { path: "/a/room" } }),
      field("extras", "ChoicePicker", { label: "Extras", variant: "multipleSelection", options: [{ label: "Breakfast", value: "breakfast" }, { label: "Parking", value: "parking" }, { label: "Late check-out", value: "late" }], value: { path: "/a/extras" } }),
      field("when", "DateTimeInput", { label: "Arriving", enableDate: true, value: { path: "/a/when" } }),
      field("nights", "Slider", { label: "Nights", min: 1, max: 14, value: { path: "/a/nights" } }),
      field("terms", "CheckBox", { label: "I accept the hotel's terms", value: { path: "/a/terms" } }),
      field("go", "ConfirmField", { label: "Book straight away?", confirmLabel: "Yes, book it", denyLabel: "Ask me first", value: { path: "/a/go" } }),
      field("settings", "KeyValueField", { label: "Requests", keys: ["Floor", "Pillows"], value: { path: "/a/requests" } }),
      field("card", "VaultField", { label: "Card for the deposit", required: true, value: { path: "/__vault/card" } }),
      field("code", "VaultField", { label: "Loyalty code", value: { path: "/__vault/loyalty" } }),
    ],
    data: { a: { name: "Ada Lovelace", notes: "Arriving late.\nA quiet room, please.", room: "twin", extras: ["breakfast", "late"], when: "2026-10-17", nights: 3, terms: true, go: false, requests: { Floor: "High", Pillows: "" } } },
    finalActions: ["submit"],
    answered: "submit",
    answeredSecrets: ["card"],
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_formkeystwocase${String(serial).padStart(3, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      spec: stored.card as unknown as CardSpec,
      data: c.data,
      finalActions: c.finalActions,
      wait: true,
      round: 1,
      revision: 1,
      state: c.answered ? "answered" : "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: c.answered ? "entry-1" : null,
    } as CardRecord,
  };
}

/** Each case stored once, as `ui_show` would store it. */
const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

/**
 * The chat's side of an answer, as UiCardEntry plays it: the press on its way (the pressed button's spinner), the card
 * pending while the turn takes it (the host still names its own answer), then answered (Done, the tag in the head).
 */
function Mount({ c, record: stored }: { c: Case; record: CardRecord }) {
  const [record, setRecord] = useState(stored);
  const [sending, setSending] = useState<string | undefined>();
  const [answered, setAnswered] = useState<string | undefined>(c.answered);
  const [log, setLog] = useState<string[]>([]);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((timer) => clearTimeout(timer)), []);
  const onAction = (press: UiPress) => {
    setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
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
    <>
      <div className="text-foreground text-base" data-reply>
        <div className={PROSE}>
          <p>{c.before}</p>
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
            captureSecret={() => Promise.resolve()}
            readOnly={record.state !== "open" || sending !== undefined}
            density={window.innerWidth < 640 ? "compact" : "comfortable"}
            answered={settled ? answered : undefined}
            answeredSecrets={c.answeredSecrets /* secret-scan-ok: vault field names, never values */}
            sending={sending}
            live
          />
          {settled ? <AnsweredTag id="answered" text="Answered" reopenable onAction={() => {}} readOnly={false} density="comfortable" live /> : null}
        </div>
        <div className={PROSE}>
          <p>{c.after}</p>
        </div>
      </div>
      {log.length ? (
        <pre className="g-log text-muted-foreground" data-log>
          {log.join("\n")}
        </pre>
      ) : null}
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
        <h1>Form-keys-2 gallery · {theme}</h1>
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
