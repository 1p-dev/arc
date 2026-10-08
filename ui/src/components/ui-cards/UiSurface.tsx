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
 * One engine per card and spec. A new revision (the agent's `ui_update`, a
 * reopen) replaces the data model wholesale, so what a person was typing is
 * not carried across it, but in the same engine: the card changes in place,
 * no view is drawn again, and component state such as a form's step survives
 * (DECISIONS 27 and 41). A refetch of the same revision keeps the engine and
 * the typing. A different spec, which no update makes, gets a fresh engine.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CaptureSecret, Density, OpenLink, UiEvent } from "./components/contract";
import { HostProvider, SurfaceView, type View } from "./host/binding";
import { cardData, cardMessages, type CardRecord } from "./host/cardRecord";
import { collectFieldValues } from "./host/fieldValues";
import { DISMISS_ACTION, REOPEN_ACTION, isAllowedLinkHref } from "./host/canon";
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

/** The engine for one card and spec and the diagnostics it has reported, as an external store. */
type Mounted = {
  key: string;
  /** The revision whose data the engine's data model was last given. */
  revision: number;
  engine: Engine;
  /** Turns an event into the press the host receives, with the fields' values. */
  press: (event: UiEvent) => UiPress;
  diagnostics: UiError[];
  listeners: Set<() => void>;
};

/** What decides the engine: the card and its spec. The revision only moves the data. */
const engineKey = (card: CardRecord): string => `${card.uiId}\n${JSON.stringify(card.spec)}`;

/** The reserved presses carry no values: a dismiss closes without an answer, a reopen withdraws one (BUILD.md S5). */
const CARRIES_NO_VALUES: ReadonlySet<string> = new Set([DISMISS_ACTION, REOPEN_ACTION]);

function mountCard(card: CardRecord, views: View[], onAction: (press: UiPress) => void, key: string): Mounted {
  const mounted: Mounted = { key, revision: card.revision, engine: undefined as never, press: undefined as never, diagnostics: [], listeners: new Set() };
  // The declared fields' values at the moment of the press, whichever way the press arrived.
  const press = (event: UiEvent): UiPress => {
    if (CARRIES_NO_VALUES.has(event.name)) return { ...event, values: {} };
    // A FormFlow skip (`allowSkip`) raises the form's own action with
    // `skipped: true` in its context: it carries that flag and no answers
    // (the door's FORM_SKIPPED_KEY, runtime/src/ui-cards/spec-fields.ts).
    if (event.context?.skipped === true) return { ...event, values: { skipped: true } };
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

  // The spec of a stored card never changes after `ui_show`; read again, it is a new object with the same content.
  const specKey = useRef<{ spec: CardRecord["spec"]; uiId: string; key: string } | null>(null);
  if (specKey.current?.spec !== card.spec || specKey.current.uiId !== card.uiId) specKey.current = { spec: card.spec, uiId: card.uiId, key: engineKey(card) };
  const key = specKey.current.key;
  const [mounted, setMounted] = useState(() => mountCard(card, views, dispatch, key));
  let current = mounted;
  if (mounted.key !== key) {
    // A different card or spec: a fresh engine in the same commit (ui/AGENTS.md, derived state at render time).
    current = mountCard(card, views, dispatch, key);
    setMounted(current);
  }
  useEffect(() => () => current.engine.dispose(), [current]);
  // A new revision of the same card: its data replaces the data model before the browser paints, in the same engine.
  useLayoutEffect(() => {
    if (current.revision === card.revision) return;
    current.revision = card.revision;
    current.engine.process([cardData(card)]);
  }, [current, card]);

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
      <HostProvider
        value={{
          onAction: (event) => dispatch(current.press(event)),
          readOnly,
          density,
          live,
          answered,
          sending,
          captureSecret,
          // No opener from the chat means the anchor navigates itself; a guarded no-op here would swallow the click.
          openLink: openLink ? guardedOpenLink : undefined,
        }}
      >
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
