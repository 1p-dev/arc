/**
 * The chat mount for a `ui_show` tool call (planning/ui-cards/DESIGN.md 5,
 * BUILD.md S5 to S7), registered beside `UserPromptCardWrapper` in
 * `AssistantMessage.tsx`'s segments. It reads the card id from the tool
 * result, fetches the record with `ui.cards.get`, and draws the surface from
 * the lazy chunk. The transcript is the truth: a user row that names the card
 * (an answer, a reopen, a dismiss) makes the mount re-read the record, so a
 * reload or a second tab shows the same state with nothing stored locally.
 * Only the chat whose session owns the card may answer; everywhere else the
 * card is read-only.
 */
import { Suspense, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useAuiState } from "@assistant-ui/store";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { CompactLayoutContext } from "@/components/assistant-ui/thread/contexts";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { useGateway } from "@/gateway/hooks";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { UiEvent } from "../components/contract";
import type { CardRecord } from "../host/cardRecord";
import type { UiResponseEnvelope } from "../host/uiResponse";
import { subscribePressOutcome } from "./pressOutcomes";
import { pressPreviewText } from "./preview";
import { countCardRows } from "./transcript";

const LazyUiSurface = lazyWithRetry(() => import("../host/cards-chunk").then((m) => ({ default: m.UiSurface })));
const LazyAnsweredTag = lazyWithRetry(() => import("../host/cards-chunk").then((m) => ({ default: m.AnsweredTag })));

export type UiCardEntryProps = {
  args: Record<string, unknown>;
  toolCallId?: string;
  result: unknown;
  isRunning: boolean;
};

/** The `uiId` from a `ui_show` result (BUILD.md S3), as history or the live run hands it over. */
export function readUiId(result: unknown): string | null {
  let parsed: unknown = result;
  if (typeof result === "string") {
    try {
      parsed = JSON.parse(result);
    } catch {
      return null;
    }
  }
  const uiId = (parsed as { uiId?: unknown } | null)?.uiId;
  return typeof uiId === "string" && uiId.startsWith("ui_") ? uiId : null;
}

/** The record out of a `ui.cards.get` payload: the record itself, or wrapped as `{ card }` (BUILD.md S6). */
export function readCardRecord(payload: unknown): CardRecord | null {
  const candidate = (payload as { card?: unknown } | null)?.card ?? payload;
  const record = candidate as Partial<CardRecord> | null;
  if (!record || typeof record !== "object") return null;
  if (typeof record.uiId !== "string" || typeof record.sessionKey !== "string") return null;
  if (!record.spec || !Array.isArray(record.spec.components)) return null;
  return record as CardRecord;
}

function nonEmpty(context: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  return context && Object.keys(context).length > 0 ? context : undefined;
}

type Press = { key: string; revision: number; action: string; preview: string; refusal?: string };

export function UiCardEntry({ result, isRunning }: UiCardEntryProps) {
  const gateway = useGateway();
  const { sessionKey, sendMessage } = useChatComposer();
  const squeezed = useContext(CompactLayoutContext);
  const uiId = readUiId(result);

  const [record, setRecord] = useState<CardRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!uiId) return;
    try {
      const res = await gateway.request("ui.cards.get", { uiId });
      if (!alive.current) return;
      const next = res.ok ? readCardRecord(res.payload) : null;
      if (next) {
        setRecord(next);
        setLoadError(null);
      } else {
        setLoadError(res.ok ? "This card's record could not be read." : "This card could not be loaded.");
      }
    } catch {
      if (alive.current) setLoadError("This card could not be loaded.");
    }
  }, [gateway, uiId]);

  // The transcript drives the record: every row about this card, and the end
  // of a turn (a `ui_update` lands inside one), re-reads it.
  const cardRows = useAuiState((s) => countCardRows(s.thread.messages as never, uiId));
  const threadRunning = useAuiState((s) => s.thread.isRunning);
  useEffect(() => {
    void refresh();
  }, [refresh, cardRows]);
  const wasRunning = useRef(threadRunning);
  useEffect(() => {
    if (wasRunning.current && !threadRunning) void refresh();
    wasRunning.current = threadRunning;
  }, [threadRunning, refresh]);

  const [press, setPress] = useState<Press | null>(null);
  const unsubscribe = useRef<(() => void) | null>(null);
  useEffect(() => () => unsubscribe.current?.(), []);

  const send = useCallback(
    (event: UiEvent) => {
      if (!record || !uiId) return;
      const values = event.name === "dismiss" || event.name === "reopen" ? undefined : nonEmpty(event.context);
      const envelope: UiResponseEnvelope = {
        uiId,
        round: record.round,
        revision: record.revision,
        action: event.name,
        ...(values ? { values } : {}),
        idempotencyKey: crypto.randomUUID(),
      };
      const preview = pressPreviewText(event.name, values);
      unsubscribe.current?.();
      unsubscribe.current = subscribePressOutcome(envelope.idempotencyKey, (outcome) => {
        if (!alive.current) return;
        if (outcome.ok === false) {
          const { reason } = outcome;
          setPress((current) => (current?.key === envelope.idempotencyKey ? { ...current, refusal: reason } : current));
        }
        void refresh();
      });
      setPress({ key: envelope.idempotencyKey, revision: record.revision, action: event.name, preview });
      void sendMessage(preview, undefined, undefined, preview, { uiResponse: envelope });
    },
    [record, uiId, sendMessage, refresh],
  );

  // A press is over once the record has moved past it (answered, pending, reopened, a new revision).
  let activePress = press;
  if (press && !press.refusal && record && (record.state !== "open" || record.revision !== press.revision)) {
    activePress = null;
    setPress(null);
  }

  if (!uiId) {
    return isRunning ? <div data-ui-cards="mount" aria-busy="true" className="my-2 text-xs text-muted-foreground" /> : null;
  }
  if (!record) {
    return loadError ? (
      <div role="note" data-ui-cards="mount-error" className="my-2 text-xs text-muted-foreground">
        {loadError}
      </div>
    ) : (
      <div data-ui-cards="mount" aria-busy="true" className="my-2" />
    );
  }

  const owner = record.sessionKey === sessionKey;
  const settled = record.state === "answered" || record.state === "closed";
  const sending = activePress !== null && !activePress.refusal;
  const readOnly = !owner || settled || record.state === "pending" || sending;
  const density = squeezed ? "compact" : "comfortable";

  return (
    <div data-ui-cards="mount" data-ui-id={uiId} data-state={record.state} data-read-only={readOnly} className="my-2">
      <ErrorBoundary
        label="ui-card"
        fallback={
          <div role="note" data-ui-cards="mount-error" className="text-xs text-muted-foreground">
            This card could not be drawn.
          </div>
        }
      >
        <Suspense fallback={<div aria-busy="true" />}>
          <LazyUiSurface card={record} onAction={send} readOnly={readOnly} density={density} live />
          {activePress?.refusal ? (
            <p role="status" data-ui-cards="refusal" className="mt-2 text-xs text-destructive">
              {activePress.refusal}
            </p>
          ) : null}
          {sending ? (
            <p role="status" data-ui-cards="sending" className="mt-2 text-xs text-muted-foreground">
              {activePress!.preview}
            </p>
          ) : null}
          {settled ? (
            <div className="mt-2">
              <LazyAnsweredTag
                id="answered"
                text={record.state === "closed" ? "Closed" : "Answered"}
                reopenable={record.state === "answered"}
                onAction={send}
                readOnly={!owner || sending}
                density={density}
                live
              />
            </div>
          ) : null}
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}
