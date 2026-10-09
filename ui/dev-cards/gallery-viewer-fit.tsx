/**
 * The viewer-fit gallery (planning/ui-cards/lanes/viewer-fit.md): pictures in cards whose box crops them, opened in
 * the full-screen viewer (components/Lightbox.tsx) and closed again, for frame recordings of the open and the close.
 * The fault on mai (UI 9d1e9f15d): after the viewer closed, the moving picture landed on a cover crop of itself
 * wherever the thumbnail draws its picture another way (a product picture drawn whole in its well, `fit: "contain"`),
 * then flicked to the thumbnail's own drawing; and every picture showed twice while it moved, its thumbnail under the
 * fading scrim and the moving one over it. Nothing here ships; it sits outside the app's entry
 * graph and is served by `vite` from `ui/` at `/dev-cards/gallery-viewer-fit.html`. Recorded by
 * `gallery-viewer-fit.frames.mjs`.
 *
 * - `feature`: a card with a 3:2 picture in the default 16:9 box (largeFeature), the name and a line under it.
 * - `portrait`: a 2:3 picture in the same 16:9 box, so the crop runs the other way.
 * - `contain`: a square product picture drawn whole in its 16:9 well (`fit: "contain"`, as the products recipe and the
 *   headphones card on mai draw them): the case that flicked on mai.
 * - `strip`: a list row whose body opens with a Row of four small pictures (the strip of 40 px squares, DECISIONS 53).
 *
 * Pictures are `https://images.example.com/viewer-fit/*.png`, which the recorder draws and serves. Motion's frame
 * loop is `window.__ucFrame` for the recorder. `?only=<section>`, `?theme=dark`.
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

const PICTURES = "https://images.example.com/viewer-fit";

// The recorder measures every frame in Motion's own frame loop (its postRender step, after the viewer's update and
// before the browser paints), so what it reads is what the frame shows.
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
    createdAt: "2026-10-09T20:00:00.000Z",
    updatedAt: "2026-10-09T20:00:00.000Z",
    answeredEntryId: null,
  };
}

/** A tile: a picture in a 16:9 box, the name and a line under it. */
const feature = (picture: string, name: string, line: string, fit?: "contain"): CardSpec => ({
  components: [
    { id: "root", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["picture", "name", "line"] },
    { id: "picture", component: "Image", url: `${PICTURES}/${picture}`, description: name, variant: "largeFeature", ...(fit ? { fit } : {}) },
    { id: "name", component: "Text", variant: "h3", text: name },
    { id: "line", component: "Text", variant: "caption", text: line },
  ],
});

/** A list row (a Card in a List) whose body opens with a Row of four small pictures: the strip. */
const STRIP: CardSpec = {
  components: [
    { id: "root", component: "List", direction: "vertical", children: ["item"] },
    { id: "item", component: "Card", child: "body" },
    { id: "body", component: "Column", children: ["pictures", "name", "line"] },
    { id: "pictures", component: "Row", align: "center", children: ["p1", "p2", "p3", "p4"] },
    { id: "p1", component: "Image", url: `${PICTURES}/landscape-3x2.png`, description: "The bay at dusk", variant: "smallFeature" },
    { id: "p2", component: "Image", url: `${PICTURES}/portrait-2x3.png`, description: "The tower", variant: "smallFeature" },
    { id: "p3", component: "Image", url: `${PICTURES}/wide-16x9.png`, description: "The terrace", variant: "smallFeature" },
    { id: "p4", component: "Image", url: `${PICTURES}/landscape-3x2-b.png`, description: "The pool", variant: "smallFeature" },
    { id: "name", component: "Text", variant: "h4", text: "Ta' Cenc Hotel" },
    { id: "line", component: "Text", variant: "caption", text: "Sannat, Gozo · cliffs and a quiet pool" },
  ],
} as CardSpec;

const CARDS = {
  feature: record("ui_viewerfitfeature00001", feature("landscape-3x2.png", "The bay at dusk", "A 3:2 picture in a 16:9 box")),
  portrait: record("ui_viewerfitportrait0001", feature("portrait-2x3.png", "The tower", "A 2:3 picture in a 16:9 box")),
  contain: record("ui_viewerfitcontain00001", feature("square-1x1.png", "Over-ear headphones", "A square picture drawn whole in a 16:9 well", "contain")),
  strip: record("ui_viewerfitstrip0000001", STRIP),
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
        <h1>Viewer-fit gallery · {theme}</h1>
      </div>
      <Section id="feature" label="a 3:2 picture in a 16:9 box" />
      <Section id="portrait" label="a 2:3 picture in a 16:9 box" />
      <Section id="contain" label="a square picture drawn whole (contain) in a 16:9 well" />
      <Section id="strip" label="a list row's strip of four small pictures" />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
