/**
 * The viewer-min gallery (planning/ui-cards/lanes/viewer-min.md, DECISIONS 80): small pictures drawn large in cards,
 * opened in the full-screen viewer (components/Lightbox.tsx). The fault: a picture whose own pixel size is smaller
 * than the box the card drew it in (a small source scaled up to fill a product's square box) opened at its own pixel
 * size, so the click zoomed it smaller than it was. Nothing here ships; it sits outside the app's entry graph and is
 * served by `vite` from `ui/` at `/dev-cards/gallery-viewer-min.html`. Shot by `gallery-viewer-min.shoot.mjs`.
 *
 * - `product`: two product tiles (the product-tiles recipe's tile: a large feature asked to cover, drawn square at the
 *   tile's width, DECISIONS 70), the first a 160 px square source in the 355 px square box, the second a 900 px one.
 * - `wide`: a product tile whose source is 160 by 120, so the square box crops a picture scaled up past the box.
 * - `contain`: a 200 by 150 source drawn whole (`fit: "contain"`) in a card's full-width 16:9 well.
 * - `pair`: a card with two 160 by 90 pictures, each drawn at the card's width: the second, reached with the arrows, is
 *   sized from its own drawing in the card.
 * - `large`: a 1200 by 800 picture in a 16:9 box, larger than its box: the viewer-fit rules, unchanged.
 *
 * Pictures are `https://images.example.com/viewer-min/*.png`, which the shooter draws and serves. Motion's frame loop
 * is `window.__ucFrame` for the shooter. `?only=<section>`, `?theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { frame } from "framer-motion";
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

const PICTURES = "https://images.example.com/viewer-min";

(window as unknown as { __ucFrame: typeof frame }).__ucFrame = frame;

function record(uiId: string, spec: CardSpec): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId,
    sessionKey: "agent:main:aa:gallery",
    projectId: null,
    title: "Pictures",
    spec,
    data: {},
    finalActions: [],
    wait: false,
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

type Product = { picture: string; name: string; price: string; line: string };

/** Product tiles as the product-tiles recipe draws them: a Grid of two columns, each a Card opening with a square picture. */
function products(items: Product[]): CardSpec {
  const components: CardSpec["components"] = [{ id: "root", component: "Grid", columns: 2, children: items.map((_, i) => `p${i}`) }];
  items.forEach((item, i) => {
    components.push(
      { id: `p${i}`, component: "Card", child: `p${i}-body` },
      { id: `p${i}-body`, component: "Column", children: [`p${i}-image`, `p${i}-name`, `p${i}-price`, `p${i}-line`] },
      { id: `p${i}-image`, component: "Image", url: `${PICTURES}/${item.picture}`, description: item.name, variant: "largeFeature", fit: "cover" },
      { id: `p${i}-name`, component: "Text", text: item.name, variant: "h2" },
      { id: `p${i}-price`, component: "Text", text: item.price, variant: "h2" },
      { id: `p${i}-line`, component: "Text", text: item.line, variant: "body" },
    );
  });
  return { components } as CardSpec;
}

/** A surface card with pictures at the card's width and a line under them. */
function pictures(urls: string[], fit: "contain" | "cover", name: string, line: string): CardSpec {
  return {
    components: [
      { id: "root", component: "Card", child: "body" },
      { id: "body", component: "Column", children: [...urls.map((_, i) => `img${i}`), "name", "line"] },
      ...urls.map((url, i) => ({ id: `img${i}`, component: "Image", url: `${PICTURES}/${url}`, description: `${name} (${i + 1})`, variant: "largeFeature", fit })),
      { id: "name", component: "Text", variant: "h3", text: name },
      { id: "line", component: "Text", variant: "caption", text: line },
    ],
  } as CardSpec;
}

const CARDS = {
  product: record(
    "ui_viewerminproduct00001",
    products([
      { picture: "small-160.png", name: "Desk lamp", price: "£39", line: "A 160 px square picture in a 355 px square box" },
      { picture: "square-900.png", name: "Floor lamp", price: "£129", line: "A 900 px square picture in the same box" },
    ]),
  ),
  wide: record(
    "ui_viewerminwide00000001",
    products([
      { picture: "small-160x120.png", name: "Kettle", price: "£25", line: "A 160 by 120 picture covering a square box" },
      { picture: "square-900.png", name: "Toaster", price: "£45", line: "A 900 px square picture" },
    ]),
  ),
  contain: record("ui_viewermincontain00001", pictures(["small-200x150.png"], "contain", "Over-ear headphones", "A 200 by 150 picture drawn whole in a 16:9 well")),
  pair: record("ui_viewerminpair00000001", pictures(["small-160x90.png", "small-160x90-b.png"], "cover", "The bay", "Two 160 by 90 pictures, each drawn at the card's width")),
  large: record("ui_viewerminlarge0000001", pictures(["large-1200x800.png"], "cover", "The harbour", "A 1200 by 800 picture in a 16:9 box")),
};

function Section({ id, label }: { id: keyof typeof CARDS; label: string }) {
  if (!shows(id)) return null;
  return (
    <section className="g-section g-chat" data-section={id}>
      <p className="g-label">
        {id}
        <small>{label}</small>
      </p>
      <div className="ui-card uc-mount" data-ui-cards="mount" data-ui-id={CARDS[id].uiId} data-state="open">
        <UiSurface card={CARDS[id]} onAction={() => {}} readOnly live />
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
        <h1>Viewer-min gallery · {theme}</h1>
      </div>
      <Section id="product" label="a 160 px source in a 355 px square product box, beside a 900 px one" />
      <Section id="wide" label="a 160 by 120 source covering a square product box" />
      <Section id="contain" label="a 200 by 150 source drawn whole in a 16:9 well" />
      <Section id="pair" label="two 160 by 90 sources at the card's width; the arrows move between them" />
      <Section id="large" label="a 1200 by 800 picture in a 16:9 box (larger than its box)" />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
