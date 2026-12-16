import { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, MessageCircleQuestion, Play, RotateCcw } from "lucide-react";
import { Link } from "react-router-dom";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { resumeEngramMemorySpace, triggerEngram } from "@/gateway/engramCoordinatorApi";
import { useGateway } from "@/gateway/hooks";
import { asEngramSentence, formatEngramTime, nextEngramPauseDeadline } from "@/lib/engram-format";
import { useMemorySystemsMonitor } from "@/monitors/hooks";
import type { MemorySystemRow } from "@/monitors/memory-systems";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { DashboardAlertCard } from "./DashboardAlertCard";

type AttentionKind = "held_back" | "unconfirmed" | "paused" | "fault";

interface ClassifiedSpace {
  system: MemorySystemRow;
  name: string;
  kind: AttentionKind;
  paused: boolean;
  cooldownUntil: number | null;
  permanentDisabled: boolean;
  heldBackNotes: NonNullable<MemorySystemRow["sleep_held_back_notes"]>;
  sortKey: string;
}

const HELD_BACK_CHOICES =
  "Rewrite it without the unsafe details, or move it out of the index.";
const HELD_BACK_CHOICES_PLURAL =
  "Rewrite them without the unsafe details, or move them out of the index.";

function classifySpace(system: MemorySystemRow, now: number): ClassifiedSpace | null {
  const heldBackNotes = system.sleep_held_back_notes ?? [];
  const cooldownUntil =
    typeof system.sleep_cooldown_until === "number" && Number.isFinite(system.sleep_cooldown_until)
      ? system.sleep_cooldown_until
      : null;
  const paused = cooldownUntil !== null && cooldownUntil > now;
  const hasFault = Boolean(system.sleep_fault_at);
  const hasHeldBack = heldBackNotes.length > 0 || system.sleep_fault_category === "intake_safety";

  if (!hasHeldBack && !hasFault && !paused) {
    return null;
  }

  let kind: AttentionKind = "fault";
  if (hasHeldBack) {
    kind = "held_back";
  } else if (system.sleep_fault_code === "completion_unverified") {
    kind = "unconfirmed";
  } else if (paused) {
    kind = "paused";
  }

  const latestHeldAt = heldBackNotes.reduce(
    (latest, note) => (note.heldAt > latest ? note.heldAt : latest),
    "",
  );
  const sortKey =
    system.sleep_fault_at ||
    latestHeldAt ||
    (cooldownUntil !== null ? new Date(cooldownUntil).toISOString() : "");

  return {
    system,
    name: system.title || system.slug,
    kind,
    paused,
    cooldownUntil,
    permanentDisabled: system.sleep_enabled === false && system.sleep_disabled_by_fault === true,
    heldBackNotes,
    sortKey,
  };
}

function formatHeldBackSummary(entry: ClassifiedSpace): string {
  const notes = entry.heldBackNotes;
  if (notes.length > 0) {
    const countLabel = notes.length === 1 ? "1 note was" : `${notes.length} notes were`;
    const pronoun = notes.length === 1 ? "it looks" : "they look";
    const names = notes.map((note) => note.name).join(", ");
    const choices = notes.length === 1 ? HELD_BACK_CHOICES : HELD_BACK_CHOICES_PLURAL;
    return `${countLabel} held back because ${pronoun} unsafe to index (${names}). ${choices}`;
  }
  const detail = entry.system.sleep_fault_reason
    ? ` ${asEngramSentence(entry.system.sleep_fault_reason)}`
    : "";
  const sleepState =
    entry.paused && entry.cooldownUntil !== null
      ? ` Sleep is paused until ${formatEngramTime(entry.cooldownUntil)}.`
      : entry.system.sleep_enabled === false
        ? " Sleep is off until this is resolved."
        : "";
  return `A note in the inbox looks unsafe to index and is still in the inbox.${detail}${sleepState} ${HELD_BACK_CHOICES}`;
}

function formatRowReason(entry: ClassifiedSpace): string {
  if (entry.kind === "held_back") {
    return formatHeldBackSummary(entry);
  }
  if (entry.kind === "unconfirmed") {
    return entry.paused && entry.cooldownUntil !== null
      ? `Finished its work but didn't confirm it, so it's paused until ${formatEngramTime(entry.cooldownUntil)}.`
      : "Finished its work but didn't confirm it.";
  }
  if (entry.kind === "paused") {
    const base = entry.system.sleep_fault_reason
      ? asEngramSentence(entry.system.sleep_fault_reason)
      : "Background sleep paused for this Memory Space.";
    return entry.cooldownUntil !== null
      ? `${base} Paused until ${formatEngramTime(entry.cooldownUntil)}.`
      : base;
  }
  return entry.system.sleep_fault_reason || "The last sleep run failed and requires review.";
}

function formatRowGuidance(entry: ClassifiedSpace): string {
  if (entry.permanentDisabled) {
    return "Sleep was switched off after a fault. Once fixed, Re-enable & run turns sleep back on and runs it in one step.";
  }
  if (entry.system.sleep_enabled === false) {
    return "Sleep is off for this Memory Space. Repair it, then re-enable sleep.";
  }
  if (entry.kind === "held_back" && entry.heldBackNotes.length > 0) {
    return "Sleep continues for other notes in this Memory Space.";
  }
  if (entry.paused) {
    return "Other Memory Spaces keep sleeping. Use Resume to lift the pause early, then Run now.";
  }
  return "Sleep remains enabled. Arc will retry after any global safety pause.";
}

function formatCardDescription(entries: readonly ClassifiedSpace[]): string {
  if (entries.length === 1) {
    const entry = entries[0]!;
    if (entry.kind === "held_back") {
      return `${entry.name}: ${formatHeldBackSummary(entry)}`;
    }
    if (entry.kind === "unconfirmed") {
      return entry.paused && entry.cooldownUntil !== null
        ? `Arc finished its work for ${entry.name} but didn't confirm it, so it's paused until ${formatEngramTime(entry.cooldownUntil)}.`
        : `Arc finished its work for ${entry.name} but didn't confirm it.`;
    }
    if (entry.kind === "paused" && entry.cooldownUntil !== null) {
      return `Arc paused memory sleep for ${entry.name} until ${formatEngramTime(entry.cooldownUntil)}.`;
    }
    const reason = entry.system.sleep_fault_reason
      ? ` ${asEngramSentence(entry.system.sleep_fault_reason)}`
      : "";
    return `Arc could not finish organising ${entry.name} in the background.${reason}`;
  }
  return `Arc needs your attention for ${entries.length} Memory Spaces. Review the affected spaces to see why, or ask the assistant to investigate and repair them.`;
}

function buildMemorySleepRepairPrompt(entries: readonly ClassifiedSpace[]): string {
  const slugs = entries.map((entry) => entry.system.slug);
  const details = entries.map((entry) => {
    if (entry.kind === "held_back") {
      const notes = entry.heldBackNotes.map((note) => `${note.path} (${note.reason})`).join(", ");
      const noteContext = notes
        ? `held-back unsafe note(s): ${notes}. Two choices: rewrite without the unsafe details or move out of the index.`
        : `unsafe note still in the inbox (${entry.system.sleep_fault_reason ?? "intake safety"}). Two choices: rewrite without the unsafe details or move out of the index.`;
      return `${entry.system.slug}: ${noteContext}`;
    }
    if (entry.kind === "unconfirmed") {
      const until =
        entry.paused && entry.cooldownUntil !== null
          ? ` paused until ${formatEngramTime(entry.cooldownUntil)}`
          : "";
      return `${entry.system.slug}: finished its work without calling memory_system_sleep_complete (${until.trim() || "unconfirmed completion"}).`;
    }
    if (entry.permanentDisabled) {
      return `${entry.system.slug}: permanent fault (${entry.system.sleep_fault_reason ?? "unknown"}). Once fixed, triggering sleep re-enables and queues it in one step.`;
    }
    return `${entry.system.slug}: ${entry.system.sleep_fault_reason ?? "sleep failure"}`;
  });
  return (
    "Use the `heal-engram` skill to inspect the current sleep issues for these Memory Spaces: " +
    `${slugs.join(", ")}. Context: ${details.join(" | ")} ` +
    "Repair the underlying problem wherever a safe, authorised repair is needed, " +
    "verify the result, and tell me about any step that only I can take."
  );
}

export function MemorySleepFaults() {
  const { data } = useMemorySystemsMonitor();
  const gateway = useGateway();
  const { openWithPrompt } = useSiteAssist();
  const [now, setNow] = useState(() => Date.now());
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [resumedSlugs, setResumedSlugs] = useState<Record<string, boolean>>({});

  const rawSystems = data?.systems ?? [];
  const nextDeadline = nextEngramPauseDeadline(
    rawSystems.map((system) => ({
      cooldownUntil: system.sleep_cooldown_until ?? null,
      parkSignature: null,
      consecutiveParks: 0,
    })),
    now,
  );

  useEffect(() => {
    if (nextDeadline === null) return;
    const delay = Math.max(0, nextDeadline - Date.now()) + 250;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);

  const affected = rawSystems
    .map((system) => {
      const effectiveSystem = resumedSlugs[system.slug]
        ? { ...system, sleep_cooldown_until: null }
        : system;
      return classifySpace(effectiveSystem, now);
    })
    .filter((entry): entry is ClassifiedSpace => entry !== null)
    .sort((a, b) => b.sortKey.localeCompare(a.sortKey));

  if (affected.length === 0) return null;

  const singlePaused = affected.length === 1 && affected[0]!.paused ? affected[0]! : null;

  async function handleResume(entry: ClassifiedSpace) {
    const key = `resume:${entry.system.slug}`;
    setBusyKey(key);
    try {
      await resumeEngramMemorySpace(gateway, entry.system.slug);
      setResumedSlugs((prev) => ({ ...prev, [entry.system.slug]: true }));
      toast.success(`Resumed ${entry.name}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not resume memory sleep");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRunNow(entry: ClassifiedSpace) {
    const key = `run:${entry.system.slug}`;
    setBusyKey(key);
    try {
      await triggerEngram(gateway, entry.system.slug);
      toast.success(
        entry.permanentDisabled
          ? `Re-enabled and queued sleep for ${entry.name}`
          : `Queued sleep for ${entry.name}`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not start memory sleep");
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <DashboardAlertCard
      tone="warning"
      icon={AlertTriangle}
      label="Memory sleep"
      ariaLabel="Memory sleep errors"
      title="Memory sleep needs attention"
      description={formatCardDescription(affected)}
      actions={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="hidden h-8 px-3 text-xs md:inline-flex"
            onClick={() =>
              openWithPrompt(buildMemorySleepRepairPrompt(affected), { mode: "send" })
            }
          >
            <MessageCircleQuestion aria-hidden className="h-3.5 w-3.5" />
            Fix with assistant
          </Button>
          {singlePaused ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={busyKey !== null}
              onClick={() => void handleResume(singlePaused)}
            >
              <RotateCcw aria-hidden className="h-3.5 w-3.5" />
              {busyKey === `resume:${singlePaused.system.slug}` ? "Resuming…" : "Resume"}
            </Button>
          ) : null}
          {/* A popover rather than an expanding section: the card sits in the
              status row's grid, where growing would stretch the whole row. */}
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="h-8 px-3 text-xs">
                {`Show ${affected.length} affected ${affected.length === 1 ? "space" : "spaces"}`}
                <ChevronDown aria-hidden className="h-3.5 w-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-[24rem] max-w-[calc(100vw-2rem)] p-0">
              <div className="divide-y divide-border">
                {affected.map((entry) => (
                  <div key={entry.system.slug} className="px-[14px] py-3">
                    <Link
                      to={`/manage/memories/${encodeURIComponent(entry.system.slug)}`}
                      className="group flex items-center gap-3 rounded-md transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="break-words text-sm font-medium text-foreground">
                          {entry.name}
                        </div>
                        <div className="mt-0.5 break-words text-xs text-muted-foreground">
                          {formatRowReason(entry)}
                        </div>
                        <div className="mt-1 text-xs font-medium text-foreground/80">
                          {formatRowGuidance(entry)}
                        </div>
                      </div>
                      <ChevronRight
                        aria-hidden
                        className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none"
                      />
                    </Link>
                    {entry.paused || entry.permanentDisabled || entry.system.sleep_enabled !== false ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        {entry.paused ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2.5 text-xs"
                            disabled={busyKey !== null}
                            onClick={() => void handleResume(entry)}
                          >
                            <RotateCcw aria-hidden className="h-3 w-3" />
                            {busyKey === `resume:${entry.system.slug}` ? "Resuming…" : "Resume"}
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 px-2.5 text-xs"
                          disabled={busyKey !== null || entry.paused}
                          onClick={() => void handleRunNow(entry)}
                        >
                          <Play aria-hidden className="h-3 w-3" />
                          {busyKey === `run:${entry.system.slug}`
                            ? "Starting…"
                            : entry.permanentDisabled
                              ? "Re-enable & run"
                              : "Run now"}
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </PopoverContent>
          </Popover>
        </>
      }
    />
  );
}

export default MemorySleepFaults;
