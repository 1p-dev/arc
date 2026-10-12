/**
 * The chat mount for a `ui_show` tool call (planning/ui-cards/DESIGN.md 5,
 * BUILD.md S5 to S7, DECISIONS 41), registered beside `UserPromptCardWrapper`
 * in `AssistantMessage.tsx`'s segments. It reads the card id from the tool
 * result, reads the record once per card per page (chat/cardRecords.ts), and
 * draws the surface from the lazy chunk inside a frame whose height is
 * reserved before the record arrives. The runtime says when the card moves
 * (`ui.cards.changed`: an answer, a reopen, a dismiss, the agent's
 * `ui_update`), and the page reads the record again once, so an open page, a
 * reload and a second tab all show the same state with nothing stored
 * locally, and a streaming reply, a new entry or a parent re-render never
 * remounts or re-reads the card. Only the chat whose session
 * owns the card may answer; everywhere else the card is read-only. A card
 * new to the person enters with one short move; one already in the
 * transcript at load is drawn at rest. A locked card that waited for input
 * carries the answered or closed tag in its head, top right, and the button
 * whose action answered it shows Done (planning/ui-cards/MOTION-AND-SURFACES.md,
 * locking); a card that only shows something never wears the tag. A new
 * revision draws in place: the same mount, the same engine, and never the
 * placeholder again (planning/ui-cards/lanes/layout-3.md, fault 2).
 */
import { Suspense, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useAuiState } from "@assistant-ui/store";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";
import { HOLD_REPLY_START } from "@/components/assistant-ui/thread/reply-start-hold";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useGateway } from "@/gateway/hooks";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { UiPress } from "../UiSurface";
import type { UiResponseEnvelope } from "../host/uiResponse";
import { entersWithMove, markDrawn } from "./arrival";
import { CardEntrance } from "./CardEntrance";
import { CardHead } from "./CardHead";
import { asksForInput, cardFrame } from "./frame";
import { cardHead, withHeadLine } from "./head";
import { ensureCardRecord, readCardLoad, refreshCardRecord, subscribeCardRecord, watchCardChanges, type CardLoad } from "./cardRecords";
import { subscribePressOutcome } from "./pressOutcomes";
import { declaredContext } from "./pressContext";
import { pressPreviewText } from "./preview";
import { questionRevealed } from "./quiz";
import { DISMISS_ACTION, REOPEN_ACTION } from "./reservedActions";
import { lastCardAction, lastCardContext, lastCardSecrets } from "./transcript";
import { useCardVaultCapture } from "./vaultCapture";
import "../styles/tokens.css";
import "../styles/surfaces.css";
import "../styles/chat.css";
import { rememberedHeight, rememberHeight } from "./heights";

const LazyUiSurface = lazyWithRetry(() => import("../host/cards-chunk").then((m) => ({ default: m.UiSurface })));
const LazyAnsweredTag = lazyWithRetry(() => import("../host/cards-chunk").then((m) => ({ default: m.AnsweredTag })));

export type UiCardEntryProps = {
  args: Record<string, unknown>;
  toolCallId?: string;
  result: unknown;
  isRunning: boolean;
  /** When the reply carrying the call began: a reply begun after the chat loaded is new to the person. */
  createdAt?: Date;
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
  if (Array.isArray(result)) {
    return readUiId(
      result
        .filter((part): part is { type: "text"; text: string } => (part as { type?: unknown })?.type === "text" && typeof (part as { text?: unknown }).text === "string")
        .map((part) => part.text)
        .join("\n"),
    );
  }
  if (typeof result !== "string") return result && typeof result === "object" ? uiIdOf(result) : null;
  const starts = [0];
  for (let at = result.indexOf("\n{"); at !== -1; at = result.indexOf("\n{", at + 1)) starts.push(at + 1);
  for (const start of starts) {
    try {
      const uiId = uiIdOf(JSON.parse(result.slice(start)));
      if (uiId) return uiId;
    } catch {
      // Not the JSON yet: a note, or text that only looks like it.
    }
  }
  return null;
}

function nonEmpty(values: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return values && Object.keys(values).length > 0 ? values : undefined;
}

const NO_CARD: CardLoad = { status: "loading" };
const noop = () => {};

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

/**
 * Holds the card's place before the record arrives, and while the chunk loads: the height the card drew at
 * when this browser last showed it (chat/heights.ts), so a reload moves nothing below it; else a sensible height.
 */
function Skeleton({ height }: { height?: number }) {
  return <div data-ui-cards="skeleton" aria-busy="true" className="min-h-24" style={height ? { minHeight: height } : undefined} />;
}

/** A press on its way. `reopens`: the answered tag's cross, which withdraws the answer rather than giving one. */
type Press = { key: string; round: number; revision: number; action: string; context?: Record<string, unknown>; preview: string; reopens: boolean; refusal?: string };
/** An answer this page sent that the card has moved past (pending, then answered), at the numbers it was sent at. */
type Passed = { action: string; context?: Record<string, unknown>; round: number; revision: number };

export const UiCardEntry = memo(function UiCardEntry({ result, toolCallId, createdAt }: UiCardEntryProps) {
  const gateway = useGateway();
  const { sessionKey, sendMessage } = useChatComposer();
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
  // Which secrets that answer carried: an answered form reads them back as "secret" (components/field.tsx).
  const secretNames = useAuiState((s) => lastCardSecrets(s.thread.messages as never, uiId));
  const answeredSecrets = useMemo(() => (secretNames ? secretNames.split(" ") : undefined), [secretNames]);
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
      unsubscribe.current?.();
    };
  }, []);

  const record = load.status === "ready" ? load.record : null;
  // What the surface draws: the record, with the line of a card shown before recipes under its title by the head's one rule (chat/head.ts).
  const drawnCard = useMemo(() => (record ? withHeadLine(record) : null), [record]);
  // The height this browser last saw the card draw at holds its place while it loads; once drawn, it is remembered.
  const [remembered] = useState(() => (uiId ? rememberedHeight(uiId) : undefined));
  const loaded = record !== null;
  useEffect(() => {
    const el = frame.current;
    if (!el || !uiId || !loaded || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      // Only a card that has drawn its surface: the placeholder's own height is never remembered.
      if (el.querySelector('[data-ui-cards="surface"]')) rememberHeight(uiId, el.getBoundingClientRect().height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [uiId, loaded]);
  // Once its record is in, the page has drawn this card: a later mount of it draws at rest.
  const drawn = record !== null;
  useEffect(() => {
    if (drawn) markDrawn([toolCallId, uiId]);
  }, [drawn, toolCallId, uiId]);
  // The card's vault fields stage through the capture route with the owner's tickets (chat/vaultCapture.ts).
  const vault = useCardVaultCapture(gateway, record);
  // Bumped when a press that carried secrets is refused: the runtime discarded them, so the fields ask again.
  const [surfaceEpoch, setSurfaceEpoch] = useState(0);

  const send = useCallback(
    (event: UiPress, reopens = false) => {
      if (!record || !uiId || pressing.current) return;
      pressing.current = true;
      // The declared fields' values the surface read from its data model (BUILD.md S5, spec-fields.ts); a dismiss or reopen carries none.
      const declared = nonEmpty(event.values);
      // Which row's control: the context the card declared on the action, as the surface resolved it (chat/pressContext.ts).
      // A dismiss and a reopen are the chat's own presses and carry none.
      const context = reopens || event.name === DISMISS_ACTION ? undefined : declaredContext(record.spec, event.name, event.context);
      const key = crypto.randomUUID();
      const preview = pressPreviewText(record.title, event.name, declared, context);
      setPress({ key, round: record.round, revision: record.revision, action: event.name, context, preview, reopens });
      void (async () => {
        // The answer waits for its secrets to be staged, and is not sent when one failed (DESIGN 7).
        const captures = record.finalActions.includes(event.name) ? await vault.settle() : ({ ok: true, values: {} } as const);
        if (!alive.current) return;
        // `=== false`: ui/ compiles without strictNullChecks, where `!captures.ok` does not narrow.
        if (captures.ok === false) {
          const reason = captures.message;
          setPress((current) => (current?.key === key ? { ...current, refusal: reason } : current));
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
        unsubscribe.current?.();
        unsubscribe.current = subscribePressOutcome(envelope.idempotencyKey, (outcome) => {
          if (!alive.current) return;
          // Accepted, the card's moves arrive as `ui.cards.changed`. Refused, the card was found to have moved
          // (not_open, not_answered, a stale revision): show why and read it again.
          if (outcome.ok === false) {
            const { reason } = outcome;
            setPress((current) => (current?.key === envelope.idempotencyKey ? { ...current, refusal: reason } : current));
            if (carriesSecrets) setSurfaceEpoch((epoch) => epoch + 1);
            refresh();
          }
        });
        void sendMessage(preview, undefined, undefined, preview, { uiResponse: envelope });
      })();
    },
    [record, uiId, sendMessage, refresh, vault],
  );

  // A press is over once the record has moved past it: an answer once the card is no longer open (pending, answered,
  // closed), a reopen once it is open again; either once the revision has moved on.
  let activePress = press;
  if (press && !press.refusal && record && (record.revision !== press.revision || (press.reopens ? record.state === "open" : record.state !== "open"))) {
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

  const owner = record ? record.sessionKey === sessionKey : false;
  const settled = record ? record.state === "answered" || record.state === "closed" : false;
  const sending = activePress !== null && !activePress.refusal;
  const readOnly = !record || !owner || settled || record.state === "pending" || sending;
  const density = squeezed ? "compact" : "comfortable";
  // The tag is for a card that waited for input. A card that only shows something has nothing to answer or close:
  // a close that reached it (a runtime before the fix) changes nothing on screen.
  const tag = record && settled && asksForInput(record) ? (record.state === "closed" ? "closed" : "answered") : null;
  // The answer this page sent, while the card still stands at its numbers. It names the action at once; the chat's
  // row naming it can land later. Without it the pressed button fell back to idle while the answer was pending and
  // left as the card was answered, then came back: the run of states seen drawn as "Submit" over "Done" on mai
  // (planning/ui-cards/lanes/form-keys.md).
  const ownAnswer = record && passed && passed.round === record.round && passed.revision === record.revision ? passed.action : undefined;
  // A closed card was dismissed: nothing shows Done, every affordance leaves.
  const answered = tag === "answered" ? (ownAnswer ?? answeredBy ?? true) : tag === "closed" ? true : undefined;
  // The press on its way, then the answer the runtime holds while the turn takes it: that button shows the spinner.
  const inFlight = sending ? activePress!.action : record?.state === "pending" ? (ownAnswer ?? answeredBy ?? undefined) : undefined;
  // Its context, or the answer's: of several controls raising that action (a Shortlist on each row), the one pressed.
  const settledContext = ownAnswer !== undefined ? passed?.context : answeredBy ? answeredContext : undefined;
  const pressContext = sending ? activePress!.context : record?.state === "pending" || tag === "answered" ? settledContext : undefined;
  // Unknown until the record arrives: the place is held without a surface, and a framed card gains its frame with its content.
  const framing = record ? cardFrame(record) : "bare";
  // The change of mind: the tag's round x, and a deck's Start over (DECISIONS 93), on an answered card this chat owns.
  const reopenable = tag === "answered" && !questionRevealed(record?.spec, record?.data);
  // The cross carries nothing; a deck's Start over carries its marks cleared, which the reopen writes into the record.
  const reopen = (values?: Record<string, unknown>) => send({ name: REOPEN_ACTION, values: values ?? {} }, true);
  const withdraw = () => reopen();
  // A card built from components carries its title and summary only in the record: the mount draws them as its head.
  // A card shown before recipes heads itself, its line chosen by the same rule (`drawnCard`).
  const head = record ? cardHead(record) : null;

  return (
    <div
      ref={frame}
      data-ui-cards="mount"
      data-ui-id={uiId}
      data-state={record?.state ?? "loading"}
      data-tag={tag ?? undefined}
      data-read-only={readOnly}
      data-frame={framing}
      // Grown from its placeholder taller than the room left, the card keeps the reply's start in view (thread/reply-start-hold.ts).
      {...{ [HOLD_REPLY_START]: "" }}
      className={framing === "frame" ? FRAME_CLASS : MOUNT_CLASS}
    >
      {record ? (
        <ErrorBoundary
          label="ui-card"
          fallback={
            <div role="note" data-ui-cards="mount-error" className="text-xs text-muted-foreground">
              This card could not be drawn.
            </div>
          }
        >
          <Suspense fallback={<Skeleton height={remembered} />}>
            <CardEntrance animate={entrance}>
              {head ? <CardHead head={head} /> : null}
              <LazyUiSurface
                key={surfaceEpoch}
                card={drawnCard ?? record}
                onAction={send}
                captureSecret={vault.captureSecret /* secret-scan-ok */}
                readOnly={readOnly}
                density={density}
                answered={answered}
                answeredSecrets={answeredSecrets /* secret-scan-ok: vault field names, never values */}
                sending={inFlight}
                pressContext={pressContext}
                reopen={reopenable && owner ? reopen : undefined}
                live
              />
              {/*
                The footer is a line only when there is something to show: a refused press. While a press is on
                its way the pressed button carries the spinner and the line stays empty, read to a screen reader
                only, so a card that answers in place never grows and shrinks under the person (DECISIONS 41).
                The region exists before its text changes, so the announcement is heard.
              */}
              <div role="status" data-ui-cards="footer" className={activePress?.refusal ? "mt-2 text-xs" : undefined}>
                {activePress?.refusal ? (
                  <p data-ui-cards="refusal" className="m-0 truncate text-destructive">
                    {activePress.refusal}
                  </p>
                ) : sending ? (
                  <span data-ui-cards="sending" className="sr-only">
                    {activePress!.preview.split("\n")[0]}
                  </span>
                ) : null}
              </div>
            </CardEntrance>
            {/*
              The answered tag sits in the card's head, top right (styles/chat.css), outside the entrance so its place
              never moves. Its own boundary: the first tag a page draws loads lazily, and that must never take the drawn
              card back to its placeholder (a shared boundary showed the 96 px skeleton for React's 500 ms reveal).
            */}
            {tag ? (
              <Suspense fallback={null}>
                <LazyAnsweredTag
                  id="answered"
                  text={tag === "closed" ? "Closed" : "Answered"}
                  reopenable={reopenable}
                  onAction={withdraw}
                  readOnly={!owner}
                  density={density}
                  live
                />
              </Suspense>
            ) : null}
          </Suspense>
        </ErrorBoundary>
      ) : (
        <Skeleton height={remembered} />
      )}
    </div>
  );
});
