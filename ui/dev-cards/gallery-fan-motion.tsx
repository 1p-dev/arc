/**
 * The fan's motion (planning/ui-cards DECISIONS 83, lane cards-fan-motion): the fanned-cards recipe's card drawn as the
 * chat draws it, with `?n=` cards (8, 12, 20; the recipe's five items repeated, each repeat a picture address of its
 * own so the page decodes as many pictures as it shows), in a stream that scrolls on its own container under a column
 * of replies, as the chat's does. The card record is the recipe's own build (`make-recipe-cases.mts`, written to
 * `./recipe-cases.json`, untracked). `?theme=dark` applies the app's theme class. Measured and shot by
 * `gallery-fan-motion.measure.mjs`. Served by `vite` from `ui/` at `/dev-cards/gallery-fan-motion.html`. Nothing here
 * ships.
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

const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const n = Math.max(1, Math.min(40, Number(params.get("n") ?? 8) || 8));
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

type Item = Record<string, unknown> & { title: string; value: string; image?: string; images?: Array<{ image: string; alt: string }> };

/** A picture address of its own for the k-th repeat, so each face decodes its own bitmap. */
const again = (url: string | undefined, k: number) => (url && k > 0 ? `${url}${url.includes("?") ? "&" : "?"}fan=${k}` : url);

/** The recipe's record with `n` items: the five repeated, each repeat named and addressed apart. */
function withItems(record: CardRecord, count: number): CardRecord {
  const data = record.data as { items: Item[] };
  const base = data.items;
  const items = Array.from({ length: count }, (_, i) => {
    const k = Math.floor(i / base.length);
    const item = base[i % base.length];
    if (k === 0) return item;
    return {
      ...item,
      value: `${item.value} ${k + 1}`,
      title: `${item.title} (${k + 1})`,
      image: again(item.image, k),
      images: item.images?.map((picture) => ({ ...picture, image: again(picture.image, k) as string })),
    };
  });
  return { ...record, data: { ...data, items } };
}

/** Earlier replies above the card, so the stream scrolls and the scrim has a page under it. */
const EARLIER = [
  "I looked at the main German marketplaces and a few export sites that ship across Europe.",
  "Most of them list both dealer and private cars; the export sites add delivery and registration help.",
  "Prices on the export sites already include the paperwork, so compare totals rather than list prices.",
  "If you want an electric car, the dealer sites have the better filters for range and charging.",
];

function Gallery() {
  const [record, setRecord] = useState<CardRecord | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch(params.get("cases") ?? "./recipe-cases.json")
      .then((response) => response.json() as Promise<Array<{ id: string; record?: CardRecord }>>)
      .then((all) => {
        const found = all.find((c) => c.id === "fanned-cards")?.record;
        if (!found) throw new Error("no fanned-cards case in recipe-cases.json");
        setRecord(withItems(found, n));
      })
      .catch((error: unknown) => setFailed(String(error)));
  }, []);
  useEffect(() => {
    if (!record) return;
    const ready = () => {
      document.querySelector("[data-ui-cards='mount']")?.scrollIntoView({ block: "center" });
      document.body.setAttribute("data-gallery-ready", "true");
    };
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, [record]);
  if (failed) return <p role="alert">{failed}</p>;
  if (!record) return null;
  const framing = cardFrame(record);
  const head = cardHead(record);
  return (
    <div className="g-stream">
      <div className="g-chat">
        {[...EARLIER, ...EARLIER, ...EARLIER].map((line, i) => (
          <div key={i} className={PROSE}>
            <p>{line}</p>
          </div>
        ))}
        <div className="text-foreground text-base" data-reply>
          <div className={PROSE}>
            <p>Google's top hits are below. Tap the stack to see them all.</p>
          </div>
          <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={framing} className={framing === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
            {head ? <CardHead head={head} /> : null}
            <UiSurface card={withHeadLine(record)} onAction={() => undefined} readOnly={false} density="comfortable" live />
          </div>
          <div className={PROSE}>
            <p>Want me to compare prices across them?</p>
          </div>
        </div>
        {EARLIER.map((line, i) => (
          <div key={`after-${i}`} className={PROSE}>
            <p>{line}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
