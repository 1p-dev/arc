/**
 * The answer a card press leaves in the chat, drawn in place of the raw user
 * entry the way UserPromptResponseCard draws a user_prompt answer. One answer
 * is the demo's answer chip (planning/ui-cards/demo/player-one-cards-v2.html,
 * AnswerBubble): one line in a white chip with a tick, the words of the control
 * that was pressed and then what was chosen or typed ("Book · Harbour House"),
 * never the action name, the card's title read to a screen reader before it.
 * Two or more answers are a receipt in the same chip: the card's title, then
 * one field per line, its short label and its value (operator, 2026-10-20).
 * The words come from chat/answerSummary.ts. A later reopen or revision of the
 * same card dims the answer and marks it "changed", as the demo does; a dismiss
 * and a reopen carry their own glyph, and the reopen row is never itself
 * "changed". The answer to a question whose answer the card reveals (DECISIONS
 * 88) carries the reveal's own mark, a green tick when right and a red cross
 * when wrong. A vault field reads only "secret", behind a lock (SecretAnswer.tsx,
 * the answered card's own marker too). The marker is
 * never shown. The browser's own preview of a press (useChatSync's optimistic
 * row, which carries the press as metadata) draws this same row, so the row
 * has its final size from its first frame.
 */
import { useCallback, useSyncExternalStore } from "react";
import { Check, RotateCcw, X } from "lucide-react";
import { useAuiState } from "@assistant-ui/store";
import { answerVerdict, describeUiResponse, type UiResponseKind, type UiResponseSummary } from "./answerSummary";
import { readCardLoad, subscribeCardRecord } from "./cardRecords";
import { SecretAnswer } from "./SecretAnswer";
import { supersededInThread, type UiResponseEntry } from "./uiResponseEntry";
import "../styles/tokens.css";
import "../styles/surfaces.css";
import "../styles/chat.css";

const GLYPHS: Record<UiResponseKind, typeof Check> = { answer: Check, dismissed: X, withdrawn: RotateCcw };

/** The receipt: the title, the pressed control's words when they say which answer, then a line per field. */
function Receipt({ summary }: { summary: UiResponseSummary }) {
  return (
    <>
      {summary.title ? <span className="uc-response-title">{summary.title}</span> : null}
      {summary.lead ? <span className="uc-response-lead">{summary.lead}</span> : null}
      <span className="uc-response-fields">
        {summary.rows.map((row, index) => (
          <span key={index} className="uc-response-field" data-secret={row.secret ? "true" : undefined}>
            {row.label ? (
              <span className="uc-response-label">
                {row.label}
                <span className="sr-only">: </span>
              </span>
            ) : null}
            <span className="uc-response-value" data-whole={row.label ? undefined : "true"}>
              {row.secret ? <SecretAnswer /> : row.value}
            </span>
          </span>
        ))}
      </span>
    </>
  );
}

export function UiResponseCard({ entry, messageId }: { entry: UiResponseEntry; messageId?: string }) {
  const load = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeCardRecord(entry.uiId, listener), [entry.uiId]),
    useCallback(() => readCardLoad(entry.uiId), [entry.uiId]),
  );
  const record = load.status === "ready" ? load.record : null;
  const summary = describeUiResponse(entry, record);
  // Only an answer is changed by a later one; the row that withdrew it is not an answer.
  const superseded = useAuiState((s) => summary.kind !== "withdrawn" && supersededInThread(s.thread.messages as never, messageId, entry));
  const verdict = answerVerdict(entry, record);
  const Glyph = verdict === "wrong" ? X : GLYPHS[summary.kind];
  return (
    <div
      className="ui-card uc-response"
      data-ui-cards="response"
      data-ui-id={entry.uiId}
      data-kind={summary.kind}
      data-layout={summary.layout}
      data-verdict={verdict ?? undefined}
      data-superseded={superseded}
    >
      <span className="uc-response-tick uc-round" aria-hidden="true">
        <Glyph size={14} strokeWidth={2} />
      </span>
      <span className="uc-response-text">
        {summary.layout === "receipt" ? (
          <Receipt summary={summary} />
        ) : (
          <>
            {summary.title ? <span className="sr-only">{summary.title}: </span> : null}
            {summary.text}
          </>
        )}
        {verdict ? <span className="sr-only">{verdict === "wrong" ? ", not right" : ", right"}</span> : null}
      </span>
      {superseded ? <span className="uc-response-was">changed</span> : null}
    </div>
  );
}
