import { useId, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { isArcMainChat } from "@/components/chat/SessionPlace";
import { Button } from "@/components/ui/button";
import { setArcApproval } from "@/gateway/arcApproval";
import { useGateway } from "@/gateway/hooks";
import { rememberArcApproval, useKnownSession } from "@/hooks/useKnownSession";
import { cn } from "@/lib/utils";

const givenFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * The operator's go-ahead for an arc, in its main chat's information panel:
 * what it is now, what it allows, and the one control that gives or withdraws
 * it (`arc.approve`, runtime/src/sessions/arc-approval-rpc.ts). With it, the
 * sessions inside the arc may count the brief and directives pinned to them as
 * the operator's own instruction, a model outside routing included while
 * "Agents can ask to use models outside routing" is on (Frank, 2026-11-14:
 * "whole organisations (arcs) that have the operator's 'go ahead'").
 *
 * Drawn only in the arc's main chat, the session whose pill says Main, and
 * never for a reader who cannot change the chat. A refused change shows the
 * runtime's words and the state stays as the runtime has it.
 */
export function ArcGoAhead({ sessionKey, readOnly = false }: { sessionKey: string; readOnly?: boolean }) {
  const gw = useGateway();
  const session = useKnownSession(sessionKey);
  const [writing, setWriting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const titleId = useId();
  const lineId = useId();
  if (readOnly || !isArcMainChat(session)) return null;

  const approvedAt = session?.arcApprovedAt;
  const approved = typeof approvedAt === "number";

  const change = async () => {
    setWriting(true);
    setRefusal(null);
    try {
      rememberArcApproval(gw, sessionKey, await setArcApproval(gw, sessionKey, !approved));
    } catch (err) {
      setRefusal(err instanceof Error ? err.message : String(err));
    } finally {
      setWriting(false);
    }
  };

  return (
    <section
      data-arc-go-ahead={approved ? "given" : "not-given"}
      aria-labelledby={titleId}
      aria-describedby={lineId}
      className="border-t border-border px-4 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
        <h3 id={titleId} className="font-semibold text-foreground">
          Go-ahead for this arc
        </h3>
        <span
          data-arc-go-ahead-state
          className={cn(
            "flex min-w-0 items-center gap-1",
            approved ? "text-success" : "text-muted-foreground",
          )}
        >
          {approved && <ShieldCheck aria-hidden className="h-3.5 w-3.5 shrink-0" />}
          {approved ? `Given ${givenFormatter.format(new Date(approvedAt))}` : "Not given"}
        </span>
      </div>
      <p id={lineId} className="mt-1 leading-4 text-muted-foreground">
        With it, agents in this arc may act on your brief and directives, including models outside routing while
        agents can ask to use them.
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-2 h-8 w-full text-xs"
        disabled={writing}
        onClick={() => void change()}
      >
        {approved ? "Withdraw" : "Give this arc the go-ahead"}
      </Button>
      {refusal ? (
        <p role="alert" className="mt-2 text-destructive">
          {refusal}
        </p>
      ) : null}
    </section>
  );
}
