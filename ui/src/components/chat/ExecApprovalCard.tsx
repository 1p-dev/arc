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
 *
 * A take-on card that asks to use a limit reset also carries its facts (`limitReset`). It draws those in place of
 * the sentence, with "Use reset" and "Not now", under the same wait. Facts it can't read leave the sentence.
 *
 * One that asks to turn a switched-off provider or account back on (`turnOn`) asks that as its question, with "Turn
 * back on" and "Keep off" under the same wait, and says afterwards what happened (`turnOnOutcome`).
 */

import {
  ArrowRight,
  Check,
  Clock,
  Infinity as InfinityIcon,
  Play,
  Power,
  RotateCcw,
  Shield,
  ShieldCheck,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { PermissionModeIcon, ProgramIcon } from "@/components/permissions/PermissionModeBadge";
import { useCommandSeen } from "@/components/chat/useCommandSeen";
import { TAKE_ON_TEXT_CLASS, withMutedEscapes } from "@/components/chat/takeOnText";
import { limitResetAskTitle, readLimitResetAsk, readLimitResetAskOutcome } from "@/components/limit-resets/limit-reset-ask";
import { LimitResetAskAnswered, LimitResetAskBody, LimitResetAskLogo } from "@/components/limit-resets/LimitResetAskCard";
import {
  readTurnOnAsk,
  readTurnOnAskOutcome,
  readTurnOnAskReason,
  turnOnAskTitle,
} from "@/components/provider-turn-on/turn-on-ask";
import { TurnOnAskAnswered, TurnOnAskBody, TurnOnAskLogo } from "@/components/provider-turn-on/TurnOnAskCard";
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
import { EasedChange } from "./EasedChange";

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
  const resetAsk = useMemo(() => readLimitResetAsk(data?.limitReset), [data?.limitReset]);
  // The entry that follows the card says what came of it, without the card's facts. After a restart it reads
  // "expired" even when the yes had been given, so a known outcome goes first.
  const resetOutcome = readLimitResetAskOutcome(data?.limitResetOutcome);
  const resetSettled = resetOutcome !== undefined && resetOutcome !== "expired";
  const turnOnAsk = useMemo(() => readTurnOnAsk(data?.turnOn), [data?.turnOn]);
  const turnOnOutcome = readTurnOnAskOutcome(data?.turnOnOutcome);
  const mode = readModeChoice(data?.permissionMode);
  const expiresAtMs = num(data, "expiresAtMs");
  const alwaysAllow = describeAlwaysAllow({
    security: text(data, "security") ?? null,
    resolvedPath: text(data, "resolvedPath") ?? null,
    alwaysAllowPersists: bool(data, "alwaysAllowPersists") ?? null,
  });

  const question = resetAsk
    ? limitResetAskTitle(resetAsk, agentName)
    : turnOnAsk
      ? turnOnAskTitle(turnOnAsk)
      : describeExecApprovalQuestion({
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
  // Before the shared lines: after a restart the entry reads "expired" even when the yes had been given.
  if (turnOnAsk && (!live || timedOut)) {
    const decision = answered ?? readDecision(data?.decision);
    const outcome =
      turnOnOutcome ??
      (event === "expired" || refusedAtMs !== undefined || timedOut
        ? "expired"
        : decision
          ? decision === "deny"
            ? "no"
            : "yes"
          : "unknown");
    return (
      <EasedChange on="answered">
        <TurnOnAskAnswered ask={turnOnAsk} outcome={outcome} reason={readTurnOnAskReason(data?.turnOnReason)} />
      </EasedChange>
    );
  }

  if (!resetSettled && (event === "expired" || resetOutcome === "expired" || refusedAtMs !== undefined || timedOut)) {
    return (
      <EasedChange on="expired">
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
              {programs.length > 0 || recursiveForceDelete || openCommand || resetAsk || !command ? question : command}
            </span>
          </p>
          {expiredAtMs !== undefined ? (
            <p className="ml-5 mt-0.5 text-[11px]" data-exec-approval-expiry>
              {expiredApprovalMessage(expiredAtMs)}
            </p>
          ) : null}
        </div>
      </EasedChange>
    );
  }

  if (!live && (resetAsk || resetSettled)) {
    const decision = answered ?? readDecision(data?.decision);
    // A bare "denied" doesn't say who turned it down, or whether a reset was used.
    const outcome =
      (resetSettled ? resetOutcome : undefined) ??
      (decision === "deny" ? "declined" : decision ? "yes" : event === "completed" ? "used" : "answered");
    return (
      <EasedChange on="answered">
        <LimitResetAskAnswered account={resetAsk?.account} outcome={outcome} />
      </EasedChange>
    );
  }

  if (!live) {
    return (
      <EasedChange on="answered">
        <AnsweredLine
          event={event}
          decision={answered ?? readDecision(data?.decision)}
          what={recursiveForceDelete || programs.length === 0 ? command : programs.join(", ")}
          command={command}
        />
      </EasedChange>
    );
  }

  const soon = expiresAtMs !== undefined && now >= expiresAtMs - APPROVAL_EXPIRES_SOON_MS;
  const offerOnce = !parked;
  // Using a reset, or turning something back on, is asked about every time.
  const offerAlways = alwaysAllow.offered && !resetAsk && !turnOnAsk;
  const labels = joinInWords(programLabels(programs)) || "this program";
  const alwaysChoice = describeAlwaysChoice({ recursiveForceDelete, programs, agentName });

  return (
    <EasedChange on="asking">
      <div
        role="group"
        aria-label={question}
        data-exec-approval-state={busy ? "running" : "requested"}
        className={noticeClassName({ thread: true })}
      >
        <div className="flex items-start gap-2">
          <span className="mt-0.5 flex shrink-0 items-center gap-1 text-muted-foreground">
            {resetAsk ? (
              <LimitResetAskLogo ask={resetAsk} />
            ) : turnOnAsk ? (
              <TurnOnAskLogo ask={turnOnAsk} />
            ) : openCommand ? (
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
            {resetAsk ? (
              <div
                ref={commandSeen.boxRef}
                onScroll={commandSeen.onScroll}
                className="max-h-[min(26rem,60dvh)] touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain"
              >
                <LimitResetAskBody ask={resetAsk} now={now} />
              </div>
            ) : turnOnAsk ? (
              <div
                ref={commandSeen.boxRef}
                onScroll={commandSeen.onScroll}
                className={cn(
                  "mt-1 max-h-[min(16rem,45dvh)] touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain break-words rounded bg-muted/60 px-2 py-1",
                  TAKE_ON_TEXT_CLASS,
                )}
              >
                <TurnOnAskBody ask={turnOnAsk} />
              </div>
            ) : showCommand || openCommand ? (
              <p
                ref={commandSeen.boxRef}
                onScroll={commandSeen.onScroll}
                data-exec-approval-command
                data-exec-approval-open-command={openCommand || undefined}
                className={cn(
                  "mt-1 max-h-[min(16rem,45dvh)] touch-pan-x touch-pan-y touch-pinch-zoom overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded bg-muted/60 px-2 py-1",
                  // A take-on card's text is sentences, not a command: proportional, one line per part.
                  openCommand ? TAKE_ON_TEXT_CLASS : "font-mono text-[11px] text-foreground/75",
                )}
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
                {resetAsk || turnOnAsk ? "Scroll to the end to answer." : "Scroll to the end of the command to answer."}
              </p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {offerOnce ? (
                <DecisionButton
                  icon={resetAsk ? RotateCcw : turnOnAsk ? Power : Play}
                  label={resetAsk ? "Use reset" : turnOnAsk ? "Turn back on" : "Once"}
                  title={
                    !commandSeen.seen
                      ? turnOnAsk
                        ? "Read the whole text first"
                        : "Read the whole command first"
                      : resetAsk
                        ? "Use this one reset now"
                        : turnOnAsk
                          ? "Turn it back on until you turn it off"
                          : "Run it this time only"
                  }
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
                label={resetAsk ? "Not now" : turnOnAsk ? "Keep off" : "No"}
                title={turnOnAsk ? "Leave it off" : "Not this time"}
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
    </EasedChange>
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
