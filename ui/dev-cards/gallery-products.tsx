/**
 * The products gallery (lane cards-products): the products recipe
 * (runtime/assets/ui-cards/recipes/product-tiles.json) drawn as the chat draws a
 * card an agent sent as components, between two lines of a mock reply, so it
 * can be set beside the demo's stays and its opened stack card
 * (planning/ui-cards/demo/easy-cards-v2.html has no products section). The
 * case is the record `ui_show`'s own build makes of the recipe, read from
 * `./recipe-cases.json` beside this page (`make-recipe-cases.mts`, untracked).
 * It is mounted the way `chat/UiCardEntry.tsx` mounts a card: the frame from
 * `chat/frame.ts`, the head from `chat/head.ts` and `chat/CardHead.tsx`, then
 * the real `UiSurface`. `?theme=dark` applies the app's theme class;
 * `?cases=<url>` reads another case file. Served by `vite` from `ui/` at
 * `/dev-cards/gallery-products.html`; shot by `gallery-products.shoot.mjs`.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";

/** The reply's prose block, as markdown.tsx draws an agent's text. */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

/** The agent's words around the card: the operator's ask in chat 0e3ee21c was "show me 3 top-spec desktops to buy, with prices". */
const BEFORE = "Three top-spec desktops, one of each kind, with the makers' own UK prices.";
const AFTER = "The Legion is the best value for games and creative work; the P8 if you need ECC memory and on-site support.";

type Case = { id: string; record?: CardRecord; errors?: unknown[] };

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

function Mount({ record }: { record: CardRecord }) {
  const framing = cardFrame(record);
  const head = cardHead(record);
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>{BEFORE}</p>
      </div>
      <div
        data-ui-cards="mount"
        data-ui-id={record.uiId}
        data-state={record.state}
        data-frame={framing}
        className={framing === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
      >
        {head ? <CardHead head={head} /> : null}
        <UiSurface card={withHeadLine(record)} onAction={() => undefined} readOnly={false} density="comfortable" live />
      </div>
      <div className={PROSE}>
        <p>{AFTER}</p>
      </div>
    </div>
  );
}

function Gallery() {
  const [found, setFound] = useState<Case | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch(params.get("cases") ?? "./recipe-cases.json")
      .then((response) => response.json() as Promise<Case[]>)
      .then((all) => {
        const products = all.find((c) => c.id === "products");
        if (products) setFound(products);
        else setFailed("No products case: run make-recipe-cases.mts first.");
      })
      .catch((error: unknown) => setFailed(String(error)));
  }, []);
  useEffect(() => {
    if (!found) return;
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, [found]);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Products gallery · {theme}</h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {found ? (
        <section className="g-section g-chat" data-section="products">
          <p className="g-label">
            products
            <small>recipe</small>
          </p>
          {found.record ? <Mount record={found.record} /> : <pre className="g-log">{JSON.stringify(found.errors, null, 1)}</pre>}
        </section>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
