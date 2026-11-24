/**
 * The Queues card gallery: the Resources page's Queues section body (`components/system-queues/QueuesCard.tsx`)
 * drawn from fixture readings of `system.queues.status` (`gallery-queues-fixtures.ts`), with no gateway. The card is presentational (the page's
 * `useSystemQueues` owns the poll), so the gallery hands it a reading directly.
 *
 * - `busy`: every table filled: six queues (one idle, so left out), twelve methods (the top ten by count shown, in
 *   name order), five broadcast events, three busy lanes, three event-loop blocks, one with a long suspect.
 * - `empty`: nothing queued, busy or stalled: the card's EmptyState.
 * - `poll`: the busy reading, and a Swap button (`data-swap`) that hands the card a second poll's reading: depths
 *   changed, `lane:subagent` added, `session-input` gone idle (removed), so rows keep their name order, update in
 *   place, and the arriving and leaving rows fade. `?poll=b` starts on the second reading.
 *
 * The theme is the app's own: next-themes with the `class` attribute under the `aa-theme` key, as `App.tsx` sets it;
 * `?theme=dark` writes that key before the first render. `?only=<section>,<section>` draws only those. Served by
 * `vite` from `ui/` at `/dev-cards/gallery-queues.html`; `gallery-queues.shoot.mjs` shoots it and checks the swap.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import { QueuesCard } from "../src/components/system-queues/QueuesCard";
import type { SystemQueuesStatus } from "../src/monitors/system-queues";
import { BUSY, EMPTY, POLL_B } from "./gallery-queues-fixtures";

const params = new URLSearchParams(window.location.search);
const themeParam = params.get("theme");
if (themeParam === "dark" || themeParam === "light") window.localStorage.setItem("aa-theme", themeParam);
const only = params.get("only")?.split(",").filter(Boolean);
const startOnB = params.get("poll") === "b";
document.body.classList.add("bg-background", "text-foreground", "font-sans");

/** The page's section around the card: its title, and the body inset to the title (`SECTION_BODY_CLASS`). */
function PageSection({ status }: { status: SystemQueuesStatus }) {
  return (
    <div>
      <h2 className="text-lg font-semibold leading-tight text-foreground">Queues</h2>
      <QueuesCard status={status} error={null} className="mt-6 sm:pl-12" />
    </div>
  );
}

function PollCase() {
  const [onB, setOnB] = useState(startOnB);
  return (
    <>
      <p className="g-label">
        poll
        <small>{onB ? "second reading" : "first reading"}</small>
        <button type="button" className="g-swap" data-swap onClick={() => setOnB((b) => !b)}>
          Swap
        </button>
      </p>
      <div data-poll-state={onB ? "b" : "a"}>
        <PageSection status={onB ? POLL_B : BUSY} />
      </div>
    </>
  );
}

const CASES: Array<{ id: string; note: string; render: () => JSX.Element }> = [
  { id: "busy", note: "every table filled", render: () => <PageSection status={BUSY} /> },
  { id: "empty", note: "nothing queued, busy or stalled", render: () => <PageSection status={EMPTY} /> },
];

function Gallery() {
  useEffect(() => {
    const ready = () => document.body.setAttribute("data-gallery-ready", "true");
    void document.fonts.ready.then(() => requestAnimationFrame(() => requestAnimationFrame(ready)));
  }, []);
  const show = (id: string) => !only || only.includes(id);
  return (
    <div className="g-wrap">
      <div className="g-top">
        <h1>Queues gallery</h1>
      </div>
      {CASES.filter((c) => show(c.id)).map((c) => (
        <section key={c.id} className="g-section" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.note}</small>
          </p>
          {c.render()}
        </section>
      ))}
      {show("poll") ? (
        <section className="g-section" data-section="poll">
          <PollCase />
        </section>
      ) : null}
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <ThemeProvider attribute="class" defaultTheme="light" storageKey="aa-theme">
      <Gallery />
    </ThemeProvider>
  </StrictMode>,
);
