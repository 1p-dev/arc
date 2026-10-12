/**
 * The live-look gallery: the look faults of the live check on mai of 2026-10-12 (planning/ui-cards/live-check-2026-10-12.md,
 * planning/ui-cards/lanes/live-look.md), each drawn as the chat draws its card: the mount with the chat's own head
 * (`chat/CardHead.tsx`) and the real `UiSurface`, every card first stored through the canon's `validateCardStructure`
 * as `ui_show` stores it. Nothing here ships; it sits outside the app's entry graph and is served by `vite` from `ui/`
 * at `/dev-cards/gallery-live-look.html`.
 *
 * Sections (`?only=<id>,<id>`, `?theme=dark`):
 * - `steps` (fault 4): the method card mai composed (ui_qogpkaoeg54zh5wnylgl), a row card per step of a number badge
 *   and its words; and a menu whose price ends each row, which stays on one line.
 * - `headings` (fault 10): the all-at-once quiz's first two questions, headings "1. ..." and "2. ...".
 * - `bubbles` (fault 5): the Thames quiz's second question answered wrong and its first answered right, each followed
 *   by the answer bubble the press leaves (`chat/UiResponseCard.tsx`, its record read through a fake gateway).
 * - `picture` (fault 7, and the viewer's caption): a row card whose picture opens, and a tile flush with its picture;
 *   the shooter focuses the opener, and opens and closes the viewer with the keyboard.
 * - `ticks` (fault 8): a form's tick boxes and radios unticked and ticked, and a progress card's upcoming steps.
 * - `targets` (fault 9): the controls a phone presses: buttons, links in rows, chips, a disclosure, the answered tag's
 *   cross, a flashcards deck part marked (Start over), the score card's buttons. The shooter measures each control's
 *   press at 390 with a coarse pointer, and opens the fan.
 * - `tile`: the quiz score card on a first round (an empty change row under the value).
 * - `side`: the products card whose side column is aligned to the end.
 * - `route`: a fare with one stop via London Heathrow.
 * - `deck`: a picture deck that turns over; the shooter opens it and reads the opened card's picture against the deck's.
 *
 * Pictures are `https://images.example.com/live-look/*.png`, which the shooter draws and serves.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { AssistantRuntimeProvider, useExternalStoreRuntime } from "@assistant-ui/react";
import { validateCardStructure } from "@canon/a2ui-chat-catalogue.mjs";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import AnsweredTag from "../src/components/ui-cards/components/AnsweredTag";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";
import { ensureCardRecord } from "../src/components/ui-cards/chat/cardRecords";
import { UiResponseCard } from "../src/components/ui-cards/chat/UiResponseCard";
import { parseUiResponseEntry } from "../src/components/ui-cards/chat/uiResponseEntry";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import LINKED from "../../runtime/assets/ui-cards/recipes/linked-rows.json";
import FLASHCARDS from "../../runtime/assets/ui-cards/recipes/flip-cards.json";
import SCORE from "../../runtime/assets/ui-cards/recipes/score-review.json";
import PROGRESS from "../../runtime/assets/ui-cards/recipes/progress.json";

const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

const PICTURES = "https://images.example.com/live-look";

type Recipe = { title: string; summary?: string; components: unknown[]; data: Record<string, unknown>; finalActions?: string[] };
type Shown = {
  title: string;
  summary?: string;
  components: unknown[];
  data: Record<string, unknown>;
  finalActions?: string[];
  state?: CardRecord["state"];
  /** Data written after the card was stored (a pick, the marks): the canon stores a card unanswered. */
  later?: Record<string, unknown>;
  /** Draws the answered tag in the head, as the chat's mount does for a card that waited. */
  tag?: boolean;
  uiId?: string;
  before?: string;
  /** The answer bubble the press left, as the user entry's text with its marker. */
  bubble?: string;
};
type Case = { id: string; note: string; cards: Shown[] };

/** The method card mai composed in the live check (gate-recipes, card ui_qogpkaoeg54zh5wnylgl). */
const METHOD: Shown = {
  title: "Juniper-cured salmon",
  summary: "Prep 15 minutes · Cure 48 hours · Serves 8",
  components: [
    { id: "root", component: "Column", children: ["facts", "method-label", "steps"] },
    { id: "facts", component: "Grid", children: { componentId: "fact", path: "/facts" } },
    { id: "fact", component: "Card", child: "fact-body" },
    { id: "fact-body", component: "Column", children: ["fact-label", "fact-value"] },
    { id: "fact-label", component: "Text", text: { path: "label" }, variant: "overline" },
    { id: "fact-value", component: "Text", text: { path: "value" }, variant: "h4" },
    { id: "method-label", component: "Text", text: "Method", variant: "overline" },
    { id: "steps", component: "List", children: { componentId: "step", path: "/steps" } },
    { id: "step", component: "Card", child: "step-row" },
    { id: "step-row", component: "Row", children: ["step-number", "step-text"], align: "start" },
    { id: "step-number", component: "Badge", label: { path: "number" } },
    { id: "step-text", component: "Text", text: { path: "text" } },
  ],
  data: {
    facts: [
      { label: "Prep", value: "15 minutes" },
      { label: "Cure", value: "48 hours" },
      { label: "Serves", value: "8" },
    ],
    steps: [
      { number: "1", text: "Crush the juniper berries and stir them into the cure." },
      { number: "2", text: "Lay the salmon fillet skin side down in a glass dish." },
      { number: "3", text: "Pack the cure over the flesh in an even layer." },
      { number: "4", text: "Cover, weigh it down and chill for 48 hours, turning it every 12 hours." },
      { number: "5", text: "Rinse off the cure and pat the fillet dry." },
      { number: "6", text: "Slice thinly on the diagonal and serve with rye bread." },
    ],
  },
};

/** A menu: a dish's name over its note, its price at the row's end (a figure that stays on one line). */
const MENU: Shown = {
  title: "Pastizzeria Crystal Palace",
  summary: "Rabat · open until 2am",
  components: [
    { id: "root", component: "Column", children: ["dishes"] },
    { id: "dishes", component: "List", children: { componentId: "dish", path: "/dishes" } },
    { id: "dish", component: "Card", child: "dish-row" },
    { id: "dish-row", component: "Row", children: ["dish-main", "dish-price"] },
    { id: "dish-main", component: "Column", children: ["dish-name", "dish-note"], weight: 1 },
    { id: "dish-name", component: "Text", text: { path: "name" }, variant: "h4" },
    { id: "dish-note", component: "Text", text: { path: "note" }, variant: "caption" },
    { id: "dish-price", component: "Text", text: { path: "price" } },
  ],
  data: {
    dishes: [
      { name: "Pastizzi tal-irkotta", note: "Ricotta in flaky pastry, the house's own since 1974", price: "€0.60" },
      { name: "Pastizzi tal-piżelli", note: "Mushy peas and a little curry", price: "€0.60" },
      { name: "Qassatat", note: "Spinach and anchovy", price: "€1.20" },
      { name: "Platter for the table", note: "Twelve of each, warm", price: "From €12 a head" },
    ],
  },
};

/** Steps written with a Text for the number, and a day's Column before its words (the skeptic's round 3): a sentence
 * after a Text or a Column is no more a price than one after a badge, so it wraps inside the card too. */
const STEPS_OTHER: Shown = {
  title: "Gravlax, day by day",
  summary: "The same method, numbered in words and by day",
  components: [
    { id: "root", component: "Column", children: ["numbered", "days"] },
    { id: "numbered", component: "List", children: { componentId: "n-step", path: "/steps" } },
    { id: "n-step", component: "Card", child: "n-row" },
    { id: "n-row", component: "Row", children: ["n-number", "n-text"], align: "start" },
    { id: "n-number", component: "Text", text: { path: "number" }, variant: "h4" },
    { id: "n-text", component: "Text", text: { path: "text" } },
    { id: "days", component: "List", children: { componentId: "d-step", path: "/days" } },
    { id: "d-step", component: "Card", child: "d-row" },
    { id: "d-row", component: "Row", children: ["d-day", "d-text"], align: "start" },
    { id: "d-day", component: "Column", children: ["d-label"] },
    { id: "d-label", component: "Text", text: { path: "day" }, variant: "caption" },
    { id: "d-text", component: "Text", text: { path: "text" } },
  ],
  data: {
    steps: [
      { number: "1.", text: "Crush the juniper berries and stir them into the cure." },
      { number: "4.", text: "Cover, weigh it down and chill for 48 hours, turning it every 12 hours." },
    ],
    days: [
      { day: "Day 1", text: "Pack the cure over the flesh in an even layer and wrap it." },
      { day: "Day 6", text: "Cover, weigh it down and chill for 48 hours, turning it every 12 hours." },
    ],
  },
};

/** The all-at-once quiz's first two questions (quiz group, card ui_2jxp6lmltkdmegqlx4ya). */
const HEADINGS: Shown = {
  title: "Falkirk Wheel quiz",
  summary: "Five questions · answer in any order, then check all five",
  components: [
    { id: "root", component: "Column", children: ["c1", "c2", "submit"] },
    { id: "c1", component: "Card", child: "b1" },
    { id: "b1", component: "Column", children: ["t1", "a1"] },
    { id: "t1", component: "Text", variant: "h4", text: "1. Which canals does the wheel link?" },
    {
      id: "a1",
      component: "ChoiceCards",
      label: "Canals",
      value: { path: "/q1" },
      options: [
        { value: "forth_union", title: "Forth and Clyde Canal + Union Canal" },
        { value: "forth_crinan", title: "Forth and Clyde Canal + Crinan Canal" },
      ],
      variant: "mutuallyExclusive",
      columns: 1,
    },
    { id: "c2", component: "Card", child: "b2" },
    { id: "b2", component: "Column", children: ["t2", "a2"] },
    { id: "t2", component: "Text", variant: "h4", text: "2. Which timeline is right?" },
    {
      id: "a2",
      component: "ChoiceCards",
      label: "Timeline",
      value: { path: "/q2" },
      options: [
        { value: "1933_2002", title: "Eleven locks dismantled in 1933; wheel opened in 2002" },
        { value: "1933_2012", title: "Eleven locks dismantled in 1933; wheel opened in 2012" },
      ],
      variant: "mutuallyExclusive",
      columns: 1,
    },
    { id: "submit", component: "Button", variant: "primary", action: { event: { name: "check" } }, child: "submit__label" },
    { id: "submit__label", component: "Text", text: "Check all five" },
  ],
  data: {},
  finalActions: ["check"],
};

/** The Thames quiz's questions as mai stored them: the pick at /pick, the reveal bound to /reveal. */
function thames(uiId: string, title: string, question: string, options: Array<[string, string]>, answer: string, note: string, pick: string): Shown {
  return {
    uiId,
    title,
    summary: "Thames Barrier",
    components: [
      { id: "root", component: "Column", children: ["question", "choices"] },
      { id: "question", component: "Text", text: { path: "/question" }, variant: "h4" },
      {
        id: "choices",
        component: "ChoiceCards",
        label: { path: "/question" },
        options: { path: "/options" },
        value: { path: "/pick" },
        reveal: { path: "/reveal" },
        variant: "mutuallyExclusive",
        columns: 1,
        autoSubmit: true,
        action: { event: { name: "answer" } },
      },
    ],
    data: { question, options: options.map(([value, title]) => ({ value, title })), reveal: { answer, note } },
    later: { pick },
    finalActions: ["answer"],
    state: "answered",
    bubble: `${title}: answer\npick: ${pick}\n\n<!-- ui_response:${uiId} ${JSON.stringify({ action: "answer", round: 1, revision: 1, values: { pick } })} -->`,
  };
}

const WRONG = thames(
  "ui_rprnmu627f4epnwhb4o7",
  "Question 2 of 5",
  "How many of its ten steel gates are large rising sector gates?",
  [
    ["2", "Two"],
    ["4", "Four"],
    ["6", "Six"],
    ["8", "Eight"],
  ],
  "4",
  "Four of the ten steel gates are the large rising sector gates, not six.",
  "6",
);
const RIGHT = thames(
  "ui_szsy4kxaxkdwyuwnoson",
  "Question 1 of 5",
  "When did the Thames Barrier first close against a tide?",
  [
    ["1982", "1982"],
    ["1983", "1983"],
    ["1984", "1984"],
  ],
  "1983",
  "It first closed against a tide in February 1983.",
  "1983",
);

/** A row card per product, the picture opening the viewer; and a tile whose picture is flush with its top. */
const PICTURE: Shown = {
  title: "Thames Barrier, from the south bank",
  components: [
    { id: "root", component: "Column", children: ["rows", "tiles"] },
    { id: "rows", component: "List", children: { componentId: "row-card", path: "/rows" } },
    { id: "row-card", component: "Card", child: "row" },
    { id: "row", component: "Row", children: ["row-image", "row-main"], align: "start" },
    { id: "row-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature" },
    { id: "row-main", component: "Column", children: ["row-name", "row-line"], weight: 1 },
    { id: "row-name", component: "Text", text: { path: "name" }, variant: "h4" },
    { id: "row-line", component: "Text", text: { path: "line" }, variant: "caption" },
    { id: "tiles", component: "Grid", columns: 2, children: { componentId: "tile", path: "/tiles" } },
    { id: "tile", component: "Card", child: "tile-body" },
    { id: "tile-body", component: "Column", children: ["tile-image", "tile-name"] },
    { id: "tile-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "header" },
    { id: "tile-name", component: "Text", text: { path: "name" }, variant: "h4" },
  ],
  data: {
    rows: [
      {
        name: "The gates at low tide",
        line: "Ten steel gates across 520 metres of river",
        image: `${PICTURES}/barrier-light.png`,
        alt: "The Thames Barrier's ten steel gates seen from the south bank at low tide, with the control tower and the Woolwich ferry behind them",
      },
    ],
    tiles: [
      { name: "A rising sector gate", image: `${PICTURES}/barrier-dark.png`, alt: "One of the four large rising sector gates, raised" },
      { name: "The control tower", image: `${PICTURES}/barrier-light.png`, alt: "The control tower on the south bank" },
    ],
  },
};

/** A form's tick boxes and radios, unticked and ticked. */
const TICKS: Shown = {
  title: "Before you book",
  components: [
    { id: "root", component: "Column", children: ["intro", "terms", "news", "room", "extras", "send"] },
    { id: "intro", component: "Text", text: "Two things to tick, and the room." },
    { id: "terms", component: "CheckBox", label: "I have read the house rules", value: { path: "/terms" } },
    { id: "news", component: "CheckBox", label: "Send me the monthly letter", value: { path: "/news" } },
    {
      id: "room",
      component: "ChoicePicker",
      label: "Room",
      variant: "mutuallyExclusive",
      value: { path: "/room" },
      options: [
        { value: "single", label: "Single" },
        { value: "double", label: "Double" },
        { value: "family", label: "Family, sleeps four" },
      ],
    },
    {
      id: "extras",
      component: "ChoicePicker",
      label: "Extras",
      variant: "multipleSelection",
      value: { path: "/extras" },
      options: [
        { value: "breakfast", label: "Breakfast" },
        { value: "parking", label: "Parking" },
        { value: "late", label: "Late check-out" },
      ],
    },
    { id: "send", component: "Button", variant: "primary", action: { event: { name: "book" } }, child: "send__label" },
    { id: "send__label", component: "Text", text: "Book" },
  ],
  data: { terms: false, news: true, room: "", extras: ["parking"] },
  finalActions: ["book"],
};

const LINKS = LINKED as Recipe;
const DECK = FLASHCARDS as Recipe;
const SCORE_CARD = SCORE as Recipe;
const PROGRESS_CARD = PROGRESS as Recipe;

/** The chips the targets section presses, and a disclosure. */
const CONTROLS: Shown = {
  title: "Pick a time",
  components: [
    { id: "root", component: "Column", children: ["when", "more", "actions"] },
    {
      id: "when",
      component: "ChoicePicker",
      label: "When",
      variant: "mutuallyExclusive",
      displayStyle: "chips",
      value: { path: "/when" },
      options: [
        { value: "09", label: "09:00" },
        { value: "11", label: "11:30" },
        { value: "14", label: "14:00" },
        { value: "16", label: "16:30" },
        { value: "18", label: "18:00" },
      ],
    },
    { id: "more", component: "Disclosure", summary: "What to bring", child: "more-text" },
    { id: "more-text", component: "Text", text: "A towel and a padlock." },
    { id: "actions", component: "Row", children: ["later", "ok"] },
    { id: "later", component: "Button", action: { event: { name: "later" } }, child: "later__label" },
    { id: "later__label", component: "Text", text: "Later" },
    { id: "ok", component: "Button", variant: "primary", action: { event: { name: "book" } }, child: "ok__label" },
    { id: "ok__label", component: "Text", text: "Book" },
  ],
  data: { when: "11" },
  finalActions: ["book", "later"],
};

/** The quiz's score card on a first round, as mai stored it: no change since last time, so its change row is empty. */
const TILE: Shown = {
  title: "Thames Barrier retry",
  components: [
    { id: "root", component: "Column", children: ["stats", "misses-title", "actions"] },
    { id: "stats", component: "Grid", children: { componentId: "stat", path: "/stats" } },
    { id: "stat", component: "Card", child: "stat-body" },
    { id: "stat-body", component: "Column", children: ["stat-label", "stat-value", "stat-change"] },
    { id: "stat-label", component: "Text", text: { path: "label" }, variant: "overline" },
    { id: "stat-value", component: "Text", text: { path: "value" }, variant: "h2" },
    { id: "stat-change", component: "Row", children: ["stat-change-badge", "stat-change-label"] },
    { id: "stat-change-badge", component: "Badge", label: { path: "change/label" }, tone: { path: "change/tone" } },
    { id: "stat-change-label", component: "Text", text: { path: "changeLabel" }, variant: "caption" },
    { id: "misses-title", component: "Text", text: { path: "/missesTitle" }, variant: "h4" },
    { id: "actions", component: "Row", children: ["more"] },
    { id: "more", component: "Button", action: { event: { name: "more" } }, child: "more__label" },
    { id: "more__label", component: "Text", text: { path: "/moreLabel" } },
  ],
  data: {
    stats: [{ label: "Retry score", value: "1 / 1" }],
    missesTitle: "No misses",
    moreLabel: "More questions",
  },
  finalActions: ["more"],
};

/** The products card of the links-rows check (card ui_z7cv2idte33mtzwii775): its side column aligned to the end. */
const SIDE: Shown = {
  title: "Four small gifts",
  components: [
    { id: "root", component: "Column", children: ["products"] },
    { id: "products", component: "List", children: { componentId: "product-card", path: "/products" } },
    { id: "product-card", component: "Card", child: "product-row" },
    { id: "product-row", component: "Row", children: ["product-image", "product-main", "product-side"], align: "start" },
    { id: "product-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature" },
    { id: "product-main", component: "Column", children: ["product-name", "product-price", "product-description"], weight: 1 },
    { id: "product-name", component: "Text", text: { path: "name" }, variant: "h4" },
    { id: "product-price", component: "Text", text: { path: "price" }, variant: "body" },
    { id: "product-description", component: "Text", text: { path: "description" } },
    { id: "product-side", component: "Column", children: ["product-link", "product-shortlist"], align: "end" },
    { id: "product-link", component: "Link", href: { path: "url" }, label: "Product page" },
    { id: "product-shortlist", component: "Button", variant: "primary", action: { event: { name: "shortlist" } }, child: "product-shortlist__label" },
    { id: "product-shortlist__label", component: "Text", text: "Shortlist" },
  ],
  data: {
    products: [
      { name: "Formica Ant Habitat", price: "€34", description: "A clear gel ant farm.", image: `${PICTURES}/barrier-light.png`, alt: "Ant habitat", url: "https://example.com/ants" },
      { name: "Petal Press Kit", price: "€22", description: "A beech flower press.", image: `${PICTURES}/barrier-dark.png`, alt: "Flower press", url: "https://example.com/press" },
    ],
  },
  finalActions: ["shortlist"],
};

/** A fare with one stop via London Heathrow (the route-rows recipe's shape, links-rows group). */
const ROUTE: Shown = {
  title: "Dublin to Reykjavík, Friday",
  components: [
    { id: "root", component: "Column", children: ["flights"] },
    { id: "flights", component: "List", children: { componentId: "flight-card", path: "/flights" } },
    { id: "flight-card", component: "Card", child: "flight-row" },
    { id: "flight-row", component: "Row", children: ["flight-mark", "flight-main", "flight-side"], align: "center" },
    { id: "flight-mark", component: "Mark", code: { path: "carrier" }, tone: { path: "carrierTone" } },
    { id: "flight-main", component: "Column", children: ["flight-route", "flight-fare"], weight: 1 },
    { id: "flight-route", component: "Route", from: { path: "from" }, to: { path: "to" }, duration: { path: "duration" }, stops: { path: "stops" } },
    { id: "flight-fare", component: "Text", text: { path: "fare" }, variant: "caption" },
    { id: "flight-side", component: "Column", children: ["flight-price", "flight-price-note"], align: "end" },
    { id: "flight-price", component: "Text", text: { path: "price" }, variant: "h2" },
    { id: "flight-price-note", component: "Text", text: { path: "priceNote" }, variant: "caption" },
  ],
  data: {
    flights: [
      { carrier: "BA", carrierTone: "info", from: { label: "06:40" }, to: { label: "15:55" }, duration: "9h 15m", stops: "1 stop via London Heathrow", fare: "British Airways · BA 831", price: "€236", priceNote: "return" },
      { carrier: "FI", carrierTone: "brand", from: { label: "13:05" }, to: { label: "16:10" }, duration: "3h 05m", stops: "Direct", fare: "Icelandair · FI 593", price: "€189", priceNote: "return" },
    ],
  },
};

/** A picture deck that turns over (viewer-fan group, "Wildlife photographs"): mai set `back`, so it is a flip deck. */
const DECK_PICTURES: Shown = {
  title: "Wildlife photographs",
  components: [
    { id: "root", component: "CardStack", label: "Wildlife photographs", children: { componentId: "front", path: "/cards" }, back: { componentId: "back", path: "/cards" } },
    { id: "front", component: "Column", children: ["front-image", "front-name", "front-credit"] },
    { id: "front-image", component: "Image", url: { path: "image" }, description: { path: "name" }, variant: "mediumFeature" },
    { id: "front-name", component: "Text", text: { path: "name" }, variant: "h3" },
    { id: "front-credit", component: "Text", text: { path: "credit" }, variant: "caption" },
    { id: "back", component: "Column", children: ["back-text"] },
    { id: "back-text", component: "Text", text: { path: "note" } },
  ],
  data: {
    cards: [
      { value: "vulture", name: "Griffon vulture", credit: "Photo by Niko Virtanen", image: `${PICTURES}/barrier-dark.png`, note: "Wingspan up to 2.8 m." },
      { value: "heron", name: "Grey heron", credit: "Photo by Ada Lind", image: `${PICTURES}/barrier-light.png`, note: "Stands still for minutes." },
      { value: "otter", name: "Otter", credit: "Photo by Sam Reyes", image: `${PICTURES}/barrier-dark.png`, note: "Holds its breath for four minutes." },
    ],
  },
};

const recipe = (r: Recipe, over: Partial<Shown> = {}): Shown => ({ title: r.title, summary: r.summary, components: r.components, data: r.data, finalActions: r.finalActions, ...over });
const deckMarks = Object.fromEntries((DECK.data.cards as Array<{ value: string }>).slice(0, 3).map((card, i) => [card.value, i === 1 ? "not-yet" : "knew"]));

const CASES: Case[] = [
  { id: "steps", note: "fault 4: a step's words after its number (a badge, a Text or a day's column) wrap inside the card; a price at a row's end stays on one line", cards: [METHOD, MENU, STEPS_OTHER] },
  { id: "headings", note: "fault 10: headings that start with their number keep it", cards: [HEADINGS] },
  { id: "bubbles", note: "fault 5: the answer bubble under a revealed question: wrong is the card's cross, right its tick", cards: [WRONG, RIGHT] },
  { id: "picture", note: "fault 7: a picture that opens shows keyboard focus inside its box (the shooter focuses it)", cards: [PICTURE] },
  { id: "ticks", note: "fault 8: unticked boxes and radios with an edge at 3:1, and a progress card's upcoming steps", cards: [TICKS, recipe(PROGRESS_CARD)] },
  {
    id: "targets",
    note: "fault 9: what a phone presses; the shooter measures each press with a coarse pointer",
    cards: [
      { ...CONTROLS, tag: true },
      recipe(LINKS),
      recipe(DECK, { later: { marks: deckMarks } }),
      recipe(SCORE_CARD),
    ],
  },
  { id: "tile", note: "a stat tile with no change on a first round: no empty band under its value", cards: [TILE] },
  { id: "side", note: "a side column aligned to the end: its link and button at the card's right", cards: [SIDE] },
  { id: "route", note: "a fare's stops under its line wrap rather than being cut at 390", cards: [ROUTE] },
  { id: "deck", note: "a picture deck that turns over: the opened card draws its picture at the card's width (the shooter opens it)", cards: [DECK_PICTURES] },
];

let serial = 0;
function recordOf(shown: Shown): { record?: CardRecord; errors?: unknown } {
  const given = Object.fromEntries(Object.entries(shown.data).filter(([, value]) => value !== undefined));
  const stored = validateCardStructure({ components: shown.components, data: given });
  if (!stored.ok) return { errors: stored.errors };
  serial += 1;
  return {
    record: {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: shown.uiId ?? `ui_livelook${String(serial).padStart(9, "0")}`,
      sessionKey: "agent:main:aa:gallery",
      projectId: null,
      title: shown.title,
      ...(shown.summary ? { summary: shown.summary } : {}),
      spec: stored.card as unknown as CardSpec,
      data: { ...given, ...shown.later },
      finalActions: shown.finalActions ?? [],
      wait: (shown.finalActions ?? []).length > 0,
      round: 1,
      revision: 1,
      state: shown.state ?? "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-12T00:00:00.000Z",
      updatedAt: "2026-10-12T00:00:00.000Z",
      answeredEntryId: shown.state === "answered" ? "entry-1" : null,
    } as CardRecord,
  };
}

const BUILT = CASES.map((c) => ({ c, cards: c.cards.map((shown) => ({ shown, ...recordOf(shown) })) }));
const RECORDS = new Map(BUILT.flatMap(({ cards }) => cards.flatMap(({ record }) => (record ? [[record.uiId, record] as const] : []))));
/** The least of a gateway the answer bubble's record read uses. */
const gateway = {
  request: async (method: string, request: { uiId?: string }) =>
    method === "ui.cards.get" && request.uiId ? { ok: true, payload: { card: RECORDS.get(request.uiId) ?? null } } : { ok: true, payload: {} },
};

function Chat({ children }: { children: ReactNode }) {
  const runtime = useExternalStoreRuntime({ messages: [] as never[], isRunning: false, convertMessage: (m: never) => m, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}>{children}</AssistantRuntimeProvider>;
}

function Bubble({ text, uiId }: { text: string; uiId: string }) {
  const entry = parseUiResponseEntry(text);
  useEffect(() => ensureCardRecord(gateway as never, uiId, "agent:main:aa:gallery"), [uiId]);
  if (!entry) return <pre className="g-log">no entry</pre>;
  // The user's column: the bubble at the right, as the thread draws a user turn.
  return (
    <div style={{ display: "flex", justifyContent: "flex-end", margin: "12px 0" }} data-bubble={uiId}>
      <UiResponseCard entry={entry} />
    </div>
  );
}

function Mount({ shown, record }: { shown: Shown; record: CardRecord }) {
  const [sending, setSending] = useState<string | undefined>(undefined);
  const head = cardHead(record);
  const frame = cardFrame(record);
  const answered = record.state === "answered" ? record.finalActions[0] : record.state === "closed" ? true : undefined;
  return (
    <div className="text-foreground text-base" data-reply>
      {shown.before ? (
        <div className={PROSE}>
          <p>{shown.before}</p>
        </div>
      ) : null}
      <div
        data-ui-cards="mount"
        data-ui-id={record.uiId}
        data-state={record.state}
        data-frame={frame}
        data-tag={shown.tag ? "answered" : undefined}
        className={frame === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
      >
        {head ? <CardHead head={head} /> : null}
        <UiSurface
          card={withHeadLine(record)}
          onAction={(press) => (record.finalActions.includes(press.name) && !shown.tag ? setSending(press.name) : undefined)}
          readOnly={answered !== undefined}
          answered={answered}
          sending={sending}
          density="comfortable"
          live
        />
        {shown.tag ? <AnsweredTag id="answered" text="Answered" reopenable onAction={() => undefined} readOnly={false} density="comfortable" live /> : null}
      </div>
      {shown.bubble ? <Bubble text={shown.bubble} uiId={record.uiId} /> : null}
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
    <Chat>
      <div className="g-wrap">
        <div className="g-top">
          <h1>Live look gallery · {theme}</h1>
        </div>
        {cases.map(({ c, cards }) => (
          <section key={c.id} className="g-section g-chat" data-section={c.id}>
            <p className="g-label">
              {c.id}
              <small>{c.note}</small>
            </p>
            {cards.map(({ shown, record, errors }, index) =>
              record ? (
                <div key={index} style={{ marginTop: index ? 18 : 0 }}>
                  <Mount shown={shown} record={record} />
                </div>
              ) : (
                <pre key={index} className="g-log" role="alert">
                  {JSON.stringify(errors, null, 1)}
                </pre>
              ),
            )}
          </section>
        ))}
      </div>
    </Chat>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
