/**
 * The approval card: a small question in the chat that raised it
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, sections 4, 5 and 8).
 *
 *   [program icon]  Can Nova use Python?
 *                   python3 scripts/report.py --month 9
 *                   [Once] [Always] [No]
 *                   [mode icon] Change what Nova can run ->
 *
 * Once runs it this time. Always lets the agent use that program, with any
 * arguments, for good, interpreters included. No means "not this time";
 * blocking a program for good is done on the Permissions tab, which the link
 * opens. A recursive forced delete (`rm -rf`) reaches a card only after the
 * agent has confirmed it itself, and only where the mode asks the operator; it
 * is asked about as a delete, with Once, Always and No like any other command
 * (operator, 2026-10-20). Always spares the operator the card next time; the
 * agent's own confirmation still comes every time.
 *
 * Quiet by design: no countdown, only a small grey "Expires soon" in the last
 * minute of the window, and once answered the card is one line. The bell takes
 * a card up only after it has waited two minutes (OperatorInbox).
 *
 * The runtime appends the entries this card reads, all under one rollup key,
 * so after a reload the card sees only the latest: the request, the operator's
 * answer, or the follow-up that says how the command ended.
 *
 * A take-on card (`openCommand`, raised by the runtime's take-on rule with its
 * own words in the command) shows the whole command open from the start, and
 * its Once and Always stay off until the operator has seen it: the box has
 * been open for a moment and, when it scrolls, has been scrolled to its end.
 * No can be pressed at once. It asks "Can Mai take on this work?" under a
 * shield, not a program's icon, and has no link to the agent's permission
 * mode, which does not decide it. The runtime writes outside content in it
 * with its invisible characters escaped (`\n`, `\t`, `\\`, `\u{200B}`), and
 * the card draws those escapes muted so they read as marks, not words.
 */

import {
  ArrowRight,
  Check,
  Clock,
  Infinity as InfinityIcon,
  Play,
  Shield,
  ShieldCheck,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { PermissionModeIcon, ProgramIcon } from "@/components/permissions/PermissionModeBadge";
import {
  APPROVAL_EXPIRES_SOON_MS,
  approvalProgramsOf,
  describeAlwaysAllow,
  expiredApprovalMessage,
  readStringList,
  resolveExecApproval,
  type ExecApprovalDecision,
} from "@/gateway/execApprovals";
import { useGateway } from "@/gateway/hooks";
import {
  describeAlwaysChoice,
  describeExecApprovalQuestion,
  programLabels,
  joinInWords,
} from "@/lib/execApprovalQuestion";
import { isPermissionMode, permissionTabPath, type PermissionModeChoice } from "@/lib/permissionModes";
import { cn } from "@/lib/utils";
import { useAgentList } from "@/monitors/hooks";
import { noticeClassName } from "@/components/ui/notice";

type Data = Record<string, unknown> | undefined;

const text = (data: Data, key: string): string | undefined => {
  const value = data?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
};
const num = (data: Data, key: string): number | undefined => {
  const value = data?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};
const bool = (data: Data, key: string): boolean | undefined => {
  const value = data?.[key];
  return typeof value === "boolean" ? value : undefined;
};

function readDecision(value: unknown): ExecApprovalDecision | undefined {
  return value === "allow-once" || value === "allow-always" || value === "deny" ? value : undefined;
}

function readModeChoice(value: unknown): PermissionModeChoice | undefined {
  return value === "custom" || isPermissionMode(value) ? value : undefined;
}

/**
 * Re-renders at each of the given instants and at no other time, and says what
 * the time is. A card can wait half an hour, and a timer a second for that long
 * would keep the whole thread rendering for nothing.
 */
function useNowAt(instants: ReadonlyArray<number | undefined>): number {
  const [now, setNow] = useState(() => Date.now());
  const next = instants
    .filter((at): at is number => at !== undefined && at > now)
    .reduce<number | undefined>((soonest, at) => (soonest === undefined || at < soonest ? at : soonest), undefined);
  useEffect(() => {
    if (next === undefined) return;
    const timer = window.setTimeout(() => setNow(Math.max(Date.now(), next)), Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [next]);
  return now;
}

/**
 * The escapes the runtime writes into a take-on card's text for what outside
 * content carried: a line break as `\n`, a tab as `\t`, a backslash as `\\`,
 * any other invisible character as `\u{XXXX}`. Real line breaks are the
 * text's own structure and stay breaks.
 */
const TAKE_ON_ESCAPE = /\\(?:n|t|\\|u\{[0-9A-F]{1,6}\})/g;

/** A take-on card's text with each escape drawn muted, the rest as it is. */
function withMutedEscapes(command: string): ReactNode[] {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of command.matchAll(TAKE_ON_ESCAPE)) {
    const at = match.index ?? 0;
    if (at > last) parts.push(command.slice(last, at));
    parts.push(
      <span key={at} data-exec-approval-escape className="text-muted-foreground">
        {match[0]}
      </span>,
    );
    last = at + match[0].length;
  }
  if (last < command.length) parts.push(command.slice(last));
  return parts;
}

/** How long a take-on card's command is open before its approve can be pressed. */
const OPEN_COMMAND_SEEN_MS = 1_500;

/** Whether a scroll box shows its last line: nothing more below what is visible. */
function scrolledToEnd(box: HTMLElement | null): boolean {
  if (!box) return false;
  // A couple of pixels' grace for fractional scroll positions under zoom.
  return box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
}

/**
 * Whether the operator has seen a take-on card's command: it has been open for
 * OPEN_COMMAND_SEEN_MS, and its box, when it overflows, has been scrolled to
 * its end. Not gated, it is seen at once. One timer, armed only for a gated
 * card.
 */
function useCommandSeen(gated: boolean) {
  const boxRef = useRef<HTMLParagraphElement>(null);
  const [momentPassed, setMomentPassed] = useState(false);
  const [reachedEnd, setReachedEnd] = useState(false);
  useEffect(() => {
    if (!gated) return;
    const timer = window.setTimeout(() => {
      setMomentPassed(true);
      // A box that does not overflow is at its end already.
      if (scrolledToEnd(boxRef.current)) setReachedEnd(true);
    }, OPEN_COMMAND_SEEN_MS);
    return () => window.clearTimeout(timer);
  }, [gated]);
  const onScroll = () => {
    if (scrolledToEnd(boxRef.current)) setReachedEnd(true);
  };
  return { boxRef, onScroll, momentPassed, seen: !gated || (momentPassed && reachedEnd) };
}

export function ExecApprovalCard({ data }: { data?: Record<string, unknown> }) {
  const gateway = useGateway();
  const agents = useAgentList();

  const event = text(data, "event") ?? "";
  const approvalId = text(data, "approvalId") ?? "";
  const command = text(data, "command") ?? "";
  const agentId = text(data, "agentId");
  const agent = agentId ? agents.find((entry) => entry.id === agentId) : undefined;
  const agentName = agent?.name || agentId;
  const programs = approvalProgramsOf({
    programs: readStringList(data?.programs),
    resolvedPath: text(data, "resolvedPath"),
  });
  const recursiveForceDelete = bool(data, "recursiveForceDelete") === true;
  const deleteTargets = readStringList(data?.deleteTargets);
  // A card parked in the agent's own chat by a run nobody could answer (a job,
  // a helper, a voice call): that run has ended, so Once has nothing to resume.
  const parked = bool(data, "parked") === true;
  // A take-on card: the whole command open, and no approve until it is seen.
  const openCommand = bool(data, "openCommand") === true;
  const mode = readModeChoice(data?.permissionMode);
  const expiresAtMs = num(data, "expiresAtMs");
  const alwaysAllow = describeAlwaysAllow({
    security: text(data, "security") ?? null,
    resolvedPath: text(data, "resolvedPath") ?? null,
    alwaysAllowPersists: bool(data, "alwaysAllowPersists") ?? null,
  });

  const question = describeExecApprovalQuestion({
    agentName,
    programs,
    recursiveForceDelete,
    deleteTargets,
    openCommand,
  });

  const [answered, setAnswered] = useState<ExecApprovalDecision | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // When the runtime refused a late answer, the instant it dropped the command.
  const [refusedAtMs, setRefusedAtMs] = useState<number | undefined>(undefined);
  const [showCommand, setShowCommand] = useState(false);

  const requested = event === "requested";
  const live = requested && answered === undefined && refusedAtMs === undefined;
  const now = useNowAt(
    live && expiresAtMs !== undefined ? [expiresAtMs - APPROVAL_EXPIRES_SOON_MS, expiresAtMs] : [],
  );
  const commandSeen = useCommandSeen(openCommand && live);

  const decide = async (decision: ExecApprovalDecision) => {
    if (!approvalId || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await resolveExecApproval(gateway, approvalId, decision);
      if (result.ok) {
        setAnswered(decision);
      } else if (result.expiredAtMs !== undefined) {
        setRefusedAtMs(result.expiredAtMs);
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  const timedOut = live && expiresAtMs !== undefined && now >= expiresAtMs;
  const expiredAtMs = refusedAtMs ?? num(data, "expiredAtMs") ?? (timedOut ? expiresAtMs : undefined);
  if (event === "expired" || refusedAtMs !== undefined || timedOut) {
    return (
      <div
        role="status"
        data-exec-approval-state="expired"
        className="my-1.5 text-xs text-muted-foreground"
        title={command || undefined}
      >
        <p className="flex items-center gap-1.5">
          <Clock aria-hidden className="h-3.5 w-3.5 shrink-0" />
          {/* The follow-up that replaces the request after a reload names no
              program, and "Can this agent run this command?" would say less
              than the command itself. */}
          <span className="min-w-0 truncate">
            {programs.length > 0 || recursiveForceDelete || openCommand || !command ? question : command}
          </span>
        </p>
        {expiredAtMs !== undefined ? (
          <p className="ml-5 mt-0.5 text-[11px]" data-exec-approval-expiry>
            {expiredApprovalMessage(expiredAtMs)}
          </p>
        ) : null}
      </div>
    );
  }

  if (!live) {
    return (
      <AnsweredLine
        event={event}
        decision={answered ?? readDecision(data?.decision)}
        what={recursiveForceDelete || programs.length === 0 ? command : programs.join(", ")}
        command={command}
      />
    );
  }

  const soon = expiresAtMs !== undefined && now >= expiresAtMs - APPROVAL_EXPIRES_SOON_MS;
  const offerOnce = !parked;
  const offerAlways = alwaysAllow.offered;
  const labels = joinInWords(programLabels(programs)) || "this program";
  const alwaysChoice = describeAlwaysChoice({ recursiveForceDelete, programs, agentName });

  return (
    <div
      role="group"
      aria-label={question}
      data-exec-approval-state={busy ? "running" : "requested"}
      className={noticeClassName({ thread: true })}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex shrink-0 items-center gap-1 text-muted-foreground">
          {openCommand ? (
            <ShieldCheck aria-hidden data-exec-approval-take-on-icon className="h-4 w-4 shrink-0" />
          ) : (
            <ProgramIcon program={programs[0] ?? ""} />
          )}
          {recursiveForceDelete ? (
            // The plan's orange, as the mode badge draws it: darker in light
            // mode so the icon keeps 3:1 against the card.
            <TriangleAlert
              aria-label="Deletes for good"
              data-exec-approval-delete-warning
              className="h-4 w-4 text-[hsl(var(--permission-everything))]"
            />
          ) : null}
        </span>
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">{question}</p>
          {/* One line until tapped, or open from the start on a take-on card.
              Opened, it is its own scroll box: capped so the buttons stay on a
              phone screen, scrollable in both axes so the whole command is
              reachable, never clipped. */}
          {showCommand || openCommand ? (
            <p
              ref={commandSeen.boxRef}
              onScroll={commandSeen.onScroll}
              data-exec-approval-command
              data-exec-approval-open-command={openCommand || undefined}
              className="mt-1 max-h-[min(16rem,45dvh)] touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded bg-muted/60 px-2 py-1 font-mono text-[11px] text-foreground/75"
            >
              {openCommand ? withMutedEscapes(command) : command}
            </p>
          ) : (
            <button
              type="button"
              aria-expanded={false}
              aria-label="Show the whole command"
              onClick={() => setShowCommand(true)}
              className="mt-1 block w-full min-w-0 rounded bg-muted/60 px-2 py-1 text-left hover:bg-muted"
            >
              <span data-exec-approval-command className="block truncate font-mono text-[11px] text-foreground/75">
                {command}
              </span>
            </button>
          )}
          {parked ? (
            <p className="mt-1 text-[11px] text-muted-foreground" data-exec-approval-parked>
              {offerAlways
                ? `The run that asked has ended. Always lets the next run use ${labels}.`
                : "The run that asked has ended."}
            </p>
          ) : null}
          {commandSeen.momentPassed && !commandSeen.seen ? (
            <p className="mt-1 text-[11px] text-muted-foreground" data-exec-approval-read-to-end>
              Scroll to the end of the command to answer.
            </p>
          ) : null}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {offerOnce ? (
              <DecisionButton
                icon={Play}
                label="Once"
                title={commandSeen.seen ? "Run it this time only" : "Read the whole command first"}
                primary
                disabled={busy || !commandSeen.seen}
                onClick={() => void decide("allow-once")}
              />
            ) : null}
            {offerAlways ? (
              <DecisionButton
                icon={InfinityIcon}
                label={alwaysChoice.label}
                title={commandSeen.seen ? alwaysChoice.title : "Read the whole command first"}
                disabled={busy || !commandSeen.seen}
                onClick={() => void decide("allow-always")}
              />
            ) : null}
            <DecisionButton
              icon={X}
              label="No"
              title="Not this time"
              disabled={busy}
              onClick={() => void decide("deny")}
            />
            {soon ? (
              <span className="ml-auto text-[11px] text-muted-foreground" data-exec-approval-expires-soon>
                Expires soon
              </span>
            ) : null}
          </div>
          {offerAlways && alwaysChoice.note ? (
            <p className="mt-1 text-[11px] text-muted-foreground" data-exec-approval-always-note>
              {alwaysChoice.note}
            </p>
          ) : null}
          {failed ? (
            <p role="alert" className="mt-1 text-[11px] text-destructive">
              This answer could not be saved. Try again.
            </p>
          ) : null}
          {agentId && !openCommand ? (
            <Link
              to={permissionTabPath(agentId)}
              data-exec-approval-permissions-link
              className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              {mode ? (
                <PermissionModeIcon mode={mode} className="h-3.5 w-3.5" />
              ) : (
                <Shield aria-hidden className="h-3.5 w-3.5" />
              )}
              Change what {agentName} can run
              <ArrowRight aria-hidden className="h-3 w-3" />
            </Link>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function DecisionButton({
  icon: Icon,
  label,
  title,
  primary = false,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  title: string;
  primary?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60",
        primary
          ? "bg-primary text-primary-foreground hover:bg-primary/90"
          : "border border-border bg-card text-foreground hover:bg-accent",
      )}
    >
      <Icon aria-hidden className="h-3 w-3" />
      {label}
    </button>
  );
}

/**
 * The card once it has been answered: one line that says which answer and
 * what it covered, `Always: python3`. After a reload the entry may be the
 * follow-up, which says how the command ended; it names the answer when the
 * runtime sent it, and otherwise says what happened.
 */
function AnsweredLine({
  event,
  decision,
  what,
  command,
}: {
  event: string;
  decision: ExecApprovalDecision | undefined;
  what: string;
  command: string;
}) {
  const denied = event === "denied" || decision === "deny";
  const failed = event === "failed";
  const [Icon, label, tone] = denied
    ? ([X, "No", "text-muted-foreground"] as const)
    : decision === "allow-always"
      ? ([Check, "Always", "text-[hsl(var(--status-done))]"] as const)
      : decision === "allow-once"
        ? ([Play, "Once", "text-muted-foreground"] as const)
        : failed
          ? ([X, "Failed", "text-amber-500"] as const)
          : ([Check, "Ran", "text-[hsl(var(--status-done))]"] as const);
  return (
    <p
      role="status"
      data-exec-approval-state={denied ? "denied" : failed ? "failed" : event === "completed" ? "completed" : "approved"}
      className="my-1.5 flex items-center gap-1.5 text-xs text-muted-foreground"
      title={command || undefined}
    >
      <Icon aria-hidden className={cn("h-3.5 w-3.5 shrink-0", tone)} />
      <span className="min-w-0 truncate">
        <span className="font-medium text-foreground/80">{label}:</span> {what}
        {failed && decision !== undefined ? " (did not finish)" : null}
      </span>
    </p>
  );
}
