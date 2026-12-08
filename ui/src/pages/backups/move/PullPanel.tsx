// "Pull from another Arc" on the Restore tab: paste the code from the old
// instance, see what is coming, confirm, and watch the parts arrive. The
// panel reports its half to lane 5's restore reducer (`pull/*`); once the parts
// are here the import's own phases are the tab's. Mounted by `move-mount.tsx`,
// which draws the section's heading.

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import {
  BackupRpcError,
  describeBackupError,
  useBackupApi,
  type MoveRefusal,
} from "@/gateway/backupApi";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import {
  MOVE_REFUSAL_WORDS,
  PREVIEW_BLOCKER_WORDS,
  describeMoveRefusal,
} from "@/gateway/backupWords";
import { formatDecimalBytes } from "@/lib/bytes";
import type { PullMountProps } from "../move-mount";
import { BuiltInsReplaced, FreshFindings, OrphanAgentItems } from "../restore/PreviewLists";
import { looksLikeMoveCode, pullProgress } from "./move-view";

const STATUS_POLL_MS = 2000;

/** Pull states the old instance can still change: the panel keeps asking. */
const OPEN_PULL_STATES = new Set([
  "claiming",
  "awaitingConfirmation",
  "waitingForParts",
  "pulling",
]);

export default function PullPanel({ state, dispatch, confirm, cancel, askReauth }: PullMountProps) {
  const api = useBackupApi();
  const [code, setCode] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const pull = state.source === "pull" ? state.pull : null;
  const importId = state.importId;
  // A pull opened by its link (`?import=`) or after a reload: the import says
  // it is a pull, and only the pull's own status says where it is.
  const reopened = state.source === "pull" && !pull && importId !== null;

  // The pull's own progress, while the old instance can still change it.
  const open = Boolean(importId && (reopened || (pull && OPEN_PULL_STATES.has(pull.state))));
  const pollGenRef = useRef(0);
  const pollPullStatus = useCallback(() => {
    if (!importId) return;
    const gen = pollGenRef.current;
    void api.pullStatus({ importId }).then(
      (status) => {
        if (pollGenRef.current === gen) dispatch({ type: "pull/status", status });
      },
      () => undefined,
    );
  }, [api, dispatch, importId]);

  useEffect(() => {
    pollGenRef.current += 1;
    if (!open || !importId) return;
    pollPullStatus();
    return () => {
      pollGenRef.current += 1;
    };
  }, [importId, open, pollPullStatus]);

  useVisiblePolling(pollPullStatus, open && Boolean(importId), STATUS_POLL_MS);

  const startPull = useCallback(async () => {
    const pasted = code.trim();
    if (!looksLikeMoveCode(pasted)) {
      setInputError(MOVE_REFUSAL_WORDS.invalid_code);
      return;
    }
    setInputError(null);
    const reauth = await askReauth({
      title: "Pull from another Arc",
      description: "The backup comes straight from the old instance into this one.",
      confirmLabel: "Pull",
    });
    if (!reauth) return;
    dispatch({ type: "pull/checking" });
    try {
      const started = await api.startPull({ code: pasted, reauth });
      dispatch({
        type: "pull/started",
        importId: started.importId,
        summary: started.summary,
        encrypted: started.encrypted,
        sourceHost: started.sourceHost,
      });
    } catch (err) {
      if (
        err instanceof BackupRpcError &&
        Object.prototype.hasOwnProperty.call(MOVE_REFUSAL_WORDS, err.code)
      ) {
        dispatch({
          type: "pull/refused",
          refusal: err.code as MoveRefusal,
          detail: err.refusalDetail,
        });
        return;
      }
      // Not a refusal of the code (the re-check, or the runtime): back to the paste field, saying why.
      dispatch({ type: "reset" });
      setInputError(describeBackupError(err));
    }
  }, [api, askReauth, code, dispatch]);

  const run = useCallback(async (action: () => Promise<void>) => {
    setWorking(true);
    try {
      await action();
    } finally {
      setWorking(false);
    }
  }, []);

  // Reopened: nothing to show until the pull's status is in.
  if (reopened) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Finding where the pull is…
      </p>
    );
  }

  // Nothing pulled yet: the paste field.
  if (!pull) {
    return (
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void startPull();
        }}
      >
        <label htmlFor="pull-code" className="text-xs text-muted-foreground">
          Move code
        </label>
        <Textarea
          id="pull-code"
          value={code}
          onChange={(event) => {
            setCode(event.target.value);
            setInputError(null);
          }}
          placeholder="player-one-move-1.…"
          rows={2}
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-xs"
          aria-invalid={inputError ? true : undefined}
          aria-describedby={inputError ? "pull-code-error" : undefined}
        />
        {inputError ? (
          <p id="pull-code-error" role="alert" className="text-sm text-destructive">
            {inputError}
          </p>
        ) : null}
        <Button type="submit" disabled={code.trim().length === 0}>
          <Download className="h-4 w-4" aria-hidden="true" />
          Pull
        </Button>
      </form>
    );
  }

  // Claiming the code with the old instance.
  if (state.phase === "pullChecking") {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Checking the code with the old instance…
      </p>
    );
  }

  // Refused, in the words the backup skills use too.
  if (pull.refusal) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          {describeMoveRefusal(pull.refusal, pull.refusalDetail)}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void run(cancel)}
          disabled={working}
        >
          Try another code
        </Button>
      </div>
    );
  }

  // The passphrase is asked by the tab above; nothing moves until it checks out.
  if (state.phase === "passphraseNeeded") {
    return (
      <p className="text-sm text-muted-foreground">
        Enter the backup's passphrase to see what is coming.
      </p>
    );
  }

  // Claimed, and nothing moves until the operator confirms. A reopened pull
  // knows its summary and host from the import's status, not from the claim.
  const summary = pull.summary ?? state.server?.preview?.summary ?? null;
  if (state.phase === "pullSummary" && summary) {
    // Fails closed: until the runtime's checks have answered (version, space,
    // fresh, passphrase), there is nothing to start, whatever the summary says.
    const preview = state.server?.preview ?? null;
    const blockers = preview?.blockers ?? [];
    const sourceHost = pull.sourceHost ?? state.server?.sourceHost ?? null;
    return (
      <div className="space-y-3">
        {/* The code's own origin, where the parts come from; the summary's label is only what the old instance calls itself. */}
        <p className="text-sm">
          {sourceHost ? `From ${sourceHost} · ` : ""}Player One{" "}
          {summary.sourceRuntimeVersion} · {formatDecimalBytes(summary.restoredBytes)} once restored
          {pull.encrypted || summary.encrypted ? " · encrypted" : ""}
          {summary.hasInstanceEntity ? " · the whole instance" : ""}
        </p>
        {!preview ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Checking that this instance can take this backup… Nothing can start until the checks have answered.
          </p>
        ) : blockers.length > 0 ? (
          <div className="space-y-2">
            <ul className="space-y-1" aria-label="What stops this restore">
              {blockers.map((blocker) => (
                <li key={blocker.code} className="text-sm text-destructive">
                  {PREVIEW_BLOCKER_WORDS[blocker.code] ?? blocker.code}
                </li>
              ))}
            </ul>
            {blockers.some((blocker) => blocker.code === "not_fresh") ? (
              <FreshFindings fresh={state.server?.preview?.fresh ?? null} />
            ) : null}
          </div>
        ) : (
          <>
            <BuiltInsReplaced replaces={state.server?.preview?.replacesBuiltIns} />
            <OrphanAgentItems counts={state.server?.preview?.orphanAgentCounts} />
            <p className="text-xs text-muted-foreground">
              Nothing moves until you start. The old instance sends each part once; after that it may
              delete it.
            </p>
          </>
        )}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            onClick={() => void run(confirm)}
            disabled={working || !preview || blockers.length > 0}
          >
            {working ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="h-4 w-4" aria-hidden="true" />
            )}
            Start pulling
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void run(cancel)}
            disabled={working}
          >
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  // The parts are moving.
  if (pull.state === "waitingForParts" || pull.state === "pulling" || state.phase === "pulling") {
    const progress = pullProgress(pull.parts);
    return (
      <div className="space-y-2" data-assist-surface="Backups › Restore › Pull">
        <p className="text-sm" role="status" aria-live="polite">
          {progress.line}
        </p>
        <Progress
          value={progress.percent}
          aria-label="Backup pulled"
          aria-valuenow={progress.percent}
          aria-valuetext={`${progress.percent}% pulled`}
          className="h-2"
        />
        <p className="text-xs text-muted-foreground">
          This carries on by itself, after a break or a restart of either instance, so you can close
          this page.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void run(cancel)}
          disabled={working}
        >
          Cancel
        </Button>
      </div>
    );
  }

  // Every part is here: the import's own phases take over on the tab.
  if (pull.state === "pulled") {
    const progress = pullProgress(pull.parts);
    return (
      <p className="text-sm text-muted-foreground">
        Pulled: {progress.total} {progress.total === 1 ? "part" : "parts"},{" "}
        {formatDecimalBytes(progress.bytesDone)} downloaded.
      </p>
    );
  }

  if (pull.state === "failed") {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          The pull stopped. Ask for a new code on the old instance, or restore from files instead.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void run(cancel)}
          disabled={working}
        >
          Start over
        </Button>
      </div>
    );
  }

  return null;
}
