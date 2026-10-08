/**
 * The recipes gallery (planning/ui-cards DECISIONS 60): every recipe under
 * runtime/assets/ui-cards/recipes drawn as the chat draws a card an agent sent
 * as components, nothing behind it but those. The cases are the card records
 * `ui_show`'s own build makes of each recipe (`make-recipe-cases.mts`, written
 * to `./recipe-cases.json` beside this page, untracked). Each is mounted the
 * way `chat/UiCardEntry.tsx` mounts a card: the frame decided by
 * `chat/frame.ts`, the record's title and summary drawn over it by
 * `chat/CardHead.tsx` when `chat/head.ts` says so, then the real `UiSurface`.
 * Each card sits between two lines of a mock reply wearing the reply's prose
 * classes (copied from assistant-ui/thread/markdown.tsx, so they can drift).
 * `?theme=dark` applies the app's theme class; `?only=<id>,<id>` draws a
 * subset; `?cases=<url>` reads another case file. Served by `vite` from `ui/`
 * at `/dev-cards/gallery-recipes.html`. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";
import { CardHead } from "../src/components/ui-cards/chat/CardHead";
import { cardFrame } from "../src/components/ui-cards/chat/frame";
import { cardHead, withHeadLine } from "../src/components/ui-cards/chat/head";

/** The reply's prose block, as markdown.tsx draws an agent's text. */
const PROSE =
  "prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed";

type Case = { id: string; before?: string; after?: string; record?: CardRecord; errors?: unknown[] };

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-background", "text-foreground");

function Mount({ record, before, after }: { record: CardRecord; before?: string; after?: string }) {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
  const framing = cardFrame(record);
  const head = cardHead(record);
  return (
    <>
      <div className="text-foreground text-base" data-reply>
        {before ? (
          <div className={PROSE}>
            <p>{before}</p>
          </div>
        ) : null}
        <div
          data-ui-cards="mount"
          data-ui-id={record.uiId}
          data-state={record.state}
          data-frame={framing}
          className={framing === "frame" ? "ui-card uc-mount uc-frame" : "ui-card uc-mount"}
        >
          {head ? <CardHead head={head} /> : null}
          <UiSurface card={withHeadLine(record)} onAction={onAction} readOnly={false} density="comfortable" live />
        </div>
        {after ? (
          <div className={PROSE}>
            <p>{after}</p>
          </div>
        ) : null}
      </div>
      {log.length ? <pre className="g-log text-muted-foreground">{log.join("\n")}</pre> : null}
    </>
  );
}

function Gallery() {
  const [cases, setCases] = useState<Case[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch(params.get("cases") ?? "./recipe-cases.json")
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
        <h1>Recipes gallery · {theme}</h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {(cases ?? []).map((c) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>recipe</small>
          </p>
          {c.record ? <Mount record={c.record} before={c.before} after={c.after} /> : <pre className="g-log">{JSON.stringify(c.errors, null, 1)}</pre>}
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
