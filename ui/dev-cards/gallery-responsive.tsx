/**
 * The responsive gallery (planning/ui-cards/lanes/responsive.md): cards the agent composed and cards shown before recipes, drawn
 * as the chat draws them, in the mount (`ui-card uc-mount`, or the frame) through the real `UiSurface`, each between
 * two lines of a mock reply. The cases are written to the untracked `./responsive-cases.json` by
 * `gallery-responsive.shoot.mjs` from the live records (the operator's booking-style hotel card and the grid of hotel
 * tiles from chat bc30294b, the accommodation reference cards from chat 27907325), layout-3's picture tiles, the
 * stored cards' fixtures that must keep their layout (rows with a thumbnail, the compare table, the flights grid, stat
 * tiles, numbered steps) and a few composed cards that isolate one rule each. `?only=<id>,<id>`, `?theme=dark`.
 * Served by `vite` from `ui/` at `/dev-cards/gallery-responsive.html`; nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface from "../src/components/ui-cards/UiSurface";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";
import { cardFrame } from "../src/components/ui-cards/chat/frame";

/** The reply's prose block, as markdown.tsx draws an agent's text (copied, so it can drift). */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

type Case = { id: string; label: string; record: CardRecord };

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

function Mount({ record }: { record: CardRecord }) {
  const framed = cardFrame(record) === "frame";
  return (
    <div className="text-foreground text-base" data-reply>
      <div className={PROSE}>
        <p>Here is what I found, laid out for a quick read.</p>
      </div>
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} data-frame={cardFrame(record)} className={framed ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}>
        <UiSurface card={record} onAction={() => {}} readOnly={false} density="comfortable" live />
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
    fetch(params.get("cases") ?? "./responsive-cases.json")
      .then((response) => response.json() as Promise<Case[]>)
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
        <h1>Responsive gallery · {theme}</h1>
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
