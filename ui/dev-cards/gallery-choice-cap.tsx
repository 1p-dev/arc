/**
 * The choice-cap gallery (planning/ui-cards/lanes/choice-cap.md): lists drawn whole where a cap was only a style
 * choice, and the way the gate's hint shows a list longer than a ChoiceCards takes. Nothing here ships; it sits outside
 * the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-choice-cap.html`. Shot by
 * `gallery-choice-cap.shoot.mjs`.
 *
 * - `strip`: two list rows, each with a strip of six small pictures (the picture-tiles recipe's row). The strip drew
 *   four and hid the rest, found only in the lightbox; it now draws all six, wrapping rather than widening the row.
 * - `choice`: the same rows as a ChoiceCards of rows, the strip inside each option's slot.
 * - `deck`: a deck of two faces, each a header picture and a strip of six: the face's count reads "1 / 7", where a
 *   hidden picture counted nothing and it stopped at "1 / 5".
 * - `ticks`: the 17-item packing list of steering round 32 as the hint's first way, a ChoicePicker of tick rows, three
 *   ticked: what a ChoiceCards of twelve dropped five of.
 *
 * Pictures are `https://images.example.com/demo/*.png`, which the shooter serves from the parity lane's drawings.
 * `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../src/components/ui-cards/host/canon";
import type { CardRecord, CardSpec } from "../src/components/ui-cards/host/cardRecord";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");
const shows = (section: string) => !only || only.includes(section);

const PICTURES = "https://images.example.com/demo";
const STRIP = ["food-at-ember-rye", "food-at-little-saffron", "food-at-harbour-noodle-bar", "charred-leeks-romesco", "lamb-shoulder", "burnt-honey-tart"].map(
  (name) => ({ image: `${PICTURES}/${name}.png`, alt: name.replace(/-/g, " ") }),
);

function record(uiId: string, title: string, spec: CardSpec, data: Record<string, unknown>, finalActions: string[] = []): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:aa:gallery",
    projectId: null,
    title,
    spec,
    data,
    finalActions,
    wait: finalActions.length > 0,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-10-11T10:00:00.000Z",
    updatedAt: "2026-10-11T10:00:00.000Z",
    answeredEntryId: null,
  };
}

const HOTELS = [
  { value: "lindenhof", title: "The Lindenhof", meta: "Altstadt · 0.3 mi from Marienplatz", image: `${PICTURES}/room-at-the-lindenhof.png`, alt: "A room", price: "£612", images: STRIP },
  { value: "isarblick", title: "Hotel Isarblick", meta: "Au-Haidhausen · riverside", image: `${PICTURES}/room-at-hotel-isarblick.png`, alt: "A room", price: "£489", images: STRIP },
];

/** The row the picture-tiles recipe draws: a thumbnail, the name, a meta line and the strip, the price at the end. */
const ROW: CardSpec["components"] = [
  { id: "hotel-title", component: "Text", text: { path: "title" }, variant: "h4" },
  { id: "hotel-meta", component: "Text", text: { path: "meta" }, variant: "caption" },
  { id: "hotel-images-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "smallFeature" },
  { id: "hotel-images", component: "Row", children: { componentId: "hotel-images-image", path: "images" } },
  { id: "hotel-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "smallFeature" },
  { id: "hotel-main", component: "Column", children: ["hotel-title", "hotel-meta", "hotel-images"], weight: 1 },
  { id: "hotel-price", component: "Text", text: { path: "price" }, variant: "h4" },
  { id: "hotel-row", component: "Row", children: ["hotel-image", "hotel-main", "hotel-price"], align: "start" },
] as CardSpec["components"];

const PACKING = [
  ["Thu", ["Passport", "Euros and a card", "Phone charger", "Sunscreen", "Sunglasses"]],
  ["Fri", ["Hiking boots", "Rain jacket", "Water bottle", "Snacks for Etna", "Head torch"]],
  ["Sat", ["Swimsuit", "Beach towel", "Snorkel", "Flip-flops", "Book"]],
  ["Sun", ["Smart shirt", "Gifts"]],
] as const;
const PACKING_ITEMS = PACKING.flatMap(([day, things]) => things.map((thing, i) => ({ value: `${day}-${i}`, label: thing, description: day })));

const CARDS = {
  strip: record(
    "ui_choicecapstrip0000001",
    "Two stays in Munich",
    {
      components: [
        { id: "root", component: "List", children: { componentId: "hotel-card", path: "/hotels" } },
        { id: "hotel-card", component: "Card", child: "hotel-row" },
        ...ROW,
      ],
    } as CardSpec,
    { hotels: HOTELS },
  ),
  choice: record(
    "ui_choicecapchoice000001",
    "Pick a stay",
    {
      components: [
        { id: "root", component: "ChoiceCards", columns: 1, options: { path: "/hotels" }, value: { path: "/selection" }, children: { componentId: "hotel-row", path: "/hotels" }, action: { event: { name: "choose" } } },
        ...ROW,
      ],
    } as CardSpec,
    { hotels: HOTELS, selection: "" },
    ["choose"],
  ),
  deck: record(
    "ui_choicecapdeck00000001",
    "Two dinners",
    {
      components: [
        { id: "root", component: "CardStack", label: "Two dinners", children: { componentId: "dish", path: "/dishes" } },
        { id: "dish", component: "Card", child: "dish-body" },
        { id: "dish-body", component: "Column", children: ["dish-image", "dish-title", "dish-images"] },
        { id: "dish-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "mediumFeature" },
        { id: "dish-title", component: "Text", text: { path: "title" }, variant: "h4" },
        { id: "dish-images-image", component: "Image", url: { path: "image" }, description: { path: "alt" }, variant: "smallFeature" },
        { id: "dish-images", component: "Row", children: { componentId: "dish-images-image", path: "images" } },
      ],
    } as CardSpec,
    {
      dishes: [
        { title: "Ember & Rye", image: `${PICTURES}/wild-mushroom-orzo.png`, alt: "Orzo", images: STRIP },
        { title: "Little Saffron", image: `${PICTURES}/crispy-squid.png`, alt: "Squid", images: STRIP },
      ],
    },
  ),
  ticks: record(
    "ui_choicecapticks0000001",
    "Packing for Sicily",
    {
      components: [
        { id: "root", component: "Column", children: ["list", "save"] },
        { id: "list", component: "ChoicePicker", label: "Packed so far", variant: "multipleSelection", displayStyle: "checkbox", options: { path: "/items" }, value: { path: "/packed" } },
        { id: "save", component: "Button", label: "Save packed items", variant: "primary", action: { event: { name: "save" } } },
      ],
    } as CardSpec,
    { items: PACKING_ITEMS, packed: ["Thu-0", "Thu-1", "Fri-0"] },
    ["save"],
  ),
};

const LABELS: Record<keyof typeof CARDS, string> = {
  strip: "list rows with a strip of six: every picture drawn",
  choice: "the same rows as a pick: the strip in each option",
  deck: "a deck face folds its strip into a count of all seven",
  ticks: "17 packing items, the hint's first way: tick rows",
};

function Section({ id }: { id: keyof typeof CARDS }) {
  if (!shows(id)) return null;
  return (
    <section className="g-section g-chat" data-section={id}>
      <p className="g-label">
        {id}
        <small>{LABELS[id]}</small>
      </p>
      <div className="ui-card uc-mount" data-ui-cards="mount" data-ui-id={CARDS[id].uiId} data-state="open">
        <UiSurface card={CARDS[id]} onAction={() => {}} readOnly={false} live />
      </div>
    </section>
  );
}

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Choice-cap gallery · {theme}</h1>
      </div>
      <Section id="strip" />
      <Section id="choice" />
      <Section id="deck" />
      <Section id="ticks" />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
