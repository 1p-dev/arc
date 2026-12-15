/**
 * The polish gallery (private-repo/1p/plans/ui-cards/, ruling 59): cards composed from components, drawn as the chat
 * draws them (the mount, the record's head over a composed card, the real `UiSurface`), each between two lines of a
 * mock reply. The lane's own cases are written here: the operator's hotel card (its shape with the Grand Hotel Gozo
 * data), the same card in the block order of the operator's preferred card (chat e57f9f8b), a product with a price and
 * features, a place with a strip of three pictures, two hotel cards as tiles in a Grid, and a Card as a tab panel.
 * More cases (the live records, the stored cards as controls) are read from an untracked JSON file when `?cases=<url>` names
 * one. `?only=<id>,<id>`, `?theme=dark`. Served by `vite` from `ui/` at `/dev-cards/gallery-polish.html`; nothing here
 * ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead } from "../src/components/ui-cards/chat/head";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

type Case = { id: string; label: string; record: CardRecord };
type Wire = CardSpec["components"][number];

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

function record(uiId: string, title: string, summary: string | undefined, components: Wire[], data: Record<string, unknown> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId,
    sessionKey: "agent:main:aa:gallery-polish",
    projectId: null,
    title,
    summary,
    spec: { components },
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-09T10:00:00.000Z",
    updatedAt: "2026-10-09T10:00:00.000Z",
    answeredEntryId: null,
  };
}

const HOTEL = {
  name: "Grand Hotel Gozo",
  place: "Mġarr · Gozo",
  badge: "Harbour convenience",
  description: "A four-star hotel overlooking the harbour, with many sea-view rooms, indoor and outdoor pools, a spa and summer rooftop dining.",
  facts: [
    { label: "Setting", value: "Mġarr harbour" },
    { label: "Standout", value: "Sea views & pools" },
  ],
  note: "Handy for the ferry; less secluded than a countryside hotel.",
  link: "Explore hotel",
  href: "https://grandhotelmalta.com/",
  picture: "https://grandhotelmalta.com/wp-content/uploads/2024/12/grand-hotel-gozo-1.jpg",
};

/** The operator's card (ruling 59's "before"): Card > Column > [header picture, Row(h4 name + Badge), caption place, body, FactList columns 2, caption note, Link]. */
function operatorHotel(prefix: string, hotel: typeof HOTEL, tone = "brand"): Wire[] {
  return [
    { id: `${prefix}card`, component: "Card", child: `${prefix}body` },
    { id: `${prefix}body`, component: "Column", children: [`${prefix}image`, `${prefix}head`, `${prefix}place`, `${prefix}desc`, `${prefix}facts`, `${prefix}note`, `${prefix}link`] },
    { id: `${prefix}image`, component: "Image", url: hotel.picture, description: hotel.name, variant: "header", fit: "cover" },
    { id: `${prefix}head`, component: "Row", justify: "spaceBetween", align: "center", children: [`${prefix}name`, `${prefix}badge`] },
    { id: `${prefix}name`, component: "Text", variant: "h4", text: hotel.name },
    { id: `${prefix}badge`, component: "Badge", label: hotel.badge, tone },
    { id: `${prefix}place`, component: "Text", variant: "caption", text: hotel.place },
    { id: `${prefix}desc`, component: "Text", variant: "body", text: hotel.description },
    { id: `${prefix}facts`, component: "FactList", facts: hotel.facts, columns: 2 },
    { id: `${prefix}note`, component: "Text", variant: "caption", text: hotel.note },
    { id: `${prefix}link`, component: "Link", href: hotel.href, label: hotel.link, icon: "external-link" },
  ];
}

const withRoot = (components: Wire[]): Wire[] => [{ ...components[0], id: "root" }, ...components.slice(1)];

const OPERATOR = record("ui_polish_operator", "Where to stay in Gozo", "One harbour pick for the weekend", withRoot(operatorHotel("h-", HOTEL)));

/** The same data in the operator's preferred card's block order (chat e57f9f8b): picture, badge, h2 name, body, divider, facts, note, link. */
const PREFERRED = record("ui_polish_preferred", "Where to stay in Gozo", "One harbour pick for the weekend", [
  { id: "root", component: "Card", child: "body" },
  { id: "body", component: "Column", children: ["image", "badge", "name", "desc", "rule", "facts", "note", "link"] },
  { id: "image", component: "Image", url: HOTEL.picture, description: HOTEL.name, variant: "header", fit: "cover" },
  { id: "badge", component: "Badge", label: "HARBOUR CONVENIENCE", tone: "success" },
  { id: "name", component: "Text", variant: "h2", text: `${HOTEL.name} · Mġarr` },
  { id: "desc", component: "Text", variant: "body", text: HOTEL.description },
  { id: "rule", component: "Divider" },
  { id: "facts", component: "FactList", facts: HOTEL.facts, columns: 2 },
  { id: "note", component: "Text", variant: "caption", text: `KNOW BEFORE GOING · ${HOTEL.note}` },
  { id: "link", component: "Link", href: HOTEL.href, label: HOTEL.link, icon: "external-link" },
]);

const MOKA = "https://upload.wikimedia.org/wikipedia/commons/thumb/7/72/Cardamom_buns.jpg/960px-Cardamom_buns.jpg";

/** A product as its own site shows it: the picture, the name and a badge, the maker, the price, the description, the features, the link. */
const PRODUCT = record("ui_polish_product", "A stovetop espresso maker", "The classic, in the six-cup size", [
  { id: "root", component: "Card", child: "body" },
  { id: "body", component: "Column", children: ["image", "head", "maker", "price", "desc", "features", "link"] },
  { id: "image", component: "Image", url: MOKA, description: "Bialetti Moka Express", variant: "header", fit: "cover" },
  { id: "head", component: "Row", justify: "spaceBetween", align: "center", children: ["name", "badge"] },
  { id: "name", component: "Text", variant: "h3", text: "Moka Express, 6 cups" },
  { id: "badge", component: "Badge", label: "In stock", tone: "success" },
  { id: "maker", component: "Text", variant: "caption", text: "Bialetti · Aluminium · Made in Italy" },
  { id: "price", component: "Row", align: "center", children: ["amount", "was"] },
  { id: "amount", component: "Text", variant: "h2", text: "£35" },
  { id: "was", component: "Text", variant: "caption", text: "£42 elsewhere · free delivery over £30" },
  { id: "desc", component: "Text", variant: "body", text: "The eight-sided aluminium pot that has made coffee on Italian hobs since 1933: water in the base, ground coffee in the funnel, and about five minutes on a medium flame." },
  { id: "features", component: "Column", children: ["f1", "f2", "f3"] },
  { id: "f1", component: "Row", align: "center", children: ["f1-icon", "f1-text"] },
  { id: "f1-icon", component: "Icon", name: "check" },
  { id: "f1-text", component: "Text", variant: "body", text: "Makes six small cups (about 300 ml)" },
  { id: "f2", component: "Row", align: "center", children: ["f2-icon", "f2-text"] },
  { id: "f2-icon", component: "Icon", name: "check" },
  { id: "f2-text", component: "Text", variant: "body", text: "Gas, electric and ceramic hobs; not induction" },
  { id: "f3", component: "Row", align: "center", children: ["f3-icon", "f3-text"] },
  { id: "f3-icon", component: "Icon", name: "check" },
  { id: "f3-text", component: "Text", variant: "body", text: "Safety valve and a heat-resistant handle" },
  { id: "link", component: "Link", href: "https://www.bialetti.com/", label: "View at Bialetti", icon: "external-link" },
]);

const PLACE_PICS = [
  "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d5/A_View_of_the_Grand_Harbour_from_Valletta_%28south_coast%29.jpg/960px-A_View_of_the_Grand_Harbour_from_Valletta_%28south_coast%29.jpg",
  "https://upload.wikimedia.org/wikipedia/commons/thumb/f/f6/Hotel_La_Rose%2C_Santa_Rosa%2C_CA_Sept_6_2025.jpg/960px-Hotel_La_Rose%2C_Santa_Rosa%2C_CA_Sept_6_2025.jpg",
  "https://upload.wikimedia.org/wikipedia/commons/thumb/2/28/Hotel_bedroom_windows_%28Unsplash%29.jpg/960px-Hotel_bedroom_windows_%28Unsplash%29.jpg",
];
const PINU = (n: number) => PLACE_PICS[n];

/** A place with a strip of three pictures: the name and its line, the pictures side by side, the words, the facts, the link. */
const PLACE = record("ui_polish_place", "Worth the detour", "A basilica in open country above Għarb", [
  { id: "root", component: "Card", child: "body" },
  { id: "body", component: "Column", children: ["head", "line", "strip", "desc", "facts", "link"] },
  { id: "head", component: "Row", justify: "spaceBetween", align: "center", children: ["name", "badge"] },
  { id: "name", component: "Text", variant: "h3", text: "Ta' Pinu Basilica" },
  { id: "badge", component: "Badge", label: "Free entry", tone: "info" },
  { id: "line", component: "Text", variant: "caption", text: "Għarb · Gozo · 10 minutes from Victoria" },
  { id: "strip", component: "Row", children: ["p1", "p2", "p3"] },
  { id: "p1", component: "Image", url: PINU(0), description: "The basilica from the road", variant: "mediumFeature", fit: "cover" },
  { id: "p2", component: "Image", url: PINU(1), description: "The facade", variant: "mediumFeature", fit: "cover" },
  { id: "p3", component: "Image", url: PINU(2), description: "The bell tower", variant: "mediumFeature", fit: "cover" },
  { id: "desc", component: "Text", variant: "body", text: "A national shrine in limestone, built between 1920 and 1931 on the site of a small chapel, standing alone in the fields with the hill of Għammar behind it." },
  { id: "facts", component: "FactList", columns: 2, facts: [
    { label: "Built", value: "1920 to 1931" },
    { label: "Entry", value: "Free" },
    { label: "Dress", value: "Shoulders and knees covered" },
    { label: "Parking", value: "On site" },
  ] },
  { id: "link", component: "Link", href: "https://en.wikipedia.org/wiki/Basilica_of_the_National_Shrine_of_the_Blessed_Virgin_of_Ta%27_Pinu", label: "Read about it", icon: "external-link" },
]);

/** Two of the operator's cards as tiles in a Grid (a Card in a Grid is a tile). */
const SECOND = { ...HOTEL, name: "Ta' Pinu stay", place: "Għarb · Gozo", badge: "Quiet countryside", description: "Village rooms within a walk of the basilica, with a small pool and views over the fields.", facts: [{ label: "Setting", value: "Countryside" }, { label: "Standout", value: "Quiet nights" }], note: "A car helps; the ferry is 25 minutes away.", picture: PINU(0) };
const TILES = record("ui_polish_tiles", "Two ways to stay in Gozo", "Harbour or countryside", [
  { id: "root", component: "Grid", columns: 2, children: ["a-card", "b-card"] },
  ...operatorHotel("a-", HOTEL),
  ...operatorHotel("b-", SECOND, "success"),
]);

/** A Card as a tab panel: the operator's preferred card's frame (Tabs over one stay per tab). */
const TABBED = record("ui_polish_tabs", "Gozo, with room to breathe", undefined, [
  { id: "root", component: "Column", children: ["eyebrow", "title", "intro", "tabs"] },
  { id: "eyebrow", component: "Text", variant: "overline", text: "The Gozo edit · two stays" },
  { id: "title", component: "Text", variant: "h1", text: "Gozo, with room to breathe" },
  { id: "intro", component: "Text", variant: "body", text: "Two different ways to stay. The first is the easy one for the ferry." },
  { id: "tabs", component: "Tabs", tabs: [{ title: "Grand Hotel Gozo", child: "t1-card" }, { title: "Ta' Pinu stay", child: "t2-card" }] },
  ...operatorHotel("t1-", HOTEL),
  ...operatorHotel("t2-", SECOND, "success"),
]);

const OWN: Case[] = [
  { id: "operator", label: "the operator's card: picture, name and badge, place, words, facts, note, link", record: OPERATOR },
  { id: "preferred", label: "the same data in the preferred card's order (chat e57f9f8b)", record: PREFERRED },
  { id: "product", label: "a product: price and features", record: PRODUCT },
  { id: "place", label: "a place with a strip of three pictures", record: PLACE },
  { id: "tiles", label: "two of the operator's cards as tiles in a Grid", record: TILES },
  { id: "tabbed", label: "the operator's card as a tab panel", record: TABBED },
];

function Mount({ record: card }: { record: CardRecord }) {
  const framed = cardFrame(card) === "frame";
  const head = cardHead(card);
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>Here is what I found, laid out for a quick read.</p>
      </div>
      <div data-ui-cards="mount" data-ui-id={card.uiId} data-state={card.state} data-frame={cardFrame(card)} className={framed ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        {head ? <CardHead head={head} /> : null}
        <UiSurface card={card} onAction={() => {}} readOnly={false} density="comfortable" live />
      </div>
      <div className={PROSE}>
        <p>Shall I look into any of these?</p>
      </div>
    </div>
  );
}

function Gallery() {
  const [cases, setCases] = useState<Case[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    const extra = params.get("cases");
    const load = extra ? fetch(extra).then((response) => response.json() as Promise<Case[]>) : Promise.resolve([] as Case[]);
    load
      .then((more) => [...OWN, ...more])
      .then((all) => setCases(only ? all.filter((c) => only.includes(c.id)) : all))
      .catch((error: unknown) => setFailed(String(error)));
  }, []);
  useEffect(() => {
    if (!cases) return;
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, [cases]);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Polish gallery · {theme}</h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {(cases ?? []).map((c) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.label}</small>
          </p>
          <Mount record={c.record} />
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
