/**
 * The chat mount for a `ui_show` tool call (private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md 5,
 * BUILD.md S5 to S7, DECISIONS 41), registered beside `UserPromptCardWrapper`
 * in `AssistantMessage.tsx`'s segments. It reads the card id from the tool
 * result, reads the record once per card per page (chat/cardRecords.ts), and
 * draws the surface from the card chunk (chat/cardsChunk.ts, its download
 * started as the mount first draws, beside the read) in a mount whose height
 * is reserved until the card draws. The runtime says when the card moves
 * (`ui.cards.changed`: an answer, a reopen, a dismiss, the agent's
 * `ui_update`), and the page reads the record again once, so an open page, a
 * reload and a second tab all show the same state with nothing stored
 * locally, and a streaming reply, a new entry or a parent re-render never
 * remounts or re-reads the card. Only the chat whose session
 * owns the card may answer; everywhere else the card is read-only. A card
 * new to the person enters with one short move; one already in the
 * transcript at load is drawn at rest. A locked card that waited for input
 * carries the answered or closed tag in its head, top right, and the button
 * whose action answered it shows Done (private-repo/1p/plans/ui-cards/sections/06-look-and-motion.md,
 * locking); a card that only shows something never wears the tag. A new
 * revision draws in place: the same mount, the same engine, and never the
 * placeholder again (private-repo/1p/plans/ui-cards/, fault 2).
 */
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useAuiState } from "@assistant-ui/store";
import { toast } from "sonner";
import { OPEN_ADD_ACCOUNT_ACTION, useAddAccountFromChat } from "@/components/add-account/AddAccountFromChat";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { CompactLayoutContext, MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import { HOLD_REPLY_START } from "@/components/assistant-ui/thread/reply-start-hold";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { CardTabPointer } from "@/components/panels/CardTabPointer";
import { useGateway } from "@/gateway/hooks";
import { MarkdownAssetsContext } from "@/components/markdown/assets-context";
import { isWorkspaceHref } from "@/lib/link-allow-list";
import { parseWorkspaceHref } from "@/lib/workspace-link";
import { useAccessibleWorkspaces } from "@/lib/workspace-link-access";
import { workspaceLinkRoute } from "@/lib/workspace-link-kind";
import type { CardRecord } from "../host/cardRecord";
import type { UiPress } from "../UiSurface";
import type { SaveValues } from "../host/live-sync";
import type { UiResponseEnvelope } from "../host/uiResponse";
import { entersWithMove, markDrawn } from "./arrival";
import { CardEntrance } from "./CardEntrance";
import { CardHead } from "./CardHead";
import { cardMarkdownAssets } from "./card-markdown-assets";
import { asksForInput, cardFrame } from "./frame";
import { cardHead } from "./head";
import { ensureCardRecord, readCardLoad, refreshCardRecord, subscribeCardRecord, watchCardChanges, type CardLoad } from "./cardRecords";
import { loadCardsChunk, useCardsChunk } from "./cardsChunk";
import { PRESS_IN_READ_ONLY_CHAT, PRESS_REFUSED_BY_CHAT, pressFailure, subscribePressOutcome } from "./pressOutcomes";
import { declaredContext } from "./pressContext";
import { pressPreviewText } from "./preview";
import { questionRevealed } from "./quiz";
import { DISMISS_ACTION, REOPEN_ACTION } from "./reservedActions";
import { HiddenCardActionsContext, stripLiftedCardActions } from "./lifted-actions";
import { dropSentDrafts } from "./sent-draft";
import { lastCardAction, lastCardContext, lastCardSecrets } from "./transcript";
import { dropVaultAgain, readVaultAgain, rememberVaultAgain, subscribeVaultAgain } from "./vault-again";
import { useCardVaultCapture, VAULT_VALUE_PREFIX } from "./vaultCapture";
import "../styles/tokens.css";
import "../styles/surfaces.css";
import "../styles/chat.css";
import { rememberedHeight, rememberHeight } from "./heights";

/** The control that shows the card somewhere else, drawn by the mount since it knows the card's name and its answer. */
export type CardPlaceControl = (card: {
  title: string;
  /** An answer is on its way: this mount must stay until it has gone, so the card is not to be moved. */
  answering: boolean;
  /** The answer has not reached the runtime: this page must not close until it has. */
  unsent: boolean;
  /** Why the last answer was not taken, while the card says so. */
  refusal?: string;
}) => ReactNode;

export type UiCardEntryProps = {
  args: Record<string, unknown>;
  toolCallId?: string;
  result: unknown;
  isRunning: boolean;
  /** When the reply carrying the call began: a reply begun after the chat loaded is new to the person. */
  createdAt?: Date;
  /**
   * Told, before the browser paints, once the card has drawn or can draw nothing (missing, or not loaded): a card tab
   * swapping in a redrawn card holds the old one until then (panels/CardTabBody.tsx).
   */
  onSettled?: () => void;
  /** Only where the card can be moved, and drawn only on a card this chat may answer. */
  placeControl?: CardPlaceControl;
  /** The control stands apart from the card (a tab's band), so the card keeps no place for it. */
  placeControlApart?: boolean;
};

function uiIdOf(value: unknown): string | null {
  const uiId = (value as { uiId?: unknown } | null)?.uiId;
  return typeof uiId === "string" && uiId.startsWith("ui_") ? uiId : null;
}

/**
 * The `uiId` from a `ui_show` result (BUILD.md S3), as history or the live run
 * hands it over: the tool's JSON as an object, as text, or as text parts. The
 * runtime may put a note in front of a tool's own result (the success after a
 * failure hint, runtime/src/agents/memory/turn-failures.ts, ends in a `---`
 * line), so the JSON is read from the first line that opens one and parses to
 * the end. Prose that only mentions an id is not a result.
 */
export function readUiId(result: unknown): string | null {
  return uiIdOf(readShowResult(result));
}

/** The `ui_show` result's JSON object, read as `readUiId` describes; null when there is none naming a card. */
function readShowResult(result: unknown): Record<string, unknown> | null {
  if (Array.isArray(result)) {
    return readShowResult(
      result
        .filter((part): part is { type: "text"; text: string } => (part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string")
        .map((part) => part.text)
        .join("\n"),
    );
  }
  if (typeof result !== "string") return result && typeof result === "object" && uiIdOf(result) ? (result as Record<string, unknown>) : null;
  const starts = [0];
  for (let at = result.indexOf("\n{"); at !== -1; at = result.indexOf("\n{", at + 1)) starts.push(at + 1);
  for (const start of starts) {
    try {
      const parsed: unknown = JSON.parse(result.slice(start));
      if (uiIdOf(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Not the JSON yet: a note, or text that only looks like it.
    }
  }
  return null;
}

/** The tab a card was put in (`ui_show { placement: "tab" }`, private-repo/1p/plans/panels/ phase 3), from the call's result. */
export function readShowTabId(result: unknown): string | null {
  const tabId = readShowResult(result)?.tabId;
  return typeof tabId === "string" && tabId ? tabId : null;
}

function nonEmpty(values: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return values && Object.keys(values).length > 0 ? values : undefined;
}

const NO_CARD: CardLoad = { status: "loading" };
const noop = () => {};

const WORKSPACE_HREF_IN_TEXT = /workspace:\/\/[^\s<>"'`[\])]+/gi;

/** Collect every unique workspace id referenced by a `workspace://` string anywhere in a card's spec or data. */
function collectCardWorkspaceIds(record: CardRecord | null): string[] {
  if (!record) return [];
  const ids = new Set<string>();
  const scan = (value: unknown, depth: number) => {
    if (depth > 16 || value == null) return;
    if (typeof value === "string") {
      if (!/workspace:\/\//i.test(value)) return;
      if (isWorkspaceHref(value.trim())) {
        const wsId = parseWorkspaceHref(value.trim()).workspaceId;
        if (wsId) ids.add(wsId);
        return;
      }
      for (const match of value.matchAll(WORKSPACE_HREF_IN_TEXT)) {
        const candidate = match[0].replace(/[.,;:!?]+$/, "");
        if (isWorkspaceHref(candidate)) {
          const wsId = parseWorkspaceHref(candidate).workspaceId;
          if (wsId) ids.add(wsId);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) scan(item, depth + 1);
      return;
    }
    if (typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) scan(item, depth + 1);
    }
  };
  scan(record.spec, 0);
  scan(record.data, 0);
  return [...ids];
}

/**
 * The mount is a `.ui-card` root, so the footer's answered tag, drawn beside the surface rather than
 * inside it, wears the card tokens and rules too. Only a card that is one object with a footer or a
 * submit (a form, a confirm, a selector: chat/frame.ts) gets the frame, the card's surface in the chat
 * (a card's root is a Column or a FormFlow, never a Card) on the card tier with its dark hairline
 * (styles/surfaces.css, styles/chat.css). Every other card, a list, a deck, a display card, is part of
 * the reply: no outer surface, the reply's left edge and width, a paragraph's gap (DECISIONS 46, 47).
 */
const MOUNT_CLASS = "ui-card uc-mount";
const FRAME_CLASS = "ui-card uc-mount uc-frame";

/** The place a card holds until it draws when this browser has never seen it draw: a sensible height. */
const PLACE_HEIGHT = 96;

/**
 * Marks the card's place while the record and the chunk load. The mount holds the place (`minHeight` on the mount, the
 * box the remembered height was measured on, frame padding included), so a framed card gaining its frame with the
 * record does not grow by the padding (private-repo/1p/plans/ui-cards/, cause 4). The marker lies over that place out
 * of the flow: its box is the place, for whatever looks for a card still loading, and it adds no height.
 */
function Skeleton() {
  return <div data-ui-cards="skeleton" aria-busy="true" className="absolute inset-0" />;
}

/** What a card that cannot be drawn shows in its place. */
function CouldNotDraw() {
  return (
    <div role="note" data-ui-cards="mount-error" className="text-xs text-muted-foreground">
      This card could not be drawn.
    </div>
  );
}

/**
 * A press on its way. `reopens`: the answered tag's cross, which withdraws the answer rather than giving one. `taken`: the
 * runtime has answered it, though the card may move only later (a queued answer). `unsure`: a refusal that is only a
 * guess, since the runtime never answered.
 */
type Press = {
  key: string;
  round: number;
  revision: number;
  action: string;
  context?: Record<string, unknown>;
  preview: string;
  reopens: boolean;
  refusal?: string;
  unsure?: boolean;
  taken?: boolean;
};
/** An answer this page sent that the card has moved past (pending, then answered), at the numbers it was sent at. */
type Passed = { action: string; context?: Record<string, unknown>; round: number; revision: number };

/**
 * A `ui_show` call in the transcript: the card itself, or, for a card the agent put in a tab beside the chat
 * (private-repo/1p/plans/panels/ phase 3), a line pointing to that tab. The tab draws the card with this same mount.
 */
export const UiCardEntry = memo(function UiCardEntry(props: UiCardEntryProps) {
  const { sessionKey } = useChatComposer();
  const uiId = readUiId(props.result);
  if (uiId && readShowTabId(props.result)) {
    return <CardTabPointer uiId={uiId} sessionKey={sessionKey} title={typeof props.args?.title === "string" ? props.args.title : undefined} />;
  }
  return <UiCardMount {...props} />;
});

/** The save of what the person types into a card (runtime `ui-cards/save-rpc.ts`). */
const SAVE_VALUES_METHOD = "ui.cards.saveValues";
const NO_VAULT_AGAIN: readonly string[] = [];
/** Refusals whose card has already moved on: never store a dead vault-again entry at the stale version. */
const MOVED_ON_REFUSALS: ReadonlySet<string> = new Set(["stale_revision", "stale_round", "not_open"]);

const UiCardMount = memo(function UiCardMount({ result, toolCallId, createdAt, onSettled, placeControl, placeControlApart }: UiCardEntryProps) {
  const gateway = useGateway();
  const { sessionKey, sendMessage, chatIsOpen, readOnly: chatReadOnly } = useChatComposer();
  const squeezed = useContext(CompactLayoutContext);
  const uiId = readUiId(result);
  // Decided when the mount first draws: a card that appeared after the page loaded moves in the first time
  // this page draws it; one from history, and every later mount of a drawn card (a later turn remounts them all), sits still.
  const [entrance] = useState(() => entersWithMove([toolCallId, uiId], createdAt));

  const load = useSyncExternalStore(
    useCallback((listener: () => void) => (uiId ? subscribeCardRecord(uiId, listener) : noop), [uiId]),
    useCallback(() => (uiId ? readCardLoad(uiId) : NO_CARD), [uiId]),
  );
  // Which action answered the card, from the chat's rows about it: its button shows Done once the card locks.
  const answeredBy = useAuiState((s) => lastCardAction(s.thread.messages as never, uiId));
  // And which row's control, when it had a context: only that one shows Done (live check 2026-10-12, fault 2).
  const answeredContextJson = useAuiState((s) => lastCardContext(s.thread.messages as never, uiId));
  const answeredContext = useMemo(() => (answeredContextJson ? (JSON.parse(answeredContextJson) as Record<string, unknown>) : undefined), [answeredContextJson]);
  // Which secrets that answer carried: an answered form reads them back as "Saved to vault" (components/field.tsx).
  const secretNames = useAuiState((s) => lastCardSecrets(s.thread.messages as never, uiId));
  const answeredSecrets = useMemo(() => (secretNames ? secretNames.split(" ") : undefined), [secretNames]);
  // The card chunk, its download started as the card first mounts, beside the record's read: the card draws in the
  // commit the later of the two arrives, never a chunk's download after the record (chat/cardsChunk.ts).
  const chunkLoad = useCardsChunk();
  const chunk = chunkLoad.status === "ready" ? chunkLoad.chunk : null;
  useEffect(() => {
    if (uiId) loadCardsChunk();
  }, [uiId]);
  // Read once per page; after that the runtime's `ui.cards.changed` says when the card moved (chat/cardRecords.ts).
  useEffect(() => {
    if (uiId) ensureCardRecord(gateway, uiId, sessionKey);
  }, [gateway, uiId, sessionKey]);
  useEffect(() => (uiId ? watchCardChanges(gateway) : undefined), [gateway, uiId]);
  const refresh = useCallback(() => {
    if (uiId) refreshCardRecord(gateway, uiId, sessionKey);
  }, [gateway, uiId, sessionKey]);

  const [press, setPress] = useState<Press | null>(null);
  const [passed, setPassed] = useState<Passed | null>(null);
  // A press is on its way: a second one (a double click on the cross) is not sent.
  const pressing = useRef(false);
  pressing.current = press !== null && !press.refusal;
  // The frame, so focus can be put back into a card the cross unlocked.
  const frame = useRef<HTMLDivElement>(null);
  /** Bumped when a reopen from this page lands: the card it unlocked takes focus once. */
  const [refocus, setRefocus] = useState(0);
  const unsubscribe = useRef<(() => void) | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // An Inbox entry hides the actions it lifted into its answer bar (lifted-actions.ts); a chat hides none, and the
  // record is then the same object.
  const hiddenByCard = useContext(HiddenCardActionsContext);
  const hiddenHere = uiId ? hiddenByCard[uiId] : undefined;
  const loaded = load.status === "ready" ? load.record : null;
  // A button that opens the Add account window is there only where this connection may add accounts.
  const addAccount = useAddAccountFromChat();
  const askAddAccount = addAccount?.ask;
  const openAddAccount = addAccount?.open;
  const mayAddAccounts = addAccount?.allowed === true;
  const shown = useMemo(() => (loaded && hiddenHere ? stripLiftedCardActions(loaded, hiddenHere) : loaded), [hiddenHere, loaded]);
  const withoutAddAccount = useMemo(() => (shown ? stripLiftedCardActions(shown, [OPEN_ADD_ACCOUNT_ACTION]) : shown), [shown]);
  const record = mayAddAccounts ? shown : withoutAddAccount;
  const opensAddAccount = withoutAddAccount !== shown;
  useEffect(() => {
    if (opensAddAccount) askAddAccount?.();
  }, [opensAddAccount, askAddAccount]);
  // The card draws once its record and the chunk are both in, in one commit.
  const drawn = record !== null && chunk !== null;
  // Until then the mount holds the height this browser last saw the card draw at, at this mount's width (chat/heights.ts),
  // read before the first paint: the width is the mount's own, known once it is laid out.
  const [reserve, setReserve] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el || !uiId || el.querySelector('[data-ui-cards="surface"]')) return;
    setReserve(rememberedHeight(uiId, el.getBoundingClientRect().width));
  }, [uiId]);
  // Once drawn, the card's height is remembered, unrounded, at its width; the placeholder's own height never is.
  useEffect(() => {
    const el = frame.current;
    if (!el || !uiId || !drawn || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!el.querySelector('[data-ui-cards="surface"]')) return;
      const box = el.getBoundingClientRect();
      rememberHeight(uiId, box.width, box.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [uiId, drawn]);
  // Once drawn, the page has drawn this card: a later mount of it draws at rest.
  // Drawn, or nothing to draw: told before the paint, so a tab swapping cards changes them in one frame.
  const settledLoad = drawn || load.status === "missing" || load.status === "error" || chunkLoad.status === "error";
  useLayoutEffect(() => {
    if (settledLoad) onSettled?.();
  }, [settledLoad, onSettled]);
  useEffect(() => {
    if (drawn) markDrawn([toolCallId, uiId]);
  }, [drawn, toolCallId, uiId]);
  // The card's vault fields stage through the capture route with the owner's tickets (chat/vaultCapture.ts).
  const vault = useCardVaultCapture(gateway, record);
  // A card's file chip opens its file in a tab beside the chat, through the thread's own opener, as a workspace link in
  // a reply does, in the workspace `ui.cards.get` names; a card in a tab gets the same opener from PanelHost. With
  // either missing a chip opens nothing.
  const { onWorkspaceOpen } = useContext(MessageCallbacksContext);
  const filesWorkspaceId = record?.filesWorkspaceId;
  const openFile = useMemo(
    () => (filesWorkspaceId && onWorkspaceOpen ? (path: string) => onWorkspaceOpen({ workspaceId: filesWorkspaceId, path, preview: "standard" }) : undefined),
    [filesWorkspaceId, onWorkspaceOpen],
  );
  // Every `workspace://` link on the card is checked against the viewer's own `workspace.get` access (A-1127-20).
  // On a read-only share (`!onWorkspaceOpen` and not the chat owner), links stay plain text with no route.
  const cardWorkspaceIds = useMemo(() => collectCardWorkspaceIds(record), [record]);
  const isOwnerSession = record ? record.sessionKey === sessionKey : false;
  const accessibleWorkspaces = useAccessibleWorkspaces(cardWorkspaceIds, !onWorkspaceOpen && !isOwnerSession);
  const workspaceLink = useMemo(
    () => ({
      canOpen: (workspaceId: string) => accessibleWorkspaces.has(workspaceId),
      open: (href: string) => {
        const target = parseWorkspaceHref(href.trim());
        if (!target.workspaceId || !accessibleWorkspaces.has(target.workspaceId)) return;
        if (onWorkspaceOpen) {
          onWorkspaceOpen(target);
          return;
        }
        window.open(workspaceLinkRoute(target), "_blank", "noopener,noreferrer");
      },
    }),
    [accessibleWorkspaces, onWorkspaceOpen],
  );
  // Pictures in a card's Markdown field draw from the card's own workspace (card-markdown-assets.ts).
  const markdownAssets = useMemo(() => cardMarkdownAssets(gateway, filesWorkspaceId), [gateway, filesWorkspaceId]);
  // Bumped when a press that carried secrets is refused: the runtime discarded them, so the fields ask again.
  const [surfaceEpoch, setSurfaceEpoch] = useState(0);
  // The vault fields a refused press or failed capture had filled for this card's round and revision: kept across
  // moves, tab closes and reloads until the answer is accepted or the card moves on (chat/vault-again.ts).
  const cardState = record?.state;
  const recordRound = record?.round;
  const recordRevision = record?.revision;
  const vaultAgain = useSyncExternalStore(
    useCallback((listener: () => void) => (uiId ? subscribeVaultAgain(uiId, listener) : noop), [uiId]),
    useCallback(
      () => (uiId && recordRound !== undefined && recordRevision !== undefined ? readVaultAgain(uiId, recordRound, recordRevision) : NO_VAULT_AGAIN),
      [uiId, recordRound, recordRevision],
    ),
  );
  // An answer whose turn was dropped leaves the card open again. A mount first drawn while the answer was held had no draft
  // laid over it: drawn anew, it has what was typed. Once the answer is in, nothing keeps that.
  const firstDrawnAs = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (!drawn) return;
    firstDrawnAs.current ??= cardState;
    if (firstDrawnAs.current === "pending" && cardState === "open") {
      firstDrawnAs.current = "open";
      setSurfaceEpoch((epoch) => epoch + 1);
    }
    if (uiId && (cardState === "answered" || cardState === "closed")) {
      dropSentDrafts(uiId);
      if (recordRound !== undefined && recordRevision !== undefined) {
        dropVaultAgain(uiId, { round: recordRound, revision: recordRevision, settled: true });
      } else {
        dropVaultAgain(uiId);
      }
    } else if (uiId && recordRound !== undefined && recordRevision !== undefined) {
      dropVaultAgain(uiId, { round: recordRound, revision: recordRevision });
    }
  }, [uiId, drawn, cardState, recordRound, recordRevision]);

  const send = useCallback(
    (event: UiPress, reopens = false) => {
      if (!record || !uiId || pressing.current) return;
      // Opens the window and answers nothing: whatever else the card wrote on the button is left where it is.
      if (event.name === OPEN_ADD_ACCOUNT_ACTION) {
        openAddAccount?.();
        return;
      }
      pressing.current = true;
      // The declared fields' values the surface read from its data model (BUILD.md S5, spec-fields.ts); a dismiss or reopen carries none.
      const declared = nonEmpty(event.values);
      // Which row's control: the context the card declared on the action, as the surface resolved it (chat/pressContext.ts).
      // A dismiss and a reopen are the chat's own presses and carry none.
      const context = reopens || event.name === DISMISS_ACTION ? undefined : declaredContext(record.spec, event.name, event.context);
      const key = crypto.randomUUID();
      const preview = pressPreviewText(record.title, event.name, declared, context);
      setPress({ key, round: record.round, revision: record.revision, action: event.name, context, preview, reopens });
      // The card says why; once this mount has gone (its tab was closed), a notice does, in a chat that is still open.
      const refuse = (reason: string, unsure = false) => {
        if (alive.current) setPress((current) => (current?.key === key ? { ...current, refusal: reason, unsure } : current));
        else if (chatIsOpen?.()) toast.error(record.title ? `${record.title}: ${reason}` : reason);
      };
      void (async () => {
        // The answer waits for its secrets to be staged, and is not sent when one failed (DESIGN 7).
        const captures = record.finalActions.includes(event.name) ? await vault.settle() : ({ ok: true, values: {} } as const);
        // The answer is the chat's to send, so it goes though this mount has gone. A chat that was left sends nothing: what
        // was typed is on the card when it is opened again.
        if (!alive.current && !chatIsOpen?.()) return;
        // `=== false`: ui/ compiles without strictNullChecks, where `!captures.ok` does not narrow.
        if (captures.ok === false) {
          refuse(captures.message);
          return;
        }
        const carriesSecrets = Object.keys(captures.values).length > 0; // secret-scan-ok: ticket ids, never values
        // A vault field travels as its ticket id under `__vault/<name>`, never as a value.
        const values = nonEmpty({ ...declared, ...captures.values });
        const envelope: UiResponseEnvelope = {
          uiId,
          round: record.round,
          revision: record.revision,
          action: event.name,
          ...(values ? { values } : {}),
          ...(context ? { context } : {}),
          idempotencyKey: key,
        };
        // The card takes an answer again, with its secrets asked for once more, and is read in case it has moved.
        const fail = (reason: string, unsure?: boolean, movedOn = false) => {
          refuse(reason, unsure);
          if (carriesSecrets) {
            // Only the secret is asked for again: the redrawn card takes the other fields back from its draft.
            const typed = Object.fromEntries(Object.entries(declared ?? {}).map(([field, value]) => [`/${field}`, value]));
            chunk?.updateDraft(uiId, record.revision, (draft) => ({ ...draft, values: typed }));
            const names = Object.keys(captures.values).map((key) => key.slice(VAULT_VALUE_PREFIX.length));
            if (!movedOn) rememberVaultAgain(uiId, record.round, record.revision, names);
            if (alive.current) setSurfaceEpoch((epoch) => epoch + 1);
          }
          refresh();
        };
        unsubscribe.current?.();
        const stop = subscribePressOutcome(envelope.idempotencyKey, (outcome) => {
          stop();
          // Accepted, the card's moves arrive as `ui.cards.changed`. Refused, the card was found to have moved
          // (not_open, not_answered, a stale revision): show why and read it again.
          if (outcome.ok === false) fail(outcome.reason, undefined, Boolean(outcome.code && MOVED_ON_REFUSALS.has(outcome.code)));
          else if (record.finalActions.includes(event.name)) dropVaultAgain(uiId, { round: record.round, revision: record.revision, settled: true });
        });
        unsubscribe.current = stop;
        try {
          const sent = await sendMessage(preview, undefined, undefined, preview, { uiResponse: envelope });
          if (sent === "refused") fail(chatReadOnly ? PRESS_IN_READ_ONLY_CHAT : PRESS_REFUSED_BY_CHAT);
          else if (alive.current) setPress((current) => (current?.key === key ? { ...current, taken: true } : current));
        } catch (error) {
          stop();
          const { reason, unsure } = pressFailure(error);
          fail(reason, unsure);
        }
      })();
    },
    [record, uiId, sendMessage, chatIsOpen, chatReadOnly, refresh, vault, chunk, openAddAccount],
  );

  // A press is over once the record has moved past it: an answer once the card is no longer open (pending, answered,
  // closed), a reopen once it is open again; either once the revision has moved on. One that was thought lost is over
  // the same way: it had arrived after all.
  let activePress = press;
  if (press && (!press.refusal || press.unsure) && record && (record.revision !== press.revision || (press.reopens ? record.state === "open" : record.state !== "open"))) {
    activePress = null;
    setPress(null);
    // An answer the card moved past: until the chat's row naming it arrives, it is still the action in flight.
    setPassed(press.reopens ? null : { action: press.action, context: press.context, round: press.round, revision: press.revision });
    // The cross that held focus has gone with the tag: the card it unlocked takes it.
    if (press.reopens && record.state === "open") setRefocus((n) => n + 1);
  }
  useEffect(() => {
    if (!refocus) return;
    const card = frame.current;
    // Only when focus was lost with the cross; someone typing elsewhere keeps their place.
    const active = document.activeElement;
    if (!card || (active && active !== document.body && !card.contains(active))) return;
    // After the unlocked views have drawn: the chosen option is the group's tab stop, else the first control.
    const raf = requestAnimationFrame(() => {
      const surface = card.querySelector('[data-ui-cards="surface"]');
      const target = surface?.querySelector<HTMLElement>('[tabindex="0"]') ?? surface?.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled]), textarea:not([disabled])");
      target?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [refocus]);

  const owner = record ? record.sessionKey === sessionKey : false;
  const settled = record ? record.state === "answered" || record.state === "closed" : false;
  const sending = activePress !== null && !activePress.refusal;
  const readOnly = !record || !owner || settled || record.state === "pending" || sending;
  // The tag is for a card that waited for input. A card that only shows something has nothing to answer or close:
  // a close that reached it (a runtime before the fix) changes nothing on screen.
  const tag = record && settled && asksForInput(record) ? (record.state === "closed" ? "closed" : "answered") : null;

  // What the person types into this chat's own open card is saved for its agent as they type (host/live-sync.ts),
  // inline and in a tab alike, where the runtime offers the save: bound to the card's round and revision, so a save
  // for a card the agent has changed since is refused as moved on, never laid over the new one.
  const canSave = gateway.features?.methods.includes(SAVE_VALUES_METHOD) === true;
  const round = record?.round;
  const revision = record?.revision;
  const saveValues = useMemo<SaveValues | undefined>(
    () =>
      canSave && owner && uiId && round !== undefined && revision !== undefined
        ? async (values) => {
            try {
              const res = await gateway.request(SAVE_VALUES_METHOD, { sessionKey, uiId, round, revision, values });
              const answer = (res.ok ? res.payload : undefined) as { ok?: unknown; code?: unknown } | undefined;
              if (answer?.ok === true) return "saved";
              const code = typeof answer?.code === "string" ? answer.code : "";
              // Moved on: answered, changed by the agent, or gone. Refused for what was typed: waiting will not fix it.
              if (code === "not_open" || code === "stale" || code === "unknown_card") return "moved";
              return code === "invalid_values" || code === "invalid_request" || code === "not_operator" ? "refused" : "failed";
            } catch {
              return "failed";
            }
          }
        : undefined,
    [canSave, owner, gateway, sessionKey, uiId, round, revision],
  );

  // Where keyboard focus was last in the card (the chunk's views draw no focus of their own): the press that answers it
  // disables its button and turns the fields into their answers, and a focused control that is disabled or unmounted
  // drops focus to the page. As the card locks, focus that went with such a control comes to the card's answered tag,
  // else its heading, made focusable for it, never to the page (dev-skills/accessibility).
  const lastFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const card = frame.current;
    const held = lastFocus.current;
    const active = document.activeElement;
    if (!card || !held || !readOnly || (active !== held && active !== document.body && active !== null)) return;
    if (held.isConnected && card.contains(held) && !held.matches(":disabled") && !held.closest('[aria-hidden="true"],[inert]')) return;
    const home = card.querySelector<HTMLElement>('[data-view="AnsweredTag"]') ?? card.querySelector<HTMLElement>("h1,h2,h3,h4,h5,h6") ?? card;
    if (!home.hasAttribute("tabindex")) home.setAttribute("tabindex", "-1");
    lastFocus.current = home;
    home.focus({ preventScroll: true });
  });

  // The tag's word, said once through the card's footer region, which is there before it (a region drawn with its words
  // is not heard), as the press's line is said: the card's title and the word ("Delete the draft?: answered"). Only when
  // the card is answered or closed in front of the person, never for a tag drawn with the card from history or on a
  // later mount.
  const [said, setSaid] = useState<string | null>(null);
  const drawnTag = useRef<string | null | undefined>(undefined);
  const title = record?.title;
  // The answer this page sent, while the card still stands at its numbers. It names the action at once; the chat's
  // row naming it can land later. Without it the pressed button fell back to idle while the answer was pending and
  // left as the card was answered, then came back: the run of states seen drawn as "Submit" over "Done" on mai
  // (private-repo/1p/plans/ui-cards/).
  const ownAnswer = record && passed && passed.round === record.round && passed.revision === record.revision ? passed.action : undefined;
  // What the answer reads as: the word the answering action's buttons name (`Button.doneLabel`, read by the canon in
  // the chunk: "Sent" for an email), else "Answered", as the tag says and the footer speaks it.
  const answerAction = ownAnswer ?? answeredBy;
  const doneWord = tag === "answered" && chunk && record && typeof answerAction === "string" ? chunk.readDoneLabels(record.spec?.components).get(answerAction) : undefined;
  const spoken = doneWord ?? tag;
  // The tag's word: the answer's, else what happened to the card.
  const tagWord = tag === "closed" ? "Closed" : (doneWord ?? "Answered");
  useEffect(() => {
    if (!drawn) return;
    if (drawnTag.current !== undefined && tag !== drawnTag.current) setSaid(spoken && title ? `${title}: ${spoken}` : spoken);
    drawnTag.current = tag;
  }, [drawn, tag, title, spoken]);

  // The thread mounts a card only once its call's result names it (AssistantMessage.tsx); anything else draws nothing.
  if (!uiId) return null;
  if (load.status === "missing") return null;
  if (load.status === "error") {
    return (
      <div role="note" data-ui-cards="mount-error" className="my-2 text-xs text-muted-foreground">
        {load.message}
      </div>
    );
  }

  const density = squeezed ? "compact" : "comfortable";
  // A closed card was dismissed: nothing shows Done, every affordance leaves.
  const answered = tag === "answered" ? (ownAnswer ?? answeredBy ?? true) : tag === "closed" ? true : undefined;
  // The press on its way, then the answer the runtime holds while the turn takes it: that button shows the spinner.
  const inFlight = sending ? activePress!.action : record?.state === "pending" ? (ownAnswer ?? answeredBy ?? undefined) : undefined;
  // Its context, or the answer's: of several controls raising that action (a Shortlist on each row), the one pressed.
  const settledContext = ownAnswer !== undefined ? passed?.context : answeredBy ? answeredContext : undefined;
  const pressContext = sending ? activePress!.context : record?.state === "pending" || tag === "answered" ? settledContext : undefined;
  // Unknown until the record arrives: the place is held without a surface, and a framed card gains its frame with the
  // record; the place is held on the mount, frame padding included, so the frame changes nothing until the card draws.
  const framing = record ? cardFrame(record) : "bare";
  // The change of mind: the tag's round x, and a deck's Start over (DECISIONS 93), on an answered card this chat owns.
  const reopenable = tag === "answered" && !questionRevealed(record?.spec, record?.data);
  // The cross carries nothing; a deck's Start over carries its marks cleared, which the reopen writes into the record.
  const reopen = (values?: Record<string, unknown>) => send({ name: REOPEN_ACTION, values: values ?? {} }, true);
  const withdraw = () => reopen();
  // A card carries its title and summary only in the record: the mount draws them as its head.
  const head = record ? cardHead(record) : null;
  const control = record && owner ? placeControl?.({ title: record.title || "Card", answering: sending, unsent: sending && !activePress!.taken, refusal: activePress?.refusal }) : undefined;
  // On the title's line, where the answered tag also stands. A card with neither has it over its corner (styles/chat.css).
  const iconAt = !control || placeControlApart ? undefined : head || tag ? "line" : "corner";

  return (
    <div
      ref={frame}
      data-ui-cards="mount"
      data-ui-id={uiId}
      data-state={record?.state ?? "loading"}
      data-tag={tag ?? undefined}
      data-tag-long={tag && tagWord.length > "Answered".length + 1 ? "" : undefined}
      data-read-only={readOnly}
      data-frame={framing}
      data-place-icon={iconAt}
      onFocus={(event) => {
        if (frame.current?.contains(event.target)) lastFocus.current = event.target;
      }}
      // Grown from its placeholder taller than the room left, the card keeps the reply's start in view (thread/reply-start-hold.ts).
      {...{ [HOLD_REPLY_START]: "" }}
      className={framing === "frame" ? FRAME_CLASS : MOUNT_CLASS}
      // The place held until the card draws, on the box its height was measured on; gone in the commit that draws it.
      style={drawn || chunkLoad.status === "error" ? undefined : { minHeight: reserve ?? PLACE_HEIGHT }}
    >
      {chunkLoad.status === "error" ? (
        <CouldNotDraw />
      ) : record && chunk ? (
        <ErrorBoundary label="ui-card" fallback={<CouldNotDraw />}>
          <CardEntrance animate={entrance}>
            {head ? (
              <CardHead
                head={head}
                iconRoom={iconAt === "line"}
                room={tag ? <chunk.AnsweredTag id="answered-room" ghost text={tagWord} reopenable={reopenable} onAction={withdraw} readOnly={!owner} density={density} live /> : undefined}
              />
            ) : null}
            <MarkdownAssetsContext.Provider value={markdownAssets}>
              <chunk.UiSurface
                key={surfaceEpoch}
                card={record}
                onAction={send}
                captureSecret={vault.captureSecret /* secret-scan-ok */}
                openFile={openFile}
                workspaceLink={workspaceLink}
                saveValues={saveValues}
                readOnly={readOnly}
                density={density}
                answered={answered}
                answeredSecrets={answeredSecrets /* secret-scan-ok: vault field names, never values */}
                sending={inFlight}
                pressContext={pressContext}
                vaultAgain={vaultAgain.length > 0 ? vaultAgain : undefined}
                reopen={reopenable && owner ? reopen : undefined}
                live
              />
            </MarkdownAssetsContext.Provider>
            {/*
              The footer is a line only when there is something to show: a refused press, or an answer that waits in the
              chat's queue. While a press is on
              its way the pressed button carries the spinner and the line stays empty, read to a screen reader
              only, so a card that answers in place never grows and shrinks under the person (DECISIONS 41).
              The region exists before its text changes, so the announcement is heard.
            */}
            <div role="status" data-ui-cards="footer" className={activePress?.refusal || record.answerWaits ? "mt-2 text-xs" : undefined}>
              {activePress?.refusal ? (
                <p data-ui-cards="refusal" className="m-0 break-words text-destructive">
                  {activePress.refusal}
                </p>
              ) : record.answerWaits ? (
                <p data-ui-cards="waiting" className="m-0 text-muted-foreground">
                  Your answer is waiting to be sent.
                </p>
              ) : sending ? (
                <span data-ui-cards="sending" className="sr-only">
                  {activePress!.preview.split("\n")[0]}
                </span>
              ) : said ? (
                <span data-ui-cards="said" className="sr-only">
                  {said}
                </span>
              ) : null}
            </div>
          </CardEntrance>
          {/*
            The answered tag sits in the card's head, top right (styles/chat.css), outside the entrance so its place
            never moves. It comes from the chunk the card is drawn from, so it is there in the commit that needs it
            and never takes the drawn card back to its placeholder.
          */}
          {tag ? (
            <chunk.AnsweredTag
              id="answered"
              text={tagWord}
              reopenable={reopenable}
              onAction={withdraw}
              readOnly={!owner}
              density={density}
              live
            />
          ) : null}
          {iconAt ? <span className={iconAt === "corner" ? "uc-place uc-round" : "uc-place"}>{control}</span> : control}
        </ErrorBoundary>
      ) : (
        <Skeleton />
      )}
    </div>
  );
});
