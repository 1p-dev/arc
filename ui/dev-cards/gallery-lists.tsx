/**
 * The lists gallery: whole template cards drawn as the chat draws them, in
 * the mount's frame (`ui-card uc-frame`) through the real `UiSurface`, one
 * per case. The cases are card records written by a template expansion (the
 * lists lane's `make-cases.mts` under `.local/cards-shots/lists/`), read from
 * `?cases=<url>` (default `./lists-cases.json` beside this page, untracked).
 * `?theme=dark` applies the app's theme class; `?only=<id>,<id>` draws a
 * subset. Served by `vite` from `ui/` at `/dev-cards/gallery-lists.html`.
 * Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import "../src/components/ui-cards/styles";
import UiSurface, { type UiPress } from "../src/components/ui-cards/UiSurface";
import type { CardRecord } from "../src/components/ui-cards/host/cardRecord";

type Case = { id: string; template: string; record?: CardRecord; errors?: unknown[] };

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const only = params.get("only")?.split(",").filter(Boolean);
document.documentElement.classList.toggle("dark", theme === "dark");
document.body.classList.add("bg-page", "text-foreground");

function Mount({ record }: { record: CardRecord }) {
  const [log, setLog] = useState<string[]>([]);
  const onAction = (press: UiPress) => setLog((lines) => [...lines, JSON.stringify({ name: press.name, values: press.values })].slice(-3));
  return (
    <>
      <div data-ui-cards="mount" data-ui-id={record.uiId} data-state={record.state} className="ui-card uc-frame">
        <UiSurface card={record} onAction={onAction} readOnly={false} density="comfortable" live />
      </div>
      {log.length ? <pre className="g-log text-muted-foreground">{log.join("\n")}</pre> : null}
    </>
  );
}

function Gallery() {
  const [cases, setCases] = useState<Case[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    fetch(params.get("cases") ?? "./lists-cases.json")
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
        <h1>Lists gallery · {theme}</h1>
      </div>
      {failed ? <p role="alert">{failed}</p> : null}
      {(cases ?? []).map((c) => (
        <section key={c.id} className="g-section g-chat" data-section={c.id}>
          <p className="g-label">
            {c.id}
            <small>{c.template}</small>
          </p>
          {c.record ? <Mount record={c.record} /> : <pre className="g-log">{JSON.stringify(c.errors, null, 1)}</pre>}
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
