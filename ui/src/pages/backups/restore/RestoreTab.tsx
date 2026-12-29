import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AlertTriangle, CheckCircle2, Circle, Loader2, Lock, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { defineAssist } from "@/site-assist/schema";
import { formatDecimalBytes } from "@/lib/bytes";
import { safeAppPath } from "@/lib/safe-app-path";
import {
  CHAT_CHOICE_RESTORE_WORDS,
  GO_LIVE_RESTART_WORDS,
  HELD_ITEM_WORDS,
  UNENCRYPTED_BACKUP_WORDS,
  UNRESTORABLE_BACKUP_WORDS,
  describeBackupError,
  describeHeldItem,
  describeMoveRefusal,
  describeRestoreAccessStore,
  formatGoLiveFailure,
  goLiveRestarts,
  type FinishChecklistItem,
  type HeldItem,
  type ImportPreviewSummary,
  type ImportStatusResponse,
  type ManifestSummaryV7,
} from "@/gateway/backupApi";
import ImportsPanel from "../ImportsPanel";
import { MOVE_PANELS_WIRED, PullMount } from "../move-mount";
import { useReauthCheck } from "../ReauthCheck";
import { CHOSEN_ITEMS_PATH } from "../sections";
import { DropZone } from "./DropZone";
import { ExistingProjectsLine } from "./ExistingProjectsLine";
import { BuiltInsReplaced, FreshFindings, ItemProblems, OrphanAgentItems } from "./PreviewLists";
import { StoppedRestoreChoice, StoppedRestoreWay } from "./StoppedRestoreWords";
import {
  announcement,
  countedEntities,
  describeFreshFindings,
  describeReplacedBuiltIns,
  formatNotRestoredLines,
  holdAwaitingGoLive,
  passphraseAskedAgain,
  totalDroppedBytes,
  type RestoreIntent,
  type RestorePhase,
  type RestoreState,
} from "./restore-state";
import { useRestoreFlow } from "./useRestoreFlow";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

const STOPPED_RESTORE_TAIL =
  " If it stops at the same point again, don't delete the old Arc or the backup file, and write to support with the message above.";

const CHOSEN_ITEMS_BACKUP_TITLE = "This backup holds chosen items, not a whole Arc.";
const CONNECT_FIRST_FOR_CHOSEN = "To import chosen items from it, connect a provider first.";

const RESTORE_ASSIST_DEF = defineAssist({
  id: "backups-restore",
  title: "Restore",
  coverage: {
    level: "info",
    notes:
      "The operator presses every button (backup, move code, passphrase, restore, Go live) behind their password. " +
      "The assistant explains, reads the state with the read-only backup_status tool and links to the exact tab or import.",
  },
  summary:
    "Backups › Restore: pull a backup from another Arc by code, or drop the backup files here. A full backup " +
    "restores only into a new, empty instance, restarts Arc once and arrives paused until Go live; a backup " +
    "dropped on an instance in use goes to Import chosen items, the merge review.",
  skills: ["ui-backups"],
  prompts: [
    {
      id: "restore-stuck",
      label: "Why is my restore stuck?",
      prompt: "Check my latest restore and tell me what is holding it up and how to fix it.",
    },
    {
      id: "channels-silent",
      label: "Why are my channels silent?",
      prompt: "My bots and scheduled tasks are quiet after the restore. Why, and what do I do?",
    },
  ],
});

/** Phases in which the drop zone and the dropped files are what the operator works with. */
const FILE_PHASES: ReadonlySet<RestorePhase> = new Set([
  "idle",
  "draggingOver",
  "reading",
  "wrongFile",
  "duplicate",
  "missingPart",
  "twoBackups",
  "damagedPart",
  "uploading",
]);

const PULL_PHASES: ReadonlySet<RestorePhase> = new Set([
  "pullChecking",
  "pullRefused",
  "pullOwnCode",
  "pullUnreachable",
  "pullNoPublicAddress",
  "pullPartTooLarge",
  "pullSummary",
  "pulling",
]);

function SummaryCounts({ summary }: { summary: ManifestSummaryV7 }) {
  const rows = Object.entries(summary.counts).filter(([type, count]) => type !== "instance" && (count ?? 0) > 0);
  if (rows.length === 0) return null;
  return (
    <ul className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2" aria-label="In this backup">
      {rows.map(([type, count]) => (
        <li key={type}>{countedEntities(type, count ?? 0)}</li>
      ))}
      {summary.hasInstanceEntity ? <li>Settings, accounts, usage and history of the whole instance</li> : null}
    </ul>
  );
}

/** What a full restore brings that runs code or grants access, and what the old instance's backup left behind. */
function BringsAndLeftBehind({ preview }: { preview: ImportPreviewSummary }) {
  const brings = preview.brings ?? [];
  const leftBehind = preview.leftBehind ?? [];
  return (
    <>
      {brings.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">This restore brings</h3>
          <p className="text-xs text-muted-foreground">These run code or let others in. Check you expect each one.</p>
          <ul className="space-y-1.5" aria-label="This restore brings">
            {brings.map((store) => {
              const words = describeRestoreAccessStore(store);
              return (
                <li key={store.kind} className="text-sm">
                  <span>{words.title}</span>
                  <span className="block text-xs text-muted-foreground">{words.arrival}</span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {leftBehind.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Left behind at the old instance</h3>
          <p className="text-xs text-muted-foreground">
            The old instance had these, and Arc didn't know whether they were safe to move, so the backup left them out.
          </p>
          <ul className="list-inside list-disc text-xs text-muted-foreground" aria-label="Left behind at the old instance">
            {leftBehind.map((item) => (
              <li key={item} className="break-all">{item}</li>
            ))}
          </ul>
          {(preview.leftBehindCount ?? 0) > leftBehind.length ? (
            <p className="text-xs text-muted-foreground">
              And {((preview.leftBehindCount ?? 0) - leftBehind.length).toLocaleString()} more.
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** The held items, by kind: "2 channel accounts: telegram (default), …". */
function HeldItems({ items }: { items: readonly HeldItem[] }) {
  const groups = new Map<HeldItem["kind"], string[]>();
  for (const item of items) {
    groups.set(item.kind, [...(groups.get(item.kind) ?? []), describeHeldItem(item)]);
  }
  return (
    <ul className="space-y-1 text-sm" aria-label="Switched off until Go live">
      {[...groups].map(([kind, names]) => {
        const words = HELD_ITEM_WORDS[kind];
        const shown = names.slice(0, 3).join(", ");
        return (
          <li key={kind}>
            {names.length.toLocaleString()} {names.length === 1 ? words.one : words.many}: {shown}
            {names.length > 3 ? ", …" : ""}
          </li>
        );
      })}
    </ul>
  );
}

function StartOver({ onClick, label = "Start over" }: { onClick: () => void; label?: string }) {
  return (
    <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onClick}>
      <RotateCcw className="h-4 w-4" aria-hidden="true" />
      {label}
    </Button>
  );
}

/**
 * A restore message on the shared notice surface. What the caller passes (lines, buttons, lists) sits in a plain
 * block under the title, so it keeps its own flow: the notice's grid would stretch a lone button across the box.
 */
function RestoreNotice({ tone, title, children }: { tone: "warn" | "error" | "info"; title: string; children?: ReactNode }) {
  return (
    <Notice tone={tone === "error" ? "danger" : tone === "warn" ? "warning" : "info"} accent className="space-y-2">
      <NoticeTitle>{title}</NoticeTitle>
      {children ? <div className="space-y-2">{children}</div> : null}
    </Notice>
  );
}

function PassphrasePrompt({ state, onUnlock }: { state: RestoreState; onUnlock: (passphrase: string) => Promise<void> }) {
  const [value, setValue] = useState("");
  const inputId = useId();
  const errorId = useId();
  const checking = state.unlock.status === "checking";
  const wrong = state.unlock.status === "wrong";
  const error = wrong ? "That passphrase is wrong. Try again." : state.unlock.error;
  return (
    <form
      className="space-y-3 rounded-lg bg-card shadow-surface px-4 py-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (value) void onUnlock(value);
      }}
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <Lock className="h-4 w-4 text-brand-icon" aria-hidden="true" />
        This backup is encrypted
      </div>
      <p className="text-xs text-muted-foreground">
        {passphraseAskedAgain(state)
          ? "Enter its passphrase again to carry on. Arc keeps it only in memory, so a restart forgets it; the parts already here stay."
          : "Enter the passphrase it was made with. Arc checks it before any part is sent."}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-56 flex-1 space-y-1.5">
          <label htmlFor={inputId} className="text-xs font-medium">Passphrase</label>
          <Input
            id={inputId}
            type="password"
            autoComplete="off"
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
            aria-invalid={Boolean(error) || undefined}
            aria-describedby={error ? errorId : undefined}
          />
        </div>
        <Button type="submit" disabled={!value || checking}>
          {checking ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
          {checking ? "Checking…" : "Unlock"}
        </Button>
      </div>
      {error ? <p id={errorId} className="text-xs text-destructive">{error}</p> : null}
    </form>
  );
}

function blockerDetail(server: ImportStatusResponse | null, code: string): Record<string, unknown> | null {
  return server?.preview?.blockers.find((blocker) => blocker.code === code)?.detail ?? null;
}

function numberFrom(detail: Record<string, unknown> | null, key: string): number | null {
  const value = detail?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The Restore tab: Pull from another Arc first (lane 6's panel), Restore from
 * files second, then everything after the parts arrive, whichever way they
 * came. `intent="chosen"` is Import chosen items: the same arrival, then the
 * merge review, and never a full restore.
 */
export default function RestoreTab({
  intent,
  preAccount = false,
  fallbackImportId,
  onGoLiveDone,
  onRestoreFinishedChange,
}: {
  intent: RestoreIntent;
  /** Rendered inside OnboardingGate before any AI account exists; suppresses links to gated routes. */
  preAccount?: boolean;
  /** Pending post-restore import to open when the URL carries no `?import=` query param. */
  fallbackImportId?: string;
  /** Called once Go live succeeds so callers can refresh cached readiness state. */
  onGoLiveDone?: () => void;
  /** Reports whether the page is currently showing a finished restore (Restored, or waiting for Go live). */
  onRestoreFinishedChange?: (finished: boolean) => void;
}) {
  useAssistDefinition(RESTORE_ASSIST_DEF, "tab");
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [dismissedFallbackId, setDismissedFallbackId] = useState<string | null>(null);
  const urlImportId = searchParams.get("import");
  const activeFallbackId =
    preAccount && fallbackImportId && dismissedFallbackId !== fallbackImportId ? fallbackImportId : null;
  const openedImportId = urlImportId ?? activeFallbackId;
  const onImportId = useCallback(
    (importId: string | null) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (importId) next.set("import", importId);
          else next.delete("import");
          return next.toString() === current.toString() ? current : next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const flow = useRestoreFlow({ intent, importId: openedImportId, onImportId });
  const handleReset = useCallback(async () => {
    if (fallbackImportId) setDismissedFallbackId(fallbackImportId);
    await flow.reset();
  }, [fallbackImportId, flow]);
  const handleClose = useCallback(() => {
    if (fallbackImportId) setDismissedFallbackId(fallbackImportId);
    flow.close();
  }, [fallbackImportId, flow]);
  const { state, dispatch } = flow;
  const openChosenItems = useCallback(() => {
    if (preAccount) return;
    dispatch({ type: "merge/open" });
    const next = new URLSearchParams(searchParams);
    if (state.importId) next.set("import", state.importId);
    const query = next.toString();
    navigate(`${CHOSEN_ITEMS_PATH}${query ? `?${query}` : ""}`);
  }, [dispatch, navigate, preAccount, searchParams, state.importId]);
  const [passwordDialog, askReauth] = useReauthCheck();
  const [restoring, setRestoring] = useState(false);
  const phase = state.phase;
  const server = state.server;
  const isRestoreFinished =
    phase === "done" || (server?.status === "needs_attention" && holdAwaitingGoLive(state));
  useEffect(() => {
    onRestoreFinishedChange?.(isRestoreFinished);
  }, [isRestoreFinished, onRestoreFinishedChange]);
  const summary = server?.preview?.summary ?? state.pull?.summary ?? state.manifest?.summary ?? null;
  // Where the backup comes from: for a pull the host in the code, which the code proves, never the name the
  // archive gives itself; for dropped files, that name.
  const from =
    state.source === "pull" ? (server?.sourceHost ?? state.pull?.sourceHost ?? null) : (summary?.sourceInstanceLabel ?? null);

  const restoreEverything = async () => {
    const replacesBuiltIns = describeReplacedBuiltIns(server?.preview?.replacesBuiltIns).length > 0;
    const reauth = await askReauth({
      title: "Restore everything",
      description: replacesBuiltIns
        ? "Arc restores the backup into this instance, puts the backup's versions in place of the built-in items listed, and restarts once."
        : "Arc restores the backup into this instance and restarts once.",
      confirmLabel: "Restore",
    });
    if (!reauth) return;
    setRestoring(true);
    try {
      await flow.restoreEverything(reauth);
    } finally {
      setRestoring(false);
    }
  };

  const goLive = async () => {
    try {
      await flow.goLive();
      onGoLiveDone?.();
    } catch (err) {
      toast.error(describeBackupError(err));
    }
  };

  const showPull = intent === "restore" && MOVE_PANELS_WIRED && state.source !== "upload" && (FILE_PHASES.has(phase) || PULL_PHASES.has(phase) || state.source === "pull");
  // The pull's own part says why a code was refused, and offers another; a notice here would say it twice.
  const refusedInPull = showPull && Boolean(state.pull?.refusal);
  const showFiles =
    state.source !== "pull" &&
    (FILE_PHASES.has(phase) || ((phase === "passphraseNeeded" || phase === "wontFit") && state.parts.length > 0));

  return (
    <div className="space-y-6" data-assist-surface="Backups › Restore">
      {/* One polite region, present before any text lands in it. */}
      <div role="status" aria-live="polite" className="sr-only" data-testid="restore-live-region">
        {preAccount && phase === "merge"
          ? `${CHOSEN_ITEMS_BACKUP_TITLE} ${CONNECT_FIRST_FOR_CHOSEN}`
          : announcement(state)}
      </div>

      {phase === "passphraseNeeded" ? <PassphrasePrompt state={state} onUnlock={flow.unlock} /> : null}

      {showPull ? (
        <section aria-labelledby="restore-pull-heading" className="space-y-3">
          <div>
            <h2 id="restore-pull-heading" className="text-lg font-semibold">Pull from another Arc</h2>
            <p className="text-xs text-muted-foreground">
              Paste the code from Move to another Arc on the old instance. The backup comes straight across; nothing goes through this computer.
            </p>
          </div>
          <PullMount
            state={state}
            dispatch={dispatch}
            unlock={flow.unlock}
            confirm={flow.confirmPull}
            cancel={handleReset}
            askReauth={askReauth}
          />
        </section>
      ) : null}

      {showFiles ? (
        <section aria-labelledby="restore-files-heading" className="space-y-3">
          <div>
            <h2 id="restore-files-heading" className="text-lg font-semibold">
              {intent === "chosen" ? "Choose a backup to import from" : showPull ? "Or restore from files" : "Restore from files"}
            </h2>
            <p className="text-xs text-muted-foreground">
              {intent === "chosen"
                ? "Drop a backup, full or selective. You pick what comes in; this instance's own settings stay as they are."
                : "Drop the single file you downloaded with Download as one file, or the parts. A full backup restores into a new, empty instance; any other backup goes to Import chosen items."}
            </p>
          </div>
          <DropZone
            state={state}
            onFiles={(files) => void flow.addFiles(files)}
            onDrag={(over) => dispatch({ type: "drag", over })}
            onPause={flow.pause}
            onResume={flow.resume}
            onCancel={() => void handleReset()}
            onKeepBackup={(exportId) => dispatch({ type: "files/keepBackup", exportId })}
          />
        </section>
      ) : null}

      {phase === "wontFit" ? (
        <RestoreNotice tone="error" title="This backup won't fit on this instance">
          {(() => {
            const detail = blockerDetail(server, "wont_fit");
            const needed = numberFrom(detail, "neededBytes") ?? (state.parts.length > 0 ? totalDroppedBytes(state) : summary?.restoredBytes ?? null);
            const free = numberFrom(detail, "freeBytes") ?? state.freeBytes;
            return (
              <p className="text-muted-foreground">
                {needed !== null && free !== null
                  ? `It needs about ${formatDecimalBytes(needed)}; this instance has ${formatDecimalBytes(free)} free. `
                  : ""}
                Free up space, or ask your provider for more storage, then try again.
              </p>
            );
          })()}
          <StartOver onClick={() => void handleReset()} />
        </RestoreNotice>
      ) : null}

      {phase === "tooNew" && !refusedInPull ? (
        <RestoreNotice tone="error" title="This backup is from a newer version of Arc">
          <p className="text-muted-foreground">Update this instance first, then restore it.</p>
          <StartOver onClick={() => void handleReset()} />
        </RestoreNotice>
      ) : null}

      {phase === "tooOld" ? (
        <RestoreNotice tone="error" title="This backup is too old for this version of Arc">
          <p className="text-muted-foreground">
            {preAccount
              ? "Its instance settings need a migration this version no longer has."
              : "Its instance settings need a migration this version no longer has. Import chosen items can still bring its chats, agents and other items."}
          </p>
          {preAccount ? <p className="text-muted-foreground">{CONNECT_FIRST_FOR_CHOSEN}</p> : null}
          <div className="flex flex-wrap gap-2">
            {!preAccount ? (
              <Button type="button" size="sm" onClick={openChosenItems}>Import chosen items</Button>
            ) : null}
            <StartOver onClick={() => void handleReset()} />
          </div>
        </RestoreNotice>
      ) : null}

      {phase === "instanceInUse" ? (
        <RestoreNotice tone="warn" title="A full restore needs a new, empty instance">
          {describeFreshFindings(server?.preview?.fresh ?? null).length > 0 ? (
            <FreshFindings fresh={server?.preview?.fresh ?? null} />
          ) : (
            <p className="text-muted-foreground">This one is already in use.</p>
          )}
          <p className="text-muted-foreground">
            {preAccount ? CONNECT_FIRST_FOR_CHOSEN : "You can still import chosen items from the backup into it."}
          </p>
          <div className="flex flex-wrap gap-2">
            {!preAccount ? (
              <Button type="button" size="sm" onClick={openChosenItems}>Import chosen items</Button>
            ) : null}
            <StartOver onClick={() => void handleReset()} />
          </div>
        </RestoreNotice>
      ) : null}

      {phase === "unrestorable" ? (
        <RestoreNotice tone="error" title="This backup can't be restored whole">
          <p className="text-muted-foreground">
            {preAccount
              ? UNRESTORABLE_BACKUP_WORDS
              : `${UNRESTORABLE_BACKUP_WORDS} Import chosen items can still bring its chats, agents and other items.`}
          </p>
          {preAccount ? <p className="text-muted-foreground">{CONNECT_FIRST_FOR_CHOSEN}</p> : null}
          <div className="flex flex-wrap gap-2">
            {!preAccount ? (
              <Button type="button" size="sm" onClick={openChosenItems}>Import chosen items</Button>
            ) : null}
            <StartOver onClick={() => void handleReset()} />
          </div>
        </RestoreNotice>
      ) : null}

      {phase === "checking" ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Checking the backup…
        </div>
      ) : null}

      {phase === "checkFailed" ? (
        <RestoreNotice tone="error" title="The backup couldn't be checked">
          <p className="break-words text-muted-foreground">{server?.error}</p>
          <p className="text-muted-foreground">
            Every part is still here, so you can check it again. If it stops for the same reason, start over with a new copy of the backup.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" onClick={() => void flow.checkAgain()}>Check again</Button>
            <StartOver onClick={() => void handleReset()} />
          </div>
        </RestoreNotice>
      ) : null}

      {phase === "preview" && summary ? (
        <section aria-labelledby="restore-preview-heading" className="space-y-4 rounded-lg bg-card shadow-surface px-4 py-4">
          <div>
            <h2 id="restore-preview-heading" className="text-lg font-semibold">Ready to restore</h2>
            <p className="text-xs text-muted-foreground">
              {from ? `From ${from} · ` : ""}Arc {summary.sourceRuntimeVersion} · {formatDecimalBytes(summary.restoredBytes)} once restored
              {summary.encrypted ? " · encrypted" : ""}
              {summary.includesSecrets ? " · with secrets" : " · without secrets"}
            </p>
          </div>
          {!summary.encrypted ? (
            <RestoreNotice tone="warn" title="Not encrypted">
              <p className="text-muted-foreground">{UNENCRYPTED_BACKUP_WORDS}</p>
            </RestoreNotice>
          ) : null}
          <SummaryCounts summary={summary} />
          {server?.preview ? <ItemProblems preview={server.preview} /> : null}
          {server?.preview ? <BringsAndLeftBehind preview={server.preview} /> : null}
          <BuiltInsReplaced replaces={server?.preview?.replacesBuiltIns} />
          <OrphanAgentItems counts={server?.preview?.orphanAgentCounts} />
          {(summary.counts.chat ?? 0) > 0 ? <p className="text-sm">{CHAT_CHOICE_RESTORE_WORDS}</p> : null}
          <p className="text-xs text-muted-foreground">
            Arc restarts once. Channels, scheduled tasks, flow triggers, webhooks, phone lines, hooks, plugins and hosted apps arrive switched off until you press Go live.
          </p>
          {summary.includesSecrets ? (
            <Notice tone="warning" accent>
              <AlertTriangle aria-hidden="true" />
              <NoticeText>
                If the old Arc is still running, stop it before you restore. Two running Arcs with the same accounts can sign each other out.
              </NoticeText>
            </Notice>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={() => void restoreEverything()} disabled={restoring}>
              {restoring ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              Restore everything
            </Button>
            <StartOver onClick={() => void handleReset()} label="Cancel" />
          </div>
        </section>
      ) : null}

      {phase === "merge" ? (
        preAccount ? (
          <RestoreNotice tone="warn" title={CHOSEN_ITEMS_BACKUP_TITLE}>
            <p className="text-muted-foreground">{CONNECT_FIRST_FOR_CHOSEN}</p>
            <StartOver onClick={() => void handleReset()} />
          </RestoreNotice>
        ) : server?.preview && state.importId ? (
          <ImportsPanel importId={state.importId} preview={server.preview} askReauth={askReauth} onApplied={flow.refreshStatus} />
        ) : null
      ) : null}

      {phase === "restoring" ? (
        <section aria-labelledby="restore-running-heading" className="space-y-3">
          <h2 id="restore-running-heading" className="text-lg font-semibold">Restoring</h2>
          {(() => {
            const progress = server?.progress ?? { entitiesDone: 0, entitiesTotal: 0 };
            const percent = progress.entitiesTotal > 0 ? Math.round((progress.entitiesDone / progress.entitiesTotal) * 100) : 0;
            return (
              <>
                <Progress value={percent} aria-label="Restore progress" aria-valuenow={percent} aria-valuetext={`${progress.entitiesDone} of ${progress.entitiesTotal} items`} className="h-2" />
                <p className="text-xs text-muted-foreground">
                  {progress.entitiesDone.toLocaleString()} of {progress.entitiesTotal.toLocaleString()} items. You can close this page; the restore carries on.
                </p>
              </>
            );
          })()}
        </section>
      ) : null}

      {phase === "restarting" ? (
        <RestoreNotice tone="info" title="Arc is restarting">
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Arc restarts once to put the restored settings in place. This page reconnects by itself.
          </p>
        </RestoreNotice>
      ) : null}

      {phase === "done" ? (
        <DoneView
          state={state}
          preAccount={preAccount}
          onGoLive={() => void goLive()}
          onStartOver={() => void handleReset()}
        />
      ) : null}

      {phase === "failed" ? (
        <RestoreNotice tone="error" title="The restore stopped">
          <p className="text-muted-foreground">
            {state.error ??
              server?.error ??
              (state.pull?.refusal ? describeMoveRefusal(state.pull.refusal, state.pull.refusalDetail) : "Something went wrong.")}
          </p>
          {server?.stoppedRestoreLeft && holdAwaitingGoLive(state) ? (
            // Before the Go live panel: whoever goes live here and then starts on a new Arc has two running at once.
            <StoppedRestoreChoice
              left={server.stoppedRestoreLeft}
              pulled={state.source === "pull"}
              encrypted={summary?.encrypted === true}
            />
          ) : null}
          {server?.status === "needs_attention" && server.hold && server.hold.items.length > 0 ? (
            // What did come across stays switched off until Go live, which
            // only this button releases: starting over waits for it.
            <HoldPanel state={state} onGoLive={() => void goLive()} />
          ) : null}
          {server && server.stoppedRestoreLeft !== "items" ? (
            // Listed only once the projects came across: until their pools are chosen, only a pool picked for a chat serves it.
            // Left out where only the items were saved: the backup goes to a new Arc, and here its pools are missing.
            <PoolsToChoose
              items={server.checklist.filter((item) => item.kind === "chooseAccountPools")}
              canRestoreAgain={!server.stoppedRestoreLeft}
              preAccount={preAccount}
            />
          ) : null}
          {holdAwaitingGoLive(state) ? null : server?.stoppedRestoreLeft || server?.tryAgainInChat ? (
            <>
              {server.stoppedRestoreLeft ? (
                <StoppedRestoreWay
                  left={server.stoppedRestoreLeft}
                  pulled={state.source === "pull"}
                  encrypted={summary?.encrypted === true}
                  live={state.goLive.status === "done" || Boolean(server.hold?.releasedAt)}
                />
              ) : (
                <p className="text-muted-foreground">
                  {`To try again, ask in the chat that started this restore.${STOPPED_RESTORE_TAIL}`}
                </p>
              )}
              {/* The import stays in the page's address, so a reload brings it back: this is the way to the ordinary page. */}
              <Button type="button" variant="outline" size="sm" className="h-8" onClick={handleClose}>
                Close
              </Button>
            </>
          ) : (
            <>
              {/* A restore reads each part once and deletes it, so there is nothing
                  to retry from: the backup has to come in again. */}
              <p className="text-muted-foreground">
                {`${
                  state.source === "pull"
                    ? "Start over and pull the backup again with a new code from the old instance."
                    : "Start over and upload the backup again."
                }${STOPPED_RESTORE_TAIL}`}
              </p>
              <StartOver onClick={() => void handleReset()} />
            </>
          )}
        </RestoreNotice>
      ) : null}

      {passwordDialog}
    </div>
  );
}

/**
 * What a restore holds until Go live, and the button that releases it; once
 * released, what Go live could not switch on. Shown on the Done screen and on
 * a restore that finished with steps to look at.
 */
function HoldPanel({ state, onGoLive }: { state: RestoreState; onGoLive: () => void }) {
  const hold = state.server?.hold ?? null;
  const released = state.goLive.status === "done" || Boolean(hold?.releasedAt);
  const heldCount = hold?.items.length ?? 0;
  const failed = state.goLive.failed.length > 0 ? state.goLive.failed : (hold?.failed ?? []);
  if (!hold || heldCount === 0) return null;
  if (released) {
    return (
      <div className="space-y-2">
        {failed.length > 0 ? (
          <div className="space-y-1">
            <p className="text-sm font-medium">
              Live, but not everything could be switched on. Switch these on by hand:
            </p>
            <ul className="list-inside list-disc text-sm text-muted-foreground" aria-label="Could not be switched on">
              {failed.map((item, index) => (
                <li key={`${index}-${item}`} className="break-words">{formatGoLiveFailure(item)}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            Live: everything that was on at the old instance is switched back on here.
          </p>
        )}
        {state.goLive.restarting ? (
          <RestoreNotice tone="info" title="Arc is restarting">
            <p className="flex items-center gap-2 text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Arc restarts once so the restored plugins and hooks load. This page reconnects by itself.
            </p>
          </RestoreNotice>
        ) : null}
      </div>
    );
  }
  return (
    <Notice tone="warning" accent className="gap-y-3">
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>
        {heldCount.toLocaleString()} {heldCount === 1 ? "item is" : "items are"} switched off until you go live
      </NoticeTitle>
      <HeldItems items={hold.items} />
      <NoticeText>
        If the old Arc is still running, stop it before you press Go live. Two Arcs on one Telegram bot, Discord bot, WhatsApp session or mailbox fight over it, and an account can be signed out of one of them.
      </NoticeText>
      {goLiveRestarts(hold.items) ? <NoticeText>{GO_LIVE_RESTART_WORDS}</NoticeText> : null}
      <Button type="button" className="justify-self-start" onClick={onGoLive} disabled={state.goLive.status === "working"}>
        {state.goLive.status === "working" ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
        Go live
      </Button>
    </Notice>
  );
}

/** True when a safe app path points back to the standalone Restore route itself. */
function isPreAccountLinkTarget(target: string): boolean {
  const pathname = target.split(/[?#]/, 1)[0] ?? "";
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return normalized === "/admin/backups/restore";
}

/** A finish step's words, linked when its link is one of the app's own paths (`safeAppPath`), else plain. */
function ChecklistLabel({
  label,
  link,
  preAccount = false,
}: {
  label: string;
  link: string | null;
  preAccount?: boolean;
}) {
  const target = safeAppPath(link);
  const allowLink = target !== null && (!preAccount || isPreAccountLinkTarget(target));
  return allowLink && target ? (
    <Link to={target} className="text-primary hover:underline">
      {label}
    </Link>
  ) : (
    <>{label}</>
  );
}

/** What the restore could not finish, one line each. */
function FinishChecklist({
  items,
  preAccount = false,
}: {
  items: readonly FinishChecklistItem[];
  preAccount?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">Finish setting up</h3>
      <ul className="space-y-2">
        {items.map((item, index) => (
          <li key={`${item.kind}-${index}`} className="flex items-start gap-2 text-sm">
            {item.done ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
            ) : (
              <Circle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="min-w-0">
              <span className={item.done ? "text-muted-foreground line-through" : ""}>
                <ChecklistLabel label={item.label} link={item.link} preAccount={preAccount} />
              </span>
              <span className="sr-only">{item.done ? " (done)" : " (to do)"}</span>
              {item.detail ? <span className="block text-xs text-muted-foreground">{item.detail}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The projects whose pools must be chosen, on a restore that stopped. The backup's account pools come with its last
 * part, so here they may be missing, and choosing Default Pool because it is the only one listed makes its accounts pay.
 */
function PoolsToChoose({
  items,
  canRestoreAgain,
  preAccount = false,
}: {
  items: readonly FinishChecklistItem[];
  canRestoreAgain: boolean;
  preAccount?: boolean;
}) {
  if (items.length === 0) return null;
  return (
    <>
      <p className="text-muted-foreground">
        The backup's account pools may not be on this Arc yet.
        {canRestoreAgain ? " If you restore the backup again, choose the pools after that restore has finished." : null}
      </p>
      <FinishChecklist items={items} preAccount={preAccount} />
    </>
  );
}

function DoneView({
  state,
  preAccount = false,
  onGoLive,
  onStartOver,
}: {
  state: RestoreState;
  preAccount?: boolean;
  onGoLive: () => void;
  onStartOver: () => void;
}) {
  const server = state.server;
  const summary = server?.preview?.summary ?? null;
  const progress = server?.progress;
  const checklist = server?.checklist ?? [];
  const inBackup = summary
    ? Object.entries(summary.counts)
        .filter(([type]) => type !== "instance")
        .reduce((sum, [, count]) => sum + (count ?? 0), 0)
    : null;
  // Records saved before `notRestored` existed counted the `instance` part in
  // `progress.entitiesDone` while `inBackup` excludes it; show no pair where
  // the restored count cannot be known cleanly. Only a real full restore sets
  // `hold` or `notRestored`; a chosen-items merge of a full backup sets neither
  // even when reopened at `/admin/backups/restore?import=…`.
  const isFullRestore = Boolean(server?.notRestored !== undefined || server?.hold);
  const showCounts = progress !== undefined && (!isFullRestore || server?.notRestored !== undefined);
  const restoredLine = showCounts
    ? `${progress.entitiesDone.toLocaleString()} ${progress.entitiesDone === 1 ? "item" : "items"} restored${inBackup !== null ? ` of ${inBackup.toLocaleString()} in the backup.` : "."}`
    : "The backup is restored.";
  const notRestoredLines = formatNotRestoredLines(server?.notRestored);

  return (
    <section aria-labelledby="restore-done-heading" className="space-y-5">
      <div className="flex items-start gap-3">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
        <div>
          <h2 id="restore-done-heading" className="text-lg font-semibold">Restored</h2>
          <p className="text-sm text-muted-foreground">{restoredLine}</p>
          {notRestoredLines.map((line, index) => (
            <p key={index} className="text-sm text-muted-foreground">{line}</p>
          ))}
        </div>
      </div>
      {summary ? <SummaryCounts summary={summary} /> : null}
      {server?.existingProjects?.length ? (
        <ExistingProjectsLine projects={server.existingProjects} preAccount={preAccount} />
      ) : null}

      <HoldPanel state={state} onGoLive={onGoLive} />

      <FinishChecklist items={checklist} preAccount={preAccount} />

      <StartOver onClick={onStartOver} label="Restore another backup" />
    </section>
  );
}
