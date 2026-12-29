import { useContext, useEffect, useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";
import { AccountIdsNote } from "./AccountIdsNote";
import { CardActionSessionContext, WaitingCardContext } from "@/components/assistant-ui/thread/contexts";
import { AnimatedCollapse } from "@/components/assistant-ui/thread/disclosure";
import { Button } from "@/components/ui/button";
import { Notice, NoticeTitle } from "@/components/ui/notice";
import { useFeatures, useGateway } from "@/gateway/hooks";
import { useMinuteNow } from "@/hooks/useMinuteNow";
import type { TerminalModelFailurePresentation } from "@/lib/llm-error-classifier";
import { noAnswerCard, pressedCard, withoutPicker, type NoAnswerButton } from "@/lib/no-answer/card";
import { canPressAgain, withNotSent } from "@/lib/no-answer/not-sent";
import { olderNoAnswerCard } from "@/lib/no-answer/older";
import { ANSWER_FAILED_METHOD, answerFailedMessage, pressUnderway, type PressResult } from "@/lib/no-answer/press";
import type { NoAnswerChoice } from "@/lib/no-answer/types";
import { localizeResetTimeInMessage } from "@/lib/modelAvailability";
import { requestModelSelection } from "@/lib/selectModelEvent";
import { cn } from "@/lib/utils";
import { WarningSign } from "./WarningSign";

/**
 * What a chat shows when no account could answer: the model, a line for each account, the step that helps, and the
 * rest behind Details. What it says and offers is decided in `lib/no-answer/card.ts`.
 */
export function NoAnswerCard({
  failure,
  entryId,
  nameOf,
}: {
  failure: TerminalModelFailurePresentation;
  /** The card's own transcript entry, which a press names. */
  entryId?: string;
  /** A model's name as the pages show it, for a card that carries only its id. */
  nameOf: (ref: string) => string;
}) {
  const gateway = useGateway();
  const features = useFeatures();
  const sessionKey = useContext(CardActionSessionContext);
  const waits = useContext(WaitingCardContext) === entryId && !!entryId;
  const now = useMinuteNow();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(() => !!pressUnderway(sessionKey, entryId));
  const [result, setResult] = useState<PressResult | null>(null);

  // Drawn anew while a press is on its way: wait for that one, and offer no second.
  useEffect(() => {
    let gone = false;
    void pressUnderway(sessionKey, entryId)?.then((answer) => {
      if (gone) return;
      setResult(answer);
      setSending(false);
    });
    return () => {
      gone = true;
    };
  }, [entryId, sessionKey]);

  const facts = failure.noAnswer;
  const stored = facts?.pressed;
  // The answer to this window's press counts until the card itself brings another press than the one it followed.
  const answer = result && result.over === stored?.runId ? result : null;
  const pressed = answer?.pressed ?? stored;
  // During a press the thread already shows the reply it waits for, which must not take the card away.
  const again = !!pressed && canPressAgain(pressed, waits || sending);
  const done = facts && pressed && !again ? pressedCard({ ...facts, pressed }) : undefined;
  if (done) {
    const sent = !pressed?.notSent;
    return (
      <Notice thread tone={sent ? "success" : "warning"} accent role="status" data-no-answer={sent ? "pressed" : "not-sent"}>
        {sent ? <Check aria-hidden="true" /> : <WarningSign />}
        <NoticeTitle>{done.title}</NoticeTitle>
        {done.text ? <div className="text-muted-foreground">{done.text}</div> : null}
      </Notice>
    );
  }

  const canPress = !!sessionKey && !!entryId && features?.methods?.includes(ANSWER_FAILED_METHOD) === true;
  const usual = facts ? noAnswerCard(facts, { canPress, canConnect: Boolean(sessionKey), now }) : olderNoAnswerCard(failure, nameOf, now);
  const full = facts && again ? withNotSent(usual, { ...facts, pressed }) : usual;
  const card = sessionKey ? full : withoutPicker(full);
  const buttons = [...(card.main ? [{ button: card.main, isMain: true }] : []), ...card.others.map((button) => ({ button, isMain: false }))];
  const showAttempts = !card.hideAttempts && failure.attempts.length > 0;
  const hasDetails = card.details.length > 0 || showAttempts;

  const press = async (choice: NoAnswerChoice) => {
    if (!sessionKey || !entryId || sending) return;
    setSending(true);
    setResult(null);
    setResult(await answerFailedMessage(gateway, { sessionKey, entryId, choice }, stored?.runId));
    setSending(false);
  };

  const draw = (button: NoAnswerButton, isMain: boolean) => {
    const look = {
      variant: isMain ? ("default" as const) : ("outline" as const),
      className: "h-auto min-h-11 whitespace-normal px-4 py-1.5 text-sm sm:min-h-8 sm:px-3 sm:text-xs",
    };
    if (button.kind === "link") {
      return (
        <Button key={button.label} asChild {...look}>
          <Link to={button.to}>{button.label}</Link>
        </Button>
      );
    }
    const onClick = button.kind === "press" ? () => void press(button.choice) : requestModelSelection;
    return (
      <Button key={button.label} type="button" disabled={sending} onClick={onClick} {...look}>
        {button.label}
      </Button>
    );
  };

  return (
    <Notice thread tone="warning" accent data-no-answer={facts ? "accounts" : "older"}>
      <WarningSign />
      <NoticeTitle>{card.title}</NoticeTitle>
      <div>
        {card.lines.map((line, index) => (
          <div key={`${line.name ?? ""}-${index}`} className="mt-0.5 text-muted-foreground">
            {line.name ? <span className="font-medium text-foreground">{line.name}:</span> : null}
            {line.name ? " " : null}
            {line.text}
          </div>
        ))}
        {/* A sandboxed agent's card shows ids: on its face in place of the names, on an older card only in its old text. */}
        {facts && failure.accountIdsShown ? <AccountIdsNote className="mt-1" /> : null}
        {buttons.length > 0 ? (
          <div
            className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
            aria-busy={sending || undefined}
          >
            {buttons.map(({ button, isMain }) => draw(button, isMain))}
          </div>
        ) : null}
        {answer?.message ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {answer.message}
          </p>
        ) : null}
        {card.note ? <div className="mt-2 text-xs text-muted-foreground">{card.note}</div> : null}
        {hasDetails ? (
          <div className="mt-2">
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((shown) => !shown)}
              className="inline-flex min-h-11 items-center gap-1 rounded text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0"
            >
              <ChevronRight className={cn("h-3 w-3", open && "rotate-90")} aria-hidden="true" />
              Details
            </button>
            <div aria-hidden={!open}>
              <AnimatedCollapse open={open}>
                <div className="mt-1.5 space-y-2 rounded border border-border bg-muted/30 px-2.5 py-2 text-xs">
                  {!facts && failure.accountIdsShown ? <AccountIdsNote hidden={!open} /> : null}
                  {card.details.map((detail, index) => (
                    <div key={`${detail.name}-${index}`}>
                      <div className="font-medium text-foreground">{detail.name}</div>
                      {detail.lines.map((text) => (
                        <div key={text} className="break-words text-muted-foreground">
                          {text}
                        </div>
                      ))}
                      {detail.appealUrl ? (
                        <div className="break-words text-muted-foreground">
                          The account owner can appeal at{" "}
                          <a
                            href={detail.appealUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            tabIndex={open ? undefined : -1}
                            className="break-all text-info hover:underline"
                          >
                            {detail.appealUrl}
                          </a>
                        </div>
                      ) : null}
                    </div>
                  ))}
                  {showAttempts ? (
                    <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
                      {failure.attempts.map((attempt, index) => (
                        <li key={`${attempt.provider}/${attempt.model}-${index}`}>
                          <div className="break-all text-foreground">
                            {attempt.provider}/{attempt.model}
                          </div>
                          <div className="whitespace-pre-wrap break-words">
                            {localizeResetTimeInMessage(attempt.error, attempt.until ?? failure.resetAt, now)}
                          </div>
                        </li>
                      ))}
                    </ol>
                  ) : null}
                </div>
              </AnimatedCollapse>
            </div>
          </div>
        ) : null}
      </div>
    </Notice>
  );
}
