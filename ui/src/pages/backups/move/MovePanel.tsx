// "Move to another Player One" on the Backup tab: prepare a backup of the whole
// instance, ask for the password again, and show a one-time code to paste on
// the new instance; then the move from this side, part by part, with Revoke.
// Mounted by lane 5's `move-mount.tsx`, which draws the section's heading.

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Copy, Loader2, RefreshCw, Send, XCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import {
  describeBackupError,
  useBackupApi,
  type MoveAvailabilityResponse,
  type MovePartStatus,
  type MoveStatusResponse,
} from "@/gateway/backupApi";
import { formatDecimalBytes } from "@/lib/bytes";
import { FULL_BACKUP_SELECTION, fullBackupFlags } from "../full-backup";
import type { MoveMountProps } from "../move-mount";
import { PreparingLine } from "../PreparingLine";
import { MOVE_PART_WORDS, formatClock, moveHeadline, moveIsLive } from "./move-view";

const STATUS_POLL_MS = 2000;

/** The code is shown once, when it is made; a move found again after a reload has none to show. */
type Issued = { exportId: string; code: string | null; expiresAt: string | null };

function PartRow({ part }: { part: MovePartStatus }) {
  return (
    <li className="flex items-center gap-3 text-sm">
      {part.state === "confirmed" ? (
        <CheckCircle2
          className="h-4 w-4 shrink-0 text-[hsl(var(--status-done))]"
          aria-hidden="true"
        />
      ) : part.state === "sending" ? (
        <Loader2
          className="h-4 w-4 shrink-0 animate-spin text-muted-foreground"
          aria-hidden="true"
        />
      ) : part.state === "failed" ? (
        <RefreshCw className="h-4 w-4 shrink-0 text-[hsl(var(--status-warn))]" aria-hidden="true" />
      ) : (
        <Send className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <span className="min-w-0 flex-1">Part {part.partNumber}</span>
      {part.bytes !== null ? (
        <span className="text-xs text-muted-foreground">{formatDecimalBytes(part.bytes)}</span>
      ) : null}
      <span className="w-24 text-right text-xs text-muted-foreground">
        {MOVE_PART_WORDS[part.state]}
      </span>
    </li>
  );
}

export default function MovePanel({
  includeSecrets,
  passphrase,
  passphraseProblem,
  estimate,
  askReauth,
}: MoveMountProps) {
  const api = useBackupApi();
  const [availability, setAvailability] = useState<MoveAvailabilityResponse | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  const [status, setStatus] = useState<MoveStatusResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.moveAvailability().then(
      (answer) => {
        if (alive) setAvailability(answer);
      },
      () => {
        if (alive) setAvailability({ available: false, refusal: null, maxPartBytes: 0 });
      },
    );
    // A move still going from before a reload: its status, without the code.
    api.listExports({ kind: "full", limit: 1 }).then(
      (page) => {
        const latest = page.items[0];
        if (!alive || !latest) return;
        api.moveStatus({ exportId: latest.exportId }).then(
          (found) => {
            if (!alive || !moveIsLive(found)) return;
            setIssued(
              (current) =>
                current ?? { exportId: latest.exportId, code: null, expiresAt: found.expiresAt },
            );
            setStatus((current) => current ?? found);
          },
          () => undefined,
        );
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [api]);

  const live = issued !== null && moveIsLive(status);
  useEffect(() => {
    if (!issued || !live) return;
    let alive = true;
    const tick = () =>
      api.moveStatus({ exportId: issued.exportId }).then(
        (next) => {
          if (alive) setStatus(next);
        },
        (err: unknown) => {
          if (alive) setError(describeBackupError(err));
        },
      );
    void tick();
    const timer = window.setInterval(() => void tick(), STATUS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [api, issued, live]);

  const getCode = useCallback(async () => {
    if (passphraseProblem) {
      toast.error(passphraseProblem);
      return;
    }
    const password = await askReauth({
      title: "Move to another Player One",
      description: includeSecrets
        ? "Player One prepares a backup of this whole instance, with every password, key and sign-in, and gives you a one-time code for the new instance. Enter your password to continue."
        : "Player One prepares a backup of this whole instance and gives you a one-time code for the new instance. Enter your password to continue.",
      confirmLabel: "Get code",
    });
    if (!password) return;
    setBusy(true);
    setError(null);
    try {
      const started = await api.startExport({
        scope: { kind: "instance" },
        selection: FULL_BACKUP_SELECTION,
        flags: fullBackupFlags(includeSecrets),
        ...(passphrase ? { passphrase } : {}),
        reauth: { password },
      });
      const code = await api.issueMove({ exportId: started.exportId, reauth: { password } });
      setStatus(null);
      setIssued({ exportId: code.exportId, code: code.code, expiresAt: code.expiresAt });
    } catch (err) {
      setError(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  }, [api, askReauth, includeSecrets, passphrase, passphraseProblem]);

  const copyCode = useCallback(async () => {
    if (!issued?.code) return;
    try {
      await navigator.clipboard.writeText(issued.code);
      toast.success("Code copied. Paste it on the new instance.");
    } catch {
      toast.error("Couldn't copy the code. Select it and copy it by hand.");
    }
  }, [issued]);

  const revoke = useCallback(async () => {
    if (!issued) return;
    setBusy(true);
    try {
      await api.revokeMove({ exportId: issued.exportId });
      setStatus(await api.moveStatus({ exportId: issued.exportId }));
    } catch (err) {
      toast.error(describeBackupError(err));
    } finally {
      setBusy(false);
    }
  }, [api, issued]);

  const startOver = useCallback(() => {
    setIssued(null);
    setStatus(null);
    setError(null);
  }, []);

  if (availability && !availability.available) {
    return (
      <div className="space-y-2">
        <Button type="button" disabled>
          <Send className="h-4 w-4" aria-hidden="true" />
          Get a move code
        </Button>
        <p className="text-xs text-muted-foreground">
          This instance has no public address, so another Player One can't pull from it. Download the
          backup instead.
        </p>
      </div>
    );
  }

  if (!issued) {
    const fits = estimate?.fits !== false;
    const reason = !fits
      ? "There isn't room to prepare the backup; see above."
      : (passphraseProblem ?? null);
    if (busy) {
      // Straight to the status the move then keeps reporting, never a busy button.
      return <PreparingLine />;
    }
    return (
      <div className="space-y-2">
        <Button
          type="button"
          onClick={() => void getCode()}
          disabled={!fits || Boolean(passphraseProblem)}
        >
          <Send className="h-4 w-4" aria-hidden="true" />
          Get a move code
        </Button>
        {reason ? <p className="text-xs text-muted-foreground">{reason}</p> : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const headline = status ? moveHeadline(status) : null;
  const ended = status !== null && !moveIsLive(status);
  const percent =
    status?.partsTotal && status.partsTotal > 0
      ? Math.round((status.partsConfirmed / status.partsTotal) * 100)
      : null;

  return (
    <div className="space-y-3" data-assist-surface="Backups › Backup › Move">
      {issued.code && !ended ? (
        <div className="space-y-1.5">
          <label htmlFor="move-code" className="text-xs text-muted-foreground">
            Your move code. Paste it on the new instance under Restore, Pull from another Player One.
          </label>
          <div className="flex gap-2">
            <Input
              id="move-code"
              readOnly
              value={issued.code}
              onFocus={(event) => event.currentTarget.select()}
              className="h-8 font-mono text-xs"
              aria-describedby="move-code-note"
            />
            <Button type="button" size="sm" variant="outline" onClick={() => void copyCode()}>
              <Copy className="h-4 w-4" aria-hidden="true" />
              Copy
            </Button>
          </div>
          <p id="move-code-note" className="text-xs text-muted-foreground">
            {issued.expiresAt ? `Use it by ${formatClock(issued.expiresAt)}. ` : ""}Whoever has this
            code can pull the backup until the new instance claims it, so keep it to yourself. It is
            shown only now.
          </p>
        </div>
      ) : null}

      <div role="status" aria-live="polite" className="space-y-2">
        {headline ? (
          <p className={headline.tone === "error" ? "text-sm text-destructive" : "text-sm"}>
            {headline.text}
          </p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            Checking the move…
          </p>
        )}
      </div>
      {percent !== null && !ended ? (
        <Progress
          value={percent}
          aria-label="Parts moved"
          aria-valuenow={percent}
          aria-valuetext={`${percent}% moved`}
          className="h-2"
        />
      ) : null}
      {status && status.parts.length > 0 ? (
        <ul className="space-y-1.5" aria-label="Parts of the move">
          {status.parts.map((part) => (
            <PartRow key={part.partNumber} part={part} />
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {!ended ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void revoke()}
            disabled={busy}
          >
            <XCircle className="h-4 w-4" aria-hidden="true" />
            Revoke code
          </Button>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={startOver}>
            Get a new code
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
