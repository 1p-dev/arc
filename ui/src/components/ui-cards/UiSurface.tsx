/**
 * The renderer (planning/ui-cards/DESIGN.md 3, BUILD.md S7): a pure surface
 * over the engine adapter. It takes a stored card, feeds the engine from
 * `card.spec` and `card.data`, draws the resolved tree with the merged view
 * registry, and turns a press into `onAction({ name, context })` with the
 * context resolved against the data model. No gateway, router or store inside;
 * `readOnly` defaults to true and only the host that may answer opts out. An
 * engine refusal or a render-time condition draws as a local diagnostic (the
 * engine's default strictness); the mount wraps the whole thing in an
 * `ErrorBoundary` for what still throws.
 *
 * One engine per card revision: a `ui_update` replaces the spec and the data
 * wholesale, so the data model a person was typing into is not carried across
 * it; a refetch of the same revision keeps the engine and the typing.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CaptureSecret, Density, OpenLink, UiEvent } from "./components/contract";
import { HostProvider, SurfaceView, type View } from "./host/binding";
import { cardMessages, type CardRecord } from "./host/cardRecord";
import { collectFieldValues } from "./host/fieldValues";
import { isAllowedLinkHref } from "./host/canon";
import { Engine, type UiError } from "./host/engine";
import { VIEWS } from "./host/registry";
import "./styles";

/** A press as the surface hands it to its host: the event, and the declared fields' values read from the data model at that moment (BUILD.md S5). */
export type UiPress = UiEvent & { values: Record<string, unknown> };

export type UiSurfaceProps = {
  card: CardRecord;
  onAction: (press: UiPress) => void;
  captureSecret?: CaptureSecret;
  openLink?: OpenLink;
  readOnly?: boolean;
  density?: Density;
  live?: boolean;
  /** The action that settled the card, or `true` when the transcript does not say; absent while it is open. */
  answered?: string | true;
  /** The action on its way while a press is sent: its button shows the spinner. */
  sending?: string;
  /** The views to draw with: the merged registry unless a test says otherwise. */
  views?: View[];
};

/** The engine for one card revision and the diagnostics it has reported, as an external store. */
type Mounted = {
  key: string;
  engine: Engine;
  /** Turns an event into the press the host receives, with the fields' values. */
  press: (event: UiEvent) => UiPress;
  diagnostics: UiError[];
  listeners: Set<() => void>;
};

function mountCard(card: CardRecord, views: View[], onAction: (press: UiPress) => void): Mounted {
  const mounted: Mounted = { key: `${card.uiId}@${card.revision}`, engine: undefined as never, press: undefined as never, diagnostics: [], listeners: new Set() };
  // The declared fields' values at the moment of the press, whichever way the press arrived.
  const press = (event: UiEvent): UiPress => {
    const surface = mounted.engine.surface(card.uiId);
    const values = surface ? collectFieldValues(card.spec, (path) => surface.dataModel.get(path)) : {};
    return { ...event, values };
  };
  mounted.press = press;
  mounted.engine = new Engine({
    catalogueId: card.catalogue,
    views,
    onAction: (action) => onAction(press({ name: action.name, context: action.context })),
    onError: (error) => {
      mounted.diagnostics = [...mounted.diagnostics, error];
      for (const listener of mounted.listeners) listener();
    },
  });
  mounted.engine.process(cardMessages(card));
  return mounted;
}

export default function UiSurface({
  card,
  onAction,
  captureSecret,
  openLink,
  readOnly = true,
  density = "comfortable",
  live = false,
  answered,
  sending,
  views = VIEWS,
}: UiSurfaceProps) {
  // The latest handler, so a press on a long-lived engine reaches the current host.
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const dispatch = useRef((press: UiPress) => onActionRef.current(press)).current;
  // A link opens only where the canon allows (https, mailto), whatever a binding resolved to.
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;
  const guardedOpenLink = useRef<OpenLink>((href) => {
    if (isAllowedLinkHref(href)) openLinkRef.current?.(href);
  }).current;

  const key = `${card.uiId}@${card.revision}`;
  const [mounted, setMounted] = useState(() => mountCard(card, views, dispatch));
  let current = mounted;
  if (mounted.key !== key) {
    // A new revision: a fresh engine in the same commit (ui/AGENTS.md, derived state at render time).
    current = mountCard(card, views, dispatch);
    setMounted(current);
  }
  useEffect(() => () => current.engine.dispose(), [current]);

  const diagnostics = useSyncExternalStore(
    (listener) => {
      current.listeners.add(listener);
      return () => current.listeners.delete(listener);
    },
    () => current.diagnostics,
  );
  const surface = current.engine.surface(card.uiId);

  return (
    <div data-ui-cards="surface" data-ui-id={card.uiId} data-density={density} className="ui-card min-w-0">
      <HostProvider value={{ onAction: (event) => dispatch(current.press(event)), readOnly, density, live, answered, sending, captureSecret, openLink: guardedOpenLink }}>
        {surface ? <SurfaceView surface={surface} /> : null}
      </HostProvider>
      {diagnostics.length > 0 ? (
        <ul role="note" data-ui-cards="diagnostics" className="m-0 mt-2 list-none p-0 text-xs text-muted-foreground">
          {diagnostics.map((error, index) => (
            <li key={index}>
              {error.code}: {error.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
