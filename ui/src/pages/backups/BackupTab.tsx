import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, FileText, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { formatDecimalBytes } from "@/lib/bytes";
import {
  describeBackupError,
  formatPreparedSetManifestFileName,
  useBackupApi,
  measuringWords,
  type ExportEstimateProgress,
  type ExportEstimateReady,
  type ExportListItem,
  type ExportStatusResponse,
} from "@/gateway/backupApi";
import { clickDownload, downloadInTurn } from "./downloads";
import { ExportNotes } from "./ExportNotes";
import { FULL_BACKUP_SELECTION, fullBackupFlags } from "./full-backup";
import { Part } from "./ExportsList";
import { MOVE_PANELS_WIRED, MoveMount, type MoveMountProps } from "./move-mount";
import { EMPTY_PASSPHRASE, PassphraseFields, passphraseProblem, type PassphraseDraft } from "./PassphraseFields";
import { usePasswordCheck } from "./PasswordCheck";

const STATUS_POLL_MS = 2000;

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/** How often the tab asks how far the measuring has got. */
const ESTIMATE_POLL_MS = 2_000;

/**
 * The Backup tab: one backup of the whole instance, with two ways out, in this
 * order: Move to another Easy (lane 6's panel) and Download backup.
 */
export default function BackupTab() {
  const api = useBackupApi();
  const [passwordDialog, askReauth] = usePasswordCheck();
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [protect, setProtect] = useState(false);
  const [passphrase, setPassphrase] = useState<PassphraseDraft>(EMPTY_PASSPHRASE);
  const [estimate, setEstimate] = useState<ExportEstimateReady | null>(null);
  const [measuring, setMeasuring] = useState<ExportEstimateProgress | null>(null);
  const [estimateError, setEstimateError] = useState<string | null>(null);
  // Bumped by Measure again: the next ask tells the runtime to try a failed measuring once more.
  const [measureAgain, setMeasureAgain] = useState(0);
  const [latest, setLatest] = useState<ExportListItem | null | undefined>(undefined);
  const [exportId, setExportId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const usePassphrase = includeSecrets || protect;
  const problem = usePassphrase ? passphraseProblem(passphrase) : null;

  // Measuring a large instance takes longer than one request may wait, so the
  // runtime answers at once and the tab asks again until the size is ready.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setEstimate(null);
    setMeasuring(null);
    setEstimateError(null);
    let retry = measureAgain > 0;
    const ask = () => {
      const again = retry;
      retry = false;
      api
        .estimateExport({
          scope: { kind: "instance" },
          selection: FULL_BACKUP_SELECTION,
          flags: fullBackupFlags(includeSecrets),
          ...(again ? { retry: true } : {}),
        })
        .then(
          (answer) => {
            if (!alive) return;
            if (answer.state === "ready") {
              setMeasuring(null);
              setEstimate(answer);
            } else {
              setMeasuring(answer.progress);
              timer = setTimeout(ask, ESTIMATE_POLL_MS);
            }
          },
          (err: unknown) => { if (alive) setEstimateError(describeBackupError(err)); },
        );
    };
    ask();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, includeSecrets, measureAgain]);

  // The last full backup: its line under the heading, and its links when it
  // is still being prepared or ready.
  useEffect(() => {
    let alive = true;
    api.listExports({ kind: "full", limit: 1 }).then(
      (page) => {
        if (!alive) return;
        const item = page.items[0] ?? null;
        setLatest(item);
        if (item && (item.status === "building" || item.status === "ready")) {
          setExportId((current) => current ?? item.exportId);
        }
      },
      () => { if (alive) setLatest(null); },
    );
    return () => { alive = false; };
  }, [api]);

  const startDownload = async () => {
    if (problem) {
      toast.error(problem);
      return;
    }
    const password = await askReauth({
      title: "Back up everything",
      description: includeSecrets
        ? "This backup carries every password, key and sign-in on this instance. Enter your password to continue."
        : "A full backup holds every chat, contact and file on this instance. Enter your password to continue.",
      confirmLabel: "Prepare backup",
    });
    if (!password) return;
    setStarting(true);
    try {
      const started = await api.startExport({
        scope: { kind: "instance" },
        selection: FULL_BACKUP_SELECTION,
        flags: fullBackupFlags(includeSecrets),
        ...(usePassphrase ? { passphrase: passphrase.passphrase } : {}),
        reauth: { password },
      });
      setExportId(started.exportId);
    } catch (err) {
      toast.error(describeBackupError(err));
    } finally {
      setStarting(false);
    }
  };

  const fits = estimate?.fits !== false;
  const moveProps: MoveMountProps = {
    includeSecrets, // secret-scan-ok: the "Include secrets" tick, not a credential
    passphrase: usePassphrase && !problem ? passphrase.passphrase : null,
    passphraseProblem: problem,
    estimate,
    askReauth,
  };

  return (
    <div className="space-y-8" data-assist-surface="Backups › Backup">
      <section aria-labelledby="backup-heading" className="space-y-4">
        <div className="space-y-1">
          <h2 id="backup-heading" className="text-lg font-semibold">Back up everything</h2>
          <p className="text-sm text-muted-foreground">
            {estimate
              ? `Download size: about ${formatDecimalBytes(estimate.archiveBytes)} in ${estimate.partCount} ${estimate.partCount === 1 ? "part" : "parts"}.`
              : estimateError
                ? estimateError
                : measuring
                  ? measuringWords(measuring)
                  : "Working out the size…"}
            {latest ? ` Last backup: ${formatWhen(latest.createdAt)}.` : latest === null ? " No backup yet." : ""}
          </p>
          {estimateError ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setMeasureAgain((n) => n + 1)}>Measure again</Button>
          ) : null}
          {estimate?.notMeasured?.length ? (
            <p className="text-sm text-muted-foreground">
              {`Not measured: ${estimate.notMeasured.length === 1 ? "a folder" : `${estimate.notMeasured.length} folders`} on a network drive (${estimate.notMeasured.join(", ")}). The backup will be larger by what ${estimate.notMeasured.length === 1 ? "it holds" : "they hold"}, so it is prepared a part or two at a time.`}
            </p>
          ) : null}
          {estimate && !estimate.fits ? (
            <p role="alert" className="text-sm text-destructive">
              This instance hasn't room to prepare the backup, even two parts at a time: it needs about{" "}
              {formatDecimalBytes(Math.ceil((estimate.archiveBytes / Math.max(1, estimate.partCount)) * 2))} free and has {formatDecimalBytes(estimate.freeBytes)}.
            </p>
          ) : null}
        </div>
        <div className="space-y-3">
          <Part
            label="Include secrets"
            sub="passwords, API keys, connected accounts and sign-ins; the backup is then encrypted with a passphrase"
            checked={includeSecrets}
            onChange={setIncludeSecrets}
            danger
          />
          {!includeSecrets ? (
            <Part label="Protect with a passphrase" sub="encrypt the backup even without secrets" checked={protect} onChange={setProtect} />
          ) : null}
          {usePassphrase ? (
            <div className="pl-6">
              <PassphraseFields value={passphrase} onChange={setPassphrase} idPrefix="backup-passphrase" />
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              Even without secrets, a backup holds every chat, contact and file. Keep it somewhere safe, or protect it with a passphrase.
            </p>
          )}
        </div>
      </section>

      {MOVE_PANELS_WIRED ? (
        <section aria-labelledby="move-heading" className="space-y-3">
          <div>
            <h2 id="move-heading" className="text-lg font-semibold">Move to another Easy</h2>
            <p className="text-xs text-muted-foreground">
              Get a one-time code and paste it on the new instance. The backup goes straight across; nothing passes through this computer.
            </p>
          </div>
          <MoveMount {...moveProps} />
        </section>
      ) : null}

      <section aria-labelledby="download-heading" className="space-y-3">
        <div>
          <h2 id="download-heading" className="text-lg font-semibold">{MOVE_PANELS_WIRED ? "Or download backup" : "Download backup"}</h2>
          <p className="text-xs text-muted-foreground">Prepared links you can download now or later; a broken download resumes where it stopped.</p>
        </div>
        {exportId ? (
          <PreparedDownload exportId={exportId} aboutParts={estimate?.partCount ?? null} onStartAnother={() => setExportId(null)} />
        ) : (
          <Button type="button" onClick={() => void startDownload()} disabled={starting || !fits || Boolean(usePassphrase && problem)}>
            {starting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
            {starting ? "Starting…" : "Download backup"}
          </Button>
        )}
        {usePassphrase && problem && !exportId ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
      </section>
      {passwordDialog}
    </div>
  );
}

/** The prepared set: progress while parts are packed, then a plain link per part. */
export function PreparedDownload({
  exportId,
  aboutParts = null,
  onStartAnother,
}: {
  exportId: string;
  /** The estimate's part count, for "part 4 of about 9". */
  aboutParts?: number | null;
  onStartAnother: () => void;
}) {
  const api = useBackupApi();
  const [status, setStatus] = useState<ExportStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [followAll, setFollowAll] = useState(false);
  const clicked = useRef<Set<number>>(new Set());
  const [clickedCount, setClickedCount] = useState(0);

  const finished = status?.phase === "done" || status?.phase === "failed" || status?.status === "expired";
  useEffect(() => {
    let alive = true;
    const tick = () =>
      api.exportStatus(exportId).then(
        (next) => { if (alive) setStatus(next); },
        (err: unknown) => { if (alive) setError(describeBackupError(err)); },
      );
    void tick();
    if (finished) return () => { alive = false; };
    const timer = window.setInterval(() => void tick(), STATUS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [api, exportId, finished]);

  const markClicked = useCallback((partNumber: number) => {
    if (clicked.current.has(partNumber)) return;
    clicked.current.add(partNumber);
    setClickedCount(clicked.current.size);
  }, []);

  // "Download all" in a rolling window follows the links as they appear.
  useEffect(() => {
    if (!followAll || !status || status.mode !== "rollingWindow") return;
    for (const part of status.parts) {
      if (part.downloadUrl && part.state === "ready" && !clicked.current.has(part.partNumber)) {
        clickDownload({ url: part.downloadUrl, filename: part.filename });
        markClicked(part.partNumber);
      }
    }
  }, [followAll, markClicked, status]);

  if (error && !status) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!status) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Preparing your backup…
      </p>
    );
  }

  const rolling = status.mode === "rollingWindow";
  const readyBytes = status.parts.reduce((sum, part) => sum + (part.bytes ?? 0), 0);
  const packing = status.phase === "packing" || status.phase === "waitingForDownload" || status.phase === "finishing";
  const percent = status.progress.entitiesTotal > 0 ? Math.round((status.progress.entitiesDone / status.progress.entitiesTotal) * 100) : 0;

  const downloadAll = () => {
    if (rolling) {
      setFollowAll(true);
      return;
    }
    const links = status.parts
      .filter((part) => part.downloadUrl)
      .map((part) => ({ url: part.downloadUrl as string, filename: part.filename, partNumber: part.partNumber }));
    const manifest = status.manifestUrl
      ? [{ url: status.manifestUrl, filename: formatPreparedSetManifestFileName(exportId, status.parts.some((p) => p.filename.endsWith(".age"))) }]
      : [];
    downloadInTurn([...links, ...manifest], {
      onEach: (link) => {
        const partNumber = (link as { partNumber?: number }).partNumber;
        if (partNumber) markClicked(partNumber);
      },
    });
  };

  if (status.phase === "failed" || status.status === "failed") {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">The backup stopped: {status.error ?? "something went wrong"}.</p>
        <Button type="button" variant="outline" size="sm" onClick={onStartAnother}>Try again</Button>
      </div>
    );
  }
  if (status.status === "expired") {
    return (
      <div className="space-y-2">
        <p className="text-sm text-muted-foreground">The links of the last backup have expired.</p>
        <Button type="button" variant="outline" size="sm" onClick={onStartAnother}>Prepare a new backup</Button>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-assist-surface="Backups › Backup › Download">
      {packing && !rolling ? (
        <div className="space-y-2">
          <p className="text-sm">
            Preparing your backup: part {Math.max(1, status.parts.length)}
            {aboutParts ? ` of about ${aboutParts}` : ""}
          </p>
          <Progress value={percent} aria-label="Backup progress" aria-valuenow={percent} aria-valuetext={`${percent}% prepared`} className="h-2" />
        </div>
      ) : null}
      {rolling ? (
        <p className="text-sm text-muted-foreground">
          This instance hasn't room to keep the whole backup, so it prepares two parts at a time and deletes each part once it has been sent. Keep this page open and download each part as it appears. If a part fails to save, start the backup again.
        </p>
      ) : status.phase === "done" ? (
        <p className="text-sm">
          Your backup is ready: {status.parts.length} {status.parts.length === 1 ? "part" : "parts"}, {formatDecimalBytes(readyBytes)} to download.
          {status.expiresAt ? ` The links work until ${formatWhen(status.expiresAt)}.` : ""}
        </p>
      ) : null}
      {status.phase === "done" || rolling ? (
        <ExportNotes exportId={exportId} skippedCount={status.skippedCount ?? status.skipped.length} warningCount={status.warningCount ?? 0} />
      ) : null}
      <ul className="space-y-1.5" aria-label="Backup parts">
        {status.parts
          .filter((part) => part.state !== "deleted")
          .map((part) => {
            const done = part.state === "downloaded" || part.state === "moved" || clicked.current.has(part.partNumber);
            return (
              <li key={part.partNumber} className="flex items-center gap-3 text-sm">
                {done ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" aria-label="Downloaded" />
                ) : part.state === "preparing" ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-label="Preparing" />
                ) : (
                  <Download className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
                )}
                {part.downloadUrl ? (
                  <a
                    href={part.downloadUrl}
                    download={part.filename}
                    onClick={() => markClicked(part.partNumber)}
                    className="min-w-0 flex-1 truncate font-mono text-xs text-primary hover:underline"
                  >
                    {part.filename}
                  </a>
                ) : (
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{part.filename}</span>
                )}
                <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{part.bytes == null ? "…" : formatDecimalBytes(part.bytes)}</span>
              </li>
            );
          })}
        {status.manifestUrl ? (
          <li className="flex items-center gap-3 text-sm">
            <FileText className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
            <a href={status.manifestUrl} download className="min-w-0 flex-1 truncate font-mono text-xs text-primary hover:underline">
              Manifest (checks each part on restore)
            </a>
          </li>
        ) : null}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" onClick={downloadAll} disabled={status.parts.every((part) => !part.downloadUrl) && !rolling}>
          <Download className="h-4 w-4" aria-hidden="true" />
          {followAll ? "Downloading each part as it's ready" : "Download all"}
        </Button>
        {status.phase === "done" ? (
          <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onStartAnother}>
            Prepare a new backup
          </Button>
        ) : null}
        <span className="sr-only" aria-live="polite">{clickedCount > 0 ? `${clickedCount} downloaded` : ""}</span>
      </div>
    </div>
  );
}
