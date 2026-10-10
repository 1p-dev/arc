/**
 * The clickable gallery (DECISIONS 74, lane cards-clickable): cards about one thing with a page, which open it as a
 * whole, drawn as the chat draws a card, in the mount through the real `UiSurface`, the engine, the binding and the
 * registry, between two lines of a mock reply. Every card is first stored as `ui_show` would store it, through the
 * canon's own `validateCardStructure` (`@canon`), so a refused card shows its errors here instead of drawing. The
 * pictures and the pages are the recipes' own (runtime/assets/ui-cards/recipes), so a press opens the real site.
 *
 * - `products`: two of the products recipe's desktops as tiles, each opening its maker's page; the picture opens the
 *   viewer and "See it at ..." its own address.
 * - `stay`: one of the accommodation recipe's stays as a surface card with a header picture.
 * - `rows`: articles as a list's row cards, each opening the article.
 * - `easy-path`: a card about one of Easy's own pages, opened in the same tab.
 * - `choice`: the places recipe's rows to pick from: options of a choice, where a press picks the row and each row's
 *   own link stays a link; no row opens a page.
 * - `refused`: what the canon says to a page on a choice's option and on a card that holds an input.
 * - `deck`: the deck recipe's faces as Cards with a page: the closed deck and a fanned card keep their presses, the
 *   opened card opens its page.
 *
 * `?theme=dark`, `?only=<section>,<section>`. Served by `vite` from `ui/` at `/dev-cards/gallery-clickable.html`;
 * `gallery-clickable.shoot.mjs --gallery` shoots it and records what each press opened. Nothing here ships.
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
import accommodation from "../../runtime/assets/ui-cards/recipes/tabbed-detail.json";
import deck from "../../runtime/assets/ui-cards/recipes/fanned-cards.json";
import places from "../../runtime/assets/ui-cards/recipes/rows-that-open.json";
import products from "../../runtime/assets/ui-cards/recipes/product-tiles.json";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Component = Record<string, unknown> & { id: string; component: string };
type Case = {
  id: string;
  note: string;
  title: string;
  summary?: string;
  before: string;
  after: string;
  components: Component[];
  data?: Record<string, unknown>;
  finalActions?: string[];
};

const text = (id: string, value: unknown, variant?: string, more: Record<string, unknown> = {}): Component => ({ id, component: "Text", text: value, ...(variant ? { variant } : {}), ...more });
const stays = (accommodation.data as { stays: Array<Record<string, unknown>> }).stays;
const rows = (places.data as { rows: Array<Record<string, unknown>> }).rows;

const CASES: Case[] = [
  {
    id: "products",
    note: "tiles, each opening its maker's page",
    title: "Two top-spec desktops",
    summary: "UK prices from the makers' own sites, including VAT",
    before: "Two that fit the brief.",
    after: "The Mac is the quieter one; the Legion is easier to upgrade.",
    components: [
      { id: "root", component: "Grid", columns: 2, children: { componentId: "product", path: "/products" } },
      { id: "product", component: "Card", child: "product-body", href: { path: "href" } },
      { id: "product-body", component: "Column", children: ["product-image", "product-name", "product-price", "product-line", "product-link"] },
      { id: "product-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "largeFeature", fit: "cover" },
      text("product-name", { path: "name" }, "h2"),
      text("product-price", { path: "price" }, "h2"),
      text("product-line", { path: "line" }, "body"),
      { id: "product-link", component: "Link", href: { path: "href" }, label: { path: "link" }, icon: "external-link" },
    ],
    data: { products: (products.data as { products: unknown[] }).products.slice(0, 2) },
  },
  {
    id: "stay",
    note: "a surface card with a header picture, opening the stay's page",
    title: "Dar ta’ Betta",
    before: "The best fit for three.",
    after: "It has a private pool and is a short walk from the square.",
    components: [
      { id: "root", component: "Card", child: "body", href: { path: "/stay/href" } },
      { id: "body", component: "Column", children: ["image", "badge", "name", "summary", "facts", "note", "link"] },
      { id: "image", component: "Image", url: { path: "/stay/image" }, description: { path: "/stay/alt" }, variant: "header", fit: "cover" },
      { id: "badge", component: "Badge", label: { path: "/stay/badge" }, tone: { path: "/stay/tone" } },
      text("name", { path: "/stay/name" }, "h2"),
      text("summary", { path: "/stay/summary" }, "body"),
      { id: "facts", component: "FactList", facts: { path: "/stay/facts" }, columns: 2 },
      text("note", { path: "/stay/note" }, "caption"),
      { id: "link", component: "Link", href: { path: "/stay/href" }, label: { path: "/stay/link" }, icon: "external-link" },
    ],
    data: { stay: stays[0] },
  },
  {
    id: "rows",
    note: "a list's row cards, each opening its article",
    title: "Three reads on heat pumps",
    before: "The three most useful write-ups I found.",
    after: "The Which? piece has the running costs.",
    components: [
      { id: "root", component: "List", children: { componentId: "article", path: "/articles" } },
      { id: "article", component: "Card", child: "article-main", href: { path: "href" } },
      { id: "article-main", component: "Column", children: ["article-title", "article-meta", "article-line"] },
      text("article-title", { path: "title" }, "h4"),
      text("article-meta", { path: "site" }, "caption"),
      text("article-line", { path: "line" }, "body"),
    ],
    data: {
      articles: [
        { title: "Air source heat pumps explained", site: "energysavingtrust.org.uk", line: "How they work, what they cost and the grant.", href: "https://energysavingtrust.org.uk/advice/air-source-heat-pumps/" },
        { title: "Heat pump", site: "en.wikipedia.org", line: "The physics, the history and the efficiency figures.", href: "https://en.wikipedia.org/wiki/Heat_pump" },
        { title: "Boiler Upgrade Scheme", site: "gov.uk", line: "The £7,500 grant and who can apply.", href: "https://www.gov.uk/apply-boiler-upgrade-scheme" },
      ],
    },
  },
  {
    id: "easy-path",
    note: "one of Easy's own pages, opened in the same tab",
    title: "The research chat",
    before: "The research is in its own chat.",
    after: "It has the sources and the notes.",
    components: [
      { id: "root", component: "Card", child: "body", href: "/chat/agent/main/aa/0ec54be2" },
      { id: "body", component: "Column", children: ["name", "line"] },
      text("name", "Heat pump research", "h3"),
      text("line", "Twelve sources, three running-cost models and a shortlist of installers.", "body"),
    ],
  },
  {
    id: "choice",
    note: "a choice's rows: a press picks the row, each row's own link stays a link",
    title: (places.title as string) ?? "Places",
    before: "Three good options with a table tonight.",
    after: "All three can take four at 19:30.",
    components: places.components as Component[],
    data: { rows },
    finalActions: places.finalActions as string[],
  },
  {
    id: "refused",
    note: "a page on a choice's option, and on a card that holds an input: refused, with the hint",
    title: "Refused",
    before: "",
    after: "",
    components: [
      { id: "root", component: "Column", children: ["pick", "form"] },
      { id: "pick", component: "ChoiceCards", options: { path: "/rows" }, columns: 1, children: { componentId: "row", path: "/rows" } },
      { id: "row", component: "Card", child: "row-name", href: { path: "href" } },
      text("row-name", { path: "title" }, "h4"),
      { id: "form", component: "Card", child: "field", href: "https://www.emberandrye.co.uk/" },
      { id: "field", component: "TextField", label: "Your name", value: { path: "/name" } },
    ],
    data: { rows: rows.slice(0, 1) },
  },
  {
    id: "deck",
    note: "faces as Cards with a page: the opened card opens it",
    title: deck.title as string,
    summary: deck.summary as string,
    before: "Google's top hits are below. Tap the stack to see them all.",
    after: "Want me to compare prices across them?",
    components: (deck.components as Component[]).some((c) => c.component === "Card")
      ? (deck.components as Component[])
      : (deck.components as Component[]).flatMap((c) => (c.id === "item" ? [{ id: "item", component: "Card", child: "item-body", href: { path: "href" } }, { ...c, id: "item-body" }] : [c])),
    data: {
      items: (deck.data as { items: Array<Record<string, unknown>> }).items.map((item) => ({
        ...item,
        href: item.href ?? (item.links as Array<{ href: string }> | undefined)?.[0]?.href,
      })),
    },
  },
];

function recordOf(c: Case, serial: number): { record?: CardRecord; errors?: unknown } {
  const stored = validateCardStructure({ components: c.components, data: c.data ?? {} });
  if (!stored.ok) return { errors: stored.errors };
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: `ui_clickablecase${String(serial).padStart(5, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: c.title,
      summary: c.summary,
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
      createdAt: "2026-10-10T00:00:00.000Z",
      updatedAt: "2026-10-10T00:00:00.000Z",
      answeredEntryId: null,
    } as CardRecord,
  };
}

/** Each case stored once, as `ui_show` would store it. */
const BUILT = CASES.map((c, index) => ({ c, ...recordOf(c, index + 1) }));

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
        <h1>Clickable gallery · {theme}</h1>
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
