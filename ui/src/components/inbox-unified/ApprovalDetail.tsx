import { ExternalLink, Infinity as InfinityIcon, Play, ShieldCheck, X } from "lucide-react";
import { toast } from "sonner";
import { ProgramIcon } from "@/components/permissions/PermissionModeBadge";
import { CommandSeenGate } from "@/components/chat/useCommandSeen";
import { TAKE_ON_TEXT_CLASS, withMutedEscapes } from "@/components/chat/takeOnText";
import {
  approvalProgramsOf,
  describeAlwaysAllow,
  expiredApprovalMessage,
  type ExecApprovalResolveResult,
  type PendingExecApproval,
} from "@/gateway/execApprovals";
import { describeAlwaysChoice } from "@/lib/execApprovalQuestion";
import { cn } from "@/lib/utils";
import { approvalTitle } from "./inbox-items";

export type ApprovalDecision = "allow-once" | "allow-always" | "deny";

/** The bell's words for a failed answer: when the runtime says the id expired, say so and name the time. */
function resolveFailureText(result: ExecApprovalResolveResult): string {
  return result.expiredAtMs !== undefined
    ? expiredApprovalMessage(result.expiredAtMs)
    : "This command approval could not be saved.";
}

/**
 * A command approval or a take-on card opened from the Inbox: the question, the command (a take-on's text must be
 * seen before Once), and the bell's own answers (Once, Always when it is offered, No) through `useExecApprovals`'s
 * resolve, as the bell answered them. An expired one shows when it lapsed and no answers. The chat that asked is one
 * press away.
 */
export function ApprovalDetail({
  approval,
  expired,
  agentName,
  resolving,
  resolve,
  onOpenChat,
}: {
  approval: PendingExecApproval;
  expired: boolean;
  agentName: string | undefined;
  resolving: boolean;
  resolve: (id: string, decision: ApprovalDecision) => Promise<ExecApprovalResolveResult>;
  onOpenChat: (sessionKey: string) => void;
}) {
  const request = approval.request;
  const command = request.commandPreview?.trim() || request.command.trim();
  const sessionKey = request.sessionKey?.trim();
  const programs = approvalProgramsOf(request);
  const alwaysAllow = describeAlwaysAllow(request);
  const alwaysChoice = describeAlwaysChoice({
    recursiveForceDelete: request.recursiveForceDelete,
    programs,
    agentName,
  });
  const answer = (decision: ApprovalDecision) => {
    void resolve(approval.id, decision).then((result) => {
      if (!result.ok) toast.error(resolveFailureText(result));
    });
  };
  const openChat = sessionKey ? (
    <button
      type="button"
      onClick={() => onOpenChat(sessionKey)}
      className="inline-flex items-center gap-1 rounded-xl px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      Open chat
    </button>
  ) : null;

  return (
    <div className="mx-auto w-full max-w-[795px] px-4 py-4" data-inbox-approval={approval.id}>
      <div className="flex items-start gap-2">
        {request.openCommand ? (
          <ShieldCheck aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        ) : (
          <ProgramIcon program={programs[0] ?? ""} className="mt-0.5 h-4 w-4 text-muted-foreground" />
        )}
        <p className={cn("text-sm font-semibold", expired ? "text-muted-foreground" : "text-foreground")}>
          {approvalTitle(request, agentName)}
        </p>
      </div>
      {expired ? (
        <>
          <p
            data-exec-approval-command={approval.id}
            className={cn(
              "mt-2 max-h-48 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg bg-muted/40 px-3 py-2 text-muted-foreground",
              request.openCommand ? "text-sm leading-relaxed" : "font-mono text-xs",
            )}
          >
            {request.openCommand ? withMutedEscapes(command) : command}
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            {expiredApprovalMessage(approval.expiredAtMs ?? approval.expiresAtMs)}
          </p>
          {openChat ? <div className="mt-3">{openChat}</div> : null}
        </>
      ) : (
        <CommandSeenGate gated={request.openCommand === true}>
          {(seen) => (
            <>
              <p
                ref={seen.boxRef}
                onScroll={seen.onScroll}
                data-exec-approval-command={approval.id}
                className={cn(
                  "mt-2 max-h-48 touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg bg-muted/60 px-3 py-2",
                  request.openCommand ? TAKE_ON_TEXT_CLASS : "font-mono text-xs text-foreground/80",
                )}
              >
                {request.openCommand ? withMutedEscapes(command) : command}
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={resolving || !seen.seen}
                  title={seen.seen ? "Run it this time only" : "Read the whole text first"}
                  onClick={() => answer("allow-once")}
                  className="inline-flex items-center gap-1 rounded-xl bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Once
                </button>
                {alwaysAllow.offered ? (
                  <button
                    type="button"
                    disabled={resolving}
                    title={alwaysChoice.title}
                    onClick={() => answer("allow-always")}
                    className="inline-flex items-center gap-1 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                  >
                    <InfinityIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    {alwaysChoice.label}
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={resolving}
                  title="Not this time"
                  onClick={() => answer("deny")}
                  className="inline-flex items-center gap-1 rounded-xl border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  No
                </button>
                {openChat}
              </div>
              {alwaysAllow.offered && alwaysChoice.note ? (
                <p className="mt-2 text-xs text-muted-foreground" data-exec-approval-always-note>
                  {alwaysChoice.note}
                </p>
              ) : null}
            </>
          )}
        </CommandSeenGate>
      )}
    </div>
  );
}
