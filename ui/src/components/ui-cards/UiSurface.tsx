/**
 * The renderer (private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md 3, BUILD.md S7): a pure surface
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
 *
 * What a person types into an open card is also kept as the card's draft
 * (host/draft.ts): a remount of the surface (the thread drawn again when the
 * layout crosses the phone width, a later turn) or a reload starts the new
 * engine from the record's data with the draft's values laid over its
 * declared fields, and a form back on the step it was on. A dismiss, a press
 * that settles the card, a form's submit or skip and a new revision clear it.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CaptureSecret, Density, OpenLink, UiEvent } from "./components/contract";
import { CardSummaryContext } from "./components/card-summary";
import { OpenFileContext, type OpenFile } from "./components/file-opener";
import { RemovedFilesContext, type RemovedFilesStore } from "./components/removed-files";
import { FilesDrawnContext, type FilesDrawn } from "./components/files-drawn";
import { CollapsedFieldsContext, useCollapsedFieldsState } from "./components/collapsed-fields";
import { CardChangedContext, useCardEdits, type SaveValues } from "./host/live-sync";
import { AnsweredSecretsContext, FormDraftContext, SecretsRefusedContext, VaultAgainContext, type FormDraftApi } from "./components/form-context-b";
import { HostProvider, SurfaceView, type View } from "./host/binding";
import { DENY_WORKSPACE_LINKS, WorkspaceLinkContext, type WorkspaceLinkHost } from "./components/link-policy";
import { cardData, cardMessages, type CardRecord } from "./host/cardRecord";
import { clearDraft, readDraft, updateDraft } from "./host/draft";
import { readRemovedFiles, writeRemovedFiles } from "./host/removed-files";
import { collectFieldValues, declaredFieldPaths, withoutUnseenFiles } from "./host/fieldValues";
import { A2UI_VERSION, DISMISS_ACTION, REOPEN_ACTION, isAllowedLinkHref } from "./host/canon";
import { Engine, type UiError } from "./host/engine";
import { VIEWS } from "./host/registry";
import { useHitAreas } from "./components/hit-areas";
import "./styles";

/** A press as the surface hands it to its host: the event, and the declared fields' values read from the data model at that moment (BUILD.md S5). */
export type UiPress = UiEvent & { values: Record<string, unknown> };

export type UiSurfaceProps = {
  card: CardRecord;
  onAction: (press: UiPress) => void;
  captureSecret?: CaptureSecret;
  openLink?: OpenLink;
  /** Opens one of the card's files in a tab beside the chat (components/file-opener.ts); absent where nothing can. */
  openFile?: OpenFile;
  /** Viewer reachability and tab opener for `workspace://` links inside the card (A-1127-20). */
  workspaceLink?: WorkspaceLinkHost;
  /** Saves the card's field values for its agent as the person types (host/live-sync.ts); used only while the card can be answered here. */
  saveValues?: SaveValues;
  readOnly?: boolean;
  density?: Density;
  live?: boolean;
  /** The action that settled the card, or `true` when the transcript does not say; absent while it is open. */
  answered?: string | true;
  /** The action on its way while a press is sent: its button shows the spinner. */
  sending?: string;
  /**
   * The context of the press on its way, or of the answer: of several controls raising that action (a Shortlist on each
   * row), only the one whose declared context resolves to it spins and shows Done (live check 2026-10-12, fault 2).
   */
  pressContext?: Record<string, unknown>;
  /** On an answered card this chat may change: opens it again, as the answered tag's round x does; a deck's Start over passes its marks cleared. */
  reopen?: (values?: Record<string, unknown>) => void;
  /** The vault fields the answer carried, by binding name, from the chat's row about it: an answered form reads them back as "secret". */
  answeredSecrets?: readonly string[];
  /** The vault fields, by binding name, whose secret went with an answer that was refused: each must be filled again. */
  vaultAgain?: readonly string[];
  /** The views to draw with: the merged registry unless a test says otherwise. */
  views?: View[];
};

const NONE: readonly string[] = [];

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
  /** The card it was mounted for: whose fields its draft holds. */
  card: CardRecord;
  /** Whether a change in the data model is the person's typing on an open card, to be kept in its draft. */
  drafting: boolean;
  /** The lists of files that have drawn their chips, by component id: an undrawn one's kept list is left out of a press. */
  filesDrawn: Set<string>;
};

/** What decides the engine: the card and its spec. The revision only moves the data. */
const engineKey = (card: CardRecord): string => `${card.uiId}\n${JSON.stringify(card.spec)}`;

/** The reserved presses carry no values: a dismiss closes without an answer, a reopen withdraws one (BUILD.md S5). */
const CARRIES_NO_VALUES: ReadonlySet<string> = new Set([DISMISS_ACTION, REOPEN_ACTION]);

/** The card's declared field paths (never a `/__vault/` binding): what its draft may hold. */
const draftFields = (card: CardRecord): string[] => [...declaredFieldPaths(card.spec).values()];

/**
 * The draft typed before a remount or a reload, laid over the new engine's declared fields (and nothing else the
 * storage may hold), before the card is first drawn. An earlier revision's draft is void and goes.
 */
function restoreDraft(card: CardRecord, engine: Engine): void {
  clearDraft(card.uiId, card.revision);
  const draft = readDraft(card.uiId, card.revision);
  if (!draft) return;
  for (const path of draftFields(card)) {
    if (!Object.prototype.hasOwnProperty.call(draft.values, path)) continue;
    engine.process([{ version: A2UI_VERSION, updateDataModel: { surfaceId: card.uiId, path, value: draft.values[path] } }]);
  }
}

/** Writes every change to the card's declared fields into its draft while the card is open; returns the stop. */
function writeDraft(card: CardRecord, mounted: Mounted): () => void {
  const surface = mounted.engine.surface(card.uiId);
  if (!surface) return () => {};
  const fields = draftFields(card);
  const write = () => {
    if (!mounted.drafting) return;
    const values: Record<string, unknown> = {};
    for (const path of fields) {
      const value = surface.dataModel.get(path);
      if (value !== undefined) values[path] = value;
    }
    updateDraft(card.uiId, mounted.revision, (current) => ({ ...current, values }));
  };
  const subscriptions = fields.map((path) => surface.dataModel.subscribe(path, write));
  return () => {
    for (const subscription of subscriptions) subscription.unsubscribe();
  };
}

function mountCard(card: CardRecord, views: View[], onAction: (press: UiPress) => void, key: string, restore: boolean): Mounted {
  const mounted: Mounted = {
    key,
    revision: card.revision,
    engine: undefined as never,
    press: undefined as never,
    diagnostics: [],
    listeners: new Set(),
    card,
    drafting: false,
    filesDrawn: new Set(),
  };
  // The declared fields' values at the moment of the press, whichever way the press arrived.
  const press = (event: UiEvent): UiPress => {
    // A dismiss, or a press that settles the card, ends what was being typed into it.
    if (event.name === DISMISS_ACTION || card.finalActions.includes(event.name)) clearDraft(card.uiId);
    if (CARRIES_NO_VALUES.has(event.name)) return { ...event, values: {} };
    // A FormFlow skip (`allowSkip`) raises the form's own action with
    // `skipped: true` in its context: it carries that flag and no answers
    // (the door's FORM_SKIPPED_KEY, runtime/src/ui-cards/spec-fields.ts).
    if (event.context?.skipped === true) return { ...event, values: { skipped: true } };
    const surface = mounted.engine.surface(card.uiId);
    const read = (path: string) => surface?.dataModel.get(path);
    const values = surface ? withoutUnseenFiles(card.spec, collectFieldValues(card.spec, read), read, mounted.filesDrawn) : {};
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
  if (restore) restoreDraft(card, mounted.engine);
  return mounted;
}


export default function UiSurface({
  card,
  onAction,
  captureSecret,
  openLink,
  openFile,
  workspaceLink,
  saveValues,
  readOnly = true,
  density = "comfortable",
  live = false,
  answered,
  sending,
  pressContext,
  reopen,
  answeredSecrets,
  vaultAgain = NONE,
  views = VIEWS,
}: UiSurfaceProps) {
  // The latest handler, so a press on a long-lived engine reaches the current host.
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const dispatch = useRef((press: UiPress) => onActionRef.current(press)).current;
  // A link opens only where the canon allows (https, mailto, tel), whatever a binding resolved to.
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;
  const guardedOpenLink = useRef<OpenLink>((href) => {
    if (isAllowedLinkHref(href)) openLinkRef.current?.(href);
  }).current;

  // The spec of a stored card never changes after `ui_show`; read again, it is a new object with the same content.
  const specKey = useRef<{ spec: CardRecord["spec"]; uiId: string; key: string } | null>(null);
  if (specKey.current?.spec !== card.spec || specKey.current.uiId !== card.uiId) specKey.current = { spec: card.spec, uiId: card.uiId, key: engineKey(card) };
  const key = specKey.current.key;
  // The card may take a draft only where it can be answered: open, and in the chat that may answer it.
  const drafting = card.state === "open" && !readOnly;
  const [mounted, setMounted] = useState(() => mountCard(card, views, dispatch, key, drafting));
  let current = mounted;
  if (mounted.key !== key) {
    // A different card or spec: a fresh engine in the same commit (ui/AGENTS.md, derived state at render time).
    current = mountCard(card, views, dispatch, key, drafting);
    setMounted(current);
  }
  useEffect(() => () => current.engine.dispose(), [current]);
  // Subscribed in an effect, so a remount (and React's own rehearsal of one) subscribes again.
  useEffect(() => writeDraft(current.card, current), [current]);
  useLayoutEffect(() => {
    current.drafting = drafting;
  }, [current, drafting]);
  // A new revision of the same card: its data replaces the data model before the browser paints, in the same engine.
  // What was typed into the earlier revision is not carried across it, in the engine or in the draft.
  useLayoutEffect(() => {
    if (current.revision === card.revision) return;
    current.revision = card.revision;
    const was = current.drafting;
    current.drafting = false;
    current.engine.process([cardData(card)]);
    current.drafting = was;
    clearDraft(card.uiId, card.revision);
  }, [current, card]);
  // A form keeps its step in the same draft while the card can be answered.
  const uiId = card.uiId;
  const revision = card.revision;
  const formDraft = useMemo<FormDraftApi | null>(
    () =>
      drafting
        ? {
            step: (formId) => readDraft(uiId, revision)?.steps[formId],
            saveStep: (formId, step) => {
              if ((readDraft(uiId, revision)?.steps[formId] ?? 0) === step) return;
              updateDraft(uiId, revision, (draft) => ({ ...draft, steps: { ...draft.steps, [formId]: step } }));
            },
            clear: () => clearDraft(uiId),
          }
        : null,
    [drafting, uiId, revision],
  );

  const fillAgain = useMemo(() => ({ at: `${card.round}:${revision}`, names: vaultAgain }), [card.round, revision, vaultAgain]);

  // A list of files says when it has drawn its chips; until then a press leaves its kept list out.
  const filesDrawn = useMemo<FilesDrawn>(
    () => (listId) => {
      current.filesDrawn.add(listId);
      return () => current.filesDrawn.delete(listId);
    },
    [current],
  );
  // The files the person took off a list of files, by card and round: they outlive the agent's revisions.
  const round = card.round;
  const removedFiles = useMemo<RemovedFilesStore | null>(
    () =>
      drafting
        ? {
            read: (listId) => readRemovedFiles(uiId, round, listId),
            write: (listId, paths) => writeRemovedFiles(uiId, round, listId, paths),
          }
        : null,
    [drafting, uiId, round],
  );

  // The fields behind a link and which of them are open: open stays open while the card is on the page.
  const collapsedFields = useCollapsedFieldsState(current.card.spec?.components);
  // Whether the person changed a field from what the card drew, and the save of what they typed for the agent.
  const edits = useCardEdits(current.engine, card, drafting ? saveValues : undefined);

  const diagnostics = useSyncExternalStore(
    (listener) => {
      current.listeners.add(listener);
      return () => current.listeners.delete(listener);
    },
    () => current.diagnostics,
  );
  const surface = current.engine.surface(card.uiId);
  // On a touch screen, each control's press is fitted to the controls round it (live check 2026-10-12, recheck R13).
  const root = useRef<HTMLDivElement>(null);
  useHitAreas(root);

  return (
    <div ref={root} data-ui-cards="surface" data-ui-id={card.uiId} data-density={density} className="ui-card min-w-0">
      <HostProvider
        value={{
          onAction: (event) => dispatch(current.press(event)),
          readOnly,
          density,
          live,
          answered,
          sending,
          pressContext,
          reopen,
          captureSecret,
          // No opener from the chat means the anchor navigates itself; a guarded no-op here would swallow the click.
          openLink: openLink ? guardedOpenLink : undefined,
        }}
      >
        <CardSummaryContext.Provider value={typeof card.summary === "string" && card.summary.trim() ? card.summary.trim() : null}>
          <FormDraftContext.Provider value={formDraft}>
            <AnsweredSecretsContext.Provider value={answeredSecrets ?? null}>
              <SecretsRefusedContext.Provider value={card.secretsRefused === true}>
                <VaultAgainContext.Provider value={fillAgain}>
                <OpenFileContext.Provider value={openFile ?? null}>
                  <WorkspaceLinkContext.Provider value={workspaceLink ?? DENY_WORKSPACE_LINKS}>
                    <RemovedFilesContext.Provider value={removedFiles}>
                      <FilesDrawnContext.Provider value={filesDrawn}>
                        <CollapsedFieldsContext.Provider value={collapsedFields}>
                          <CardChangedContext.Provider value={edits.state}>{surface ? <SurfaceView surface={surface} /> : null}</CardChangedContext.Provider>
                        </CollapsedFieldsContext.Provider>
                      </FilesDrawnContext.Provider>
                    </RemovedFilesContext.Provider>
                  </WorkspaceLinkContext.Provider>
                </OpenFileContext.Provider>
                </VaultAgainContext.Provider>
              </SecretsRefusedContext.Provider>
            </AnsweredSecretsContext.Provider>
          </FormDraftContext.Provider>
        </CardSummaryContext.Provider>
      </HostProvider>
      {/* A save that failed, said quietly: what was typed stays here and goes with the answer (host/live-sync.ts). */}
      {drafting && saveValues ? (
        <p role="status" data-ui-cards="sync" className="uc-sync">
          {edits.unsaved ? "Your changes are not saved yet. They stay on this page and go with your answer." : null}
        </p>
      ) : null}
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
