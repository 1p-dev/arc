import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { ArrowLeft, ArrowRightLeft, CheckCircle2, ChevronRight, Download, FileArchive, FileText, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Progress } from "@/components/ui/progress";
import { formatDecimalBytes } from "@/lib/bytes";
import { cn } from "@/lib/utils";
import {
  BackupRpcError,
  describeBackupError,
  formatPreparedSetBundleFileName,
  formatPreparedSetInfoFileName,
  formatPreparedSetManifestFileName,
  useBackupApi,
  measuringWords,
  type ExportEstimateProgress,
  type ExportEstimateReady,
  type ExportListItem,
  type ExportStatusResponse,
  type MoveAvailabilityResponse,
} from "@/gateway/backupApi";
import { clickDownload, type DownloadLink } from "./downloads";
import { canSaveToFolder, pickSaveFolder, saveToFolder, type SaveFolder } from "./folder-download";
import { ExportNotes } from "./ExportNotes";
import { FULL_BACKUP_SELECTION, fullBackupFlags } from "./full-backup";
import { ExportsList, Part } from "./ExportsList";
import { MOVE_PANELS_WIRED, MoveMount, type MoveMountProps } from "./move-mount";
import { moveIsLive } from "./move/move-view";
import { EMPTY_PASSPHRASE, PassphraseFields, passphraseProblem, type PassphraseDraft } from "./PassphraseFields";
import { PreparingLine } from "./PreparingLine";
import { usePasswordCheck } from "./PasswordCheck";

const STATUS_POLL_MS = 2000;

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

/** How often the tab asks how far the measuring has got. */
const ESTIMATE_POLL_MS = 2_000;

/** The two ways a backup of everything can go. */
export type BackupPath = "download" | "move";

const PATH_WORDS: Record<BackupPath, { title: string; card: string; area: string }> = {
  download: {
    title: "Download a backup",
    card: "Save the whole instance as files on this computer.",
    area: "Easy prepares the backup as files to download to this computer, now or later. A broken download resumes where it stopped.",
  },
  move: {
    title: "Move to another Easy",
    card: "Copy everything straight to another Easy, using a move code.",
    area: "Easy prepares the backup and gives you a one-time code. On the other Easy, open Backups, then Restore, and paste the code under Pull from another Easy. The backup goes straight across; nothing passes through this computer.",
  },
};

const NO_PUBLIC_ADDRESS = "This instance has no public address, so another Easy can't pull from it. Download a backup instead.";

/**
 * The Backup tab: Back up now, then one of two plain choices, Download a
 * backup or Move to another Easy. Choosing one shows only that way's area;
 * Change goes back to the choice. Past backups sit below, folded away.
 */
export default function BackupTab() {
  const api = useBackupApi();
  const [passwordDialog, askReauth] = usePasswordCheck();
  const [path, setPath] = useState<BackupPath | null>(null);
  // The move's area stays mounted once opened, hidden while another is shown,
  // so Change never loses a code that is shown only once.
  const [moveOpened, setMoveOpened] = useState(false);
  const [moveAvailability, setMoveAvailability] = useState<MoveAvailabilityResponse | null>(null);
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
  const [pastOpen, setPastOpen] = useState(false);
  const [pastReload, setPastReload] = useState(0);

  const areaHeadingRef = useRef<HTMLHeadingElement>(null);
  const downloadCardRef = useRef<HTMLButtonElement>(null);
  const moveCardRef = useRef<HTMLButtonElement>(null);
  // Where focus goes after the operator chooses or changes the way; a resumed
  // backup opens its area without taking focus.
  const focusAfter = useRef<"area" | BackupPath | null>(null);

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

  // Whether a move can be offered at all: without a public address its choice
  // is shown off, with the reason, rather than opening onto a dead end.
  useEffect(() => {
    if (!MOVE_PANELS_WIRED) return;
    let alive = true;
    api.moveAvailability().then(
      (answer) => { if (alive) setMoveAvailability(answer); },
      () => undefined,
    );
    return () => { alive = false; };
  }, [api]);

  // The last full backup, for the line over Past backups. One still going
  // reopens where the operator left it: a live move on Move, a download still
  // being prepared on Download. A finished one waits under Past backups, which
  // opens by itself while that backup's links still work.
  useEffect(() => {
    let alive = true;
    api.listExports({ kind: "full", limit: 1 }).then(
      (page) => {
        if (!alive) return;
        const item = page.items[0] ?? null;
        setLatest(item);
        if (!item || (item.status !== "building" && item.status !== "ready")) return;
        const resumeDownload = () => {
          if (item.status !== "building") return;
          setExportId((current) => current ?? item.exportId);
          setPath((current) => current ?? "download");
        };
        // A ready backup whose links still work opens Past backups, where its links are.
        const showReady = () => {
          if (item.status === "ready" && item.expiresAt && Date.parse(item.expiresAt) > Date.now()) setPastOpen(true);
        };
        if (!MOVE_PANELS_WIRED) {
          resumeDownload();
          showReady();
          return;
        }
        // Only a move has a move status; any other backup answers not_found.
        api.moveStatus({ exportId: item.exportId }).then(
          (move) => {
            if (!alive) return;
            if (!moveIsLive(move)) {
              showReady();
              return;
            }
            setMoveOpened(true);
            setPath((current) => current ?? "move");
          },
          () => {
            if (!alive) return;
            resumeDownload();
            showReady();
          },
        );
      },
      () => { if (alive) setLatest(null); },
    );
    return () => { alive = false; };
  }, [api]);

  // After a backup starts or Past backups is refreshed, the line over it follows.
  useEffect(() => {
    if (pastReload === 0) return;
    let alive = true;
    api.listExports({ kind: "full", limit: 1 }).then(
      (page) => { if (alive) setLatest(page.items[0] ?? null); },
      () => undefined,
    );
    return () => { alive = false; };
  }, [api, pastReload]);

  useEffect(() => {
    const target = focusAfter.current;
    focusAfter.current = null;
    if (target === "area") areaHeadingRef.current?.focus();
    else if (target === "download") downloadCardRef.current?.focus();
    else if (target === "move") moveCardRef.current?.focus();
  }, [path]);

  const choose = useCallback((next: BackupPath) => {
    focusAfter.current = "area";
    if (next === "move") setMoveOpened(true);
    setPath(next);
  }, []);

  const change = useCallback(() => {
    focusAfter.current = path;
    setPath(null);
  }, [path]);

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
      setPastReload((n) => n + 1);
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
  const moveOff = moveAvailability !== null && !moveAvailability.available;
  // Once a download has started, its options no longer change anything.
  const showOptions = path === "move" || (path === "download" && !exportId && !starting);

  const sizeWords = path === "move" ? "Size to send" : "Download size";
  const options = (
    <div className="space-y-4">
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
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">
          {estimate
            ? `${sizeWords}: about ${formatDecimalBytes(estimate.archiveBytes)} in ${estimate.partCount} ${estimate.partCount === 1 ? "part" : "parts"}.`
            : estimateError
              ? estimateError
              : measuring
                ? measuringWords(measuring)
                : "Working out the size…"}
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
    </div>
  );

  return (
    <div className="space-y-8" data-assist-surface="Backups › Backup">
      {path === null ? (
        <section aria-labelledby="backup-now-heading" className="space-y-4 animate-in fade-in-0 duration-200 motion-reduce:animate-none">
          <div className="space-y-1">
            <h2 id="backup-now-heading" className="text-lg font-semibold">Back up now</h2>
            <p className="text-sm text-muted-foreground">Choose where the backup goes.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2" data-testid="backup-choices">
            <PathCard
              cardRef={downloadCardRef}
              icon={<Download className="h-5 w-5" aria-hidden="true" />}
              title={PATH_WORDS.download.title}
              description={PATH_WORDS.download.card}
              onChoose={() => choose("download")}
            />
            {MOVE_PANELS_WIRED ? (
              <PathCard
                cardRef={moveCardRef}
                icon={<ArrowRightLeft className="h-5 w-5" aria-hidden="true" />}
                title={PATH_WORDS.move.title}
                description={moveOff ? NO_PUBLIC_ADDRESS : PATH_WORDS.move.card}
                disabled={moveOff}
                onChoose={() => choose("move")}
              />
            ) : null}
          </div>
        </section>
      ) : null}

      {/* The chosen way's area. It stays mounted, hidden, while the choice is
          shown again, so Change never drops a move's code or a download's links. */}
      <section
        hidden={path === null}
        aria-labelledby={path ? "backup-path-heading" : undefined}
        className="space-y-5 animate-in fade-in-0 slide-in-from-bottom-1 duration-200 motion-reduce:animate-none"
        data-assist-surface={path === "move" ? "Backups › Backup › Move" : path === "download" ? "Backups › Backup › Download" : undefined}
      >
        {path ? (
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-accent text-brand-icon" aria-hidden="true">
                {path === "move" ? <ArrowRightLeft className="h-4 w-4" /> : <Download className="h-4 w-4" />}
              </span>
              <div className="min-w-0 space-y-1">
                <h2 id="backup-path-heading" ref={areaHeadingRef} tabIndex={-1} className="text-lg font-semibold focus:outline-none">
                  {PATH_WORDS[path].title}
                </h2>
                <p className="text-sm text-muted-foreground">{PATH_WORDS[path].area}</p>
              </div>
            </div>
            <Button type="button" variant="ghost" size="sm" className="h-8 shrink-0" onClick={change} aria-label="Change how to back up">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Change
            </Button>
          </div>
        ) : null}

        {showOptions ? options : null}

        <div hidden={path !== "download"} className="space-y-2">
          {exportId ? (
            <PreparedDownload
              exportId={exportId}
              aboutParts={estimate?.partCount ?? null}
              onStartAnother={() => {
                setExportId(null);
                setPastReload((n) => n + 1);
              }}
            />
          ) : starting ? (
            // Straight to the status the server goes on reporting: the start replies at once.
            <PreparingLine />
          ) : (
            <>
              <Button type="button" onClick={() => void startDownload()} disabled={!fits || Boolean(usePassphrase && problem)}>
                <Download className="h-4 w-4" aria-hidden="true" />
                Download backup
              </Button>
              {usePassphrase && problem ? <p className="text-xs text-muted-foreground">{problem}</p> : null}
            </>
          )}
        </div>

        {MOVE_PANELS_WIRED && moveOpened ? (
          <div hidden={path !== "move"}>
            <MoveMount {...moveProps} />
          </div>
        ) : null}
      </section>

      <Collapsible open={pastOpen} onOpenChange={setPastOpen} asChild>
        <section aria-labelledby="past-backups-heading" className="space-y-3 border-t border-border pt-6">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 id="past-backups-heading" className="text-base font-semibold">
                <CollapsibleTrigger className="group inline-flex min-h-8 items-center gap-1.5 rounded-md text-left hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
                  Past backups
                </CollapsibleTrigger>
              </h2>
              <p className="pl-6 text-xs text-muted-foreground">
                {latest ? `Last backup: ${formatWhen(latest.createdAt)}.` : latest === null ? "No backup yet." : ""}
              </p>
            </div>
            {pastOpen ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 w-8 shrink-0 rounded-full p-0"
                onClick={() => setPastReload((n) => n + 1)}
                aria-label="Refresh past backups"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
          <CollapsibleContent>
            <ExportsList
              kind="full"
              reloadKey={pastReload}
              label="Past backups"
              showHeading={false}
              emptyText="No backups yet. Back up now prepares one, and it is listed here."
            />
          </CollapsibleContent>
        </section>
      </Collapsible>
      {passwordDialog}
    </div>
  );
}

/** One of the two choices: a large card, side by side with the other, stacked on a phone. */
function PathCard({
  cardRef,
  icon,
  title,
  description,
  disabled = false,
  onChoose,
}: {
  cardRef: RefObject<HTMLButtonElement>;
  icon: ReactNode;
  title: string;
  description: string;
  disabled?: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      ref={cardRef}
      type="button"
      onClick={onChoose}
      disabled={disabled}
      className={cn(
        "flex w-full items-start gap-3 rounded-lg border border-border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-[9rem] sm:flex-col sm:p-5",
        disabled
          ? "cursor-not-allowed bg-muted/40"
          : "bg-card hover:border-brand-icon/40 hover:shadow-[0_4px_18px_-6px_hsl(var(--brand-icon)/0.18)]",
      )}
    >
      <span
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-lg",
          disabled ? "bg-muted text-muted-foreground" : "bg-sidebar-accent text-brand-icon",
        )}
        aria-hidden="true"
      >
        {icon}
      </span>
      <span className="min-w-0 space-y-1">
        <span className={cn("block text-base font-semibold", disabled ? "text-muted-foreground" : "text-foreground")}>{title}</span>
        <span className="block text-sm text-muted-foreground">{description}</span>
      </span>
    </button>
  );
}

/**
 * The runtime's answers that a backup being followed is not there: deleted,
 * or refused while it was sized (its row is withdrawn and its status answers
 * with the reason). Any other error is passing, and the next poll asks again.
 */
const BACKUP_GONE_CODES: ReadonlySet<string> = new Set(["not_found", "too_many_files", "wont_fit", "start_failed"]);

/** Time between two links "Download all" clicks, so the browser keeps each as its own download. */
const DOWNLOAD_GAP_MS = 800;

/** One file Download all takes: a part (with its number), the manifest or the note. */
type QueuedItem = DownloadLink & { key: string; bytes: number | null; partNumber?: number };

/** What saving one file into the chosen folder has come to. */
type SavingState = { saved: number; state: "saving" | "saved" | "failed" };

/** Tries to save one file into the folder before it is marked failed; each try resumes where the last stopped. */
const SAVE_TRIES = 3;

/**
 * The prepared set: "Preparing your backup…" while it is sized, then a row
 * per part, each offered the moment it is written, the one being written, and
 * those still to come; the manifest once the set is complete.
 */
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
  // The runtime's own answer that the backup is not there: refused while it was sized, or deleted.
  const [gone, setGone] = useState<string | null>(null);
  const [followAll, setFollowAll] = useState(false);
  const clicked = useRef<Set<number>>(new Set());
  const [clickedCount, setClickedCount] = useState(0);
  // Download all's queue, in part order: saved one at a time into the chosen
  // folder where the browser can, else each link clicked a beat apart.
  const queued = useRef<Set<string>>(new Set());
  const queue = useRef<QueuedItem[]>([]);
  const pump = useRef<number | null>(null);
  const folder = useRef<SaveFolder | null>(null);
  const savingNow = useRef(false);
  const [folderName, setFolderName] = useState<string | null>(null);
  const [saving, setSaving] = useState<Record<string, SavingState>>({});

  const finished = gone !== null || status?.phase === "done" || status?.phase === "failed" || status?.status === "expired";
  useEffect(() => {
    let alive = true;
    const tick = () =>
      api.exportStatus(exportId).then(
        (next) => { if (alive) setStatus(next); },
        (err: unknown) => {
          if (!alive) return;
          if (err instanceof BackupRpcError && BACKUP_GONE_CODES.has(err.code)) setGone(describeBackupError(err));
          else setError(describeBackupError(err));
        },
      );
    void tick();
    if (finished) return () => { alive = false; };
    const timer = window.setInterval(() => void tick(), STATUS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [api, exportId, finished]);

  useEffect(() => () => {
    if (pump.current !== null) window.clearTimeout(pump.current);
    queue.current = [];
    folder.current = null;
  }, []);

  const markClicked = useCallback((partNumber: number) => {
    if (clicked.current.has(partNumber)) return;
    clicked.current.add(partNumber);
    setClickedCount(clicked.current.size);
  }, []);

  const clickNext = useCallback(function next() {
    const link = queue.current.shift();
    if (!link) {
      pump.current = null;
      return;
    }
    clickDownload(link);
    if (link.partNumber) markClicked(link.partNumber);
    pump.current = window.setTimeout(next, DOWNLOAD_GAP_MS);
  }, [markClicked]);

  // Saves the queue into the folder one file at a time, each resumed by Range
  // after a break, until the queue is empty; more parts restart it.
  const saveNext = useCallback(async () => {
    if (savingNow.current) return;
    savingNow.current = true;
    try {
      for (let item = queue.current.shift(); item && folder.current; item = queue.current.shift()) {
        const target = folder.current;
        const key = item.key;
        const note = (next: SavingState) => setSaving((current) => ({ ...current, [key]: next }));
        let failed = true;
        for (let attempt = 0; attempt < SAVE_TRIES && failed; attempt += 1) {
          try {
            await saveToFolder(target, { name: item.filename, url: item.url, bytes: item.bytes }, (saved) => note({ saved, state: "saving" }));
            failed = false;
          } catch {
            // Tried again from where it stopped.
          }
        }
        setSaving((current) => ({ ...current, [key]: { saved: current[key]?.saved ?? 0, state: failed ? "failed" : "saved" } }));
        if (!failed && item.partNumber) markClicked(item.partNumber);
      }
    } finally {
      savingNow.current = false;
    }
  }, [markClicked]);

  // Queues every link that is ready and not queued yet, in part order, and the
  // manifest last once the set is complete.
  const queueReady = useCallback((current: ExportStatusResponse) => {
    const items: QueuedItem[] = [];
    for (const part of [...current.parts].sort((a, b) => a.partNumber - b.partNumber)) {
      const key = `part:${part.partNumber}`;
      if (!part.downloadUrl || part.state === "deleted" || queued.current.has(key)) continue;
      queued.current.add(key);
      items.push({ key, url: part.downloadUrl, filename: part.filename, bytes: part.bytes, partNumber: part.partNumber });
    }
    if (current.phase === "done" && current.manifestUrl && !queued.current.has("manifest")) {
      queued.current.add("manifest");
      items.push({
        key: "manifest",
        url: current.manifestUrl,
        filename: formatPreparedSetManifestFileName(exportId, current.parts.some((part) => part.filename.endsWith(".age"))),
        bytes: null,
      });
    }
    if (current.phase === "done" && current.infoUrl && !queued.current.has("info")) {
      queued.current.add("info");
      items.push({ key: "info", url: current.infoUrl, filename: formatPreparedSetInfoFileName(exportId), bytes: null });
    }
    if (items.length === 0) return;
    queue.current.push(...items);
    if (folder.current) void saveNext();
    else if (pump.current === null) clickNext();
  }, [clickNext, exportId, saveNext]);

  // Download all keeps going as more parts are written.
  useEffect(() => {
    if (followAll && status) queueReady(status);
  }, [followAll, queueReady, status]);

  if (gone !== null) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">{gone}</p>
        <Button type="button" variant="outline" size="sm" onClick={onStartAnother}>Try again</Button>
      </div>
    );
  }
  if (error && !status) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (!status || status.phase === "preparing") {
    return <PreparingLine measuring={status?.measuring ?? null} />;
  }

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

  const rolling = status.mode === "rollingWindow";
  const done = status.phase === "done";
  const building = !done && status.status === "building";
  const readyBytes = status.parts.reduce((sum, part) => sum + (part.bytes ?? 0), 0);
  const percent = status.progress.entitiesTotal > 0 ? Math.round((status.progress.entitiesDone / status.progress.entitiesTotal) * 100) : 0;
  // Every part written so far, a rolling window's sent ones included, numbers the one being written.
  const lastWritten = status.parts.reduce((max, part) => Math.max(max, part.partNumber), 0);
  const writing = building && status.phase === "packing" ? lastWritten + 1 : null;
  const firstWaiting = (writing ?? lastWritten) + 1;
  const lastWaiting = building && aboutParts ? aboutParts : 0;
  const readyNow = status.parts.filter((part) => part.downloadUrl && part.state !== "deleted").length;
  const shown = status.parts.filter((part) => part.state !== "deleted");

  const downloadAll = async () => {
    if (canSaveToFolder()) {
      // One folder, asked for once; every file then streams straight into it.
      let picked: SaveFolder | null;
      try {
        picked = await pickSaveFolder();
      } catch (err) {
        toast.error(describeBackupError(err));
        return;
      }
      if (!picked) return;
      folder.current = picked;
      setFolderName(picked.name ?? null);
      // Everything ready goes into this folder; what is already there whole is left as it is.
      queued.current.clear();
    } else if (!followAll || (done && queue.current.length === 0)) {
      // A second press once everything has gone downloads it all again.
      queued.current.clear();
    }
    setFollowAll(true);
    queueReady(status);
  };
  const savingWords = (key: string): string | null => {
    const entry = saving[key];
    if (!entry) return null;
    if (entry.state === "saved") return "Saved";
    if (entry.state === "failed") return "Not saved";
    return null;
  };
  const savingPercent = (key: string, bytes: number | null): string | null => {
    const entry = saving[key];
    if (!entry || entry.state !== "saving" || !bytes) return null;
    return `${Math.min(99, Math.floor((entry.saved / bytes) * 100))}%`;
  };
  const encrypted = status.parts.some((part) => part.filename.endsWith(".age"));
  const oneFileFirst = Boolean(status.bundleUrl) && !canSaveToFolder();

  return (
    <div className="space-y-3" data-assist-surface="Backups › Backup › Download">
      {building && !rolling ? (
        <div className="space-y-2">
          <p className="text-sm">
            Preparing your backup: part {writing ?? lastWritten}
            {aboutParts && (writing ?? lastWritten) <= aboutParts ? ` of about ${aboutParts}` : ""}
          </p>
          <Progress value={percent} aria-label="Backup progress" aria-valuenow={percent} aria-valuetext={`${percent}% prepared`} className="h-2" />
        </div>
      ) : null}
      {rolling ? (
        <p className="text-sm text-muted-foreground">
          This instance hasn't room to keep the whole backup, so it prepares two parts at a time and deletes each part once it has been sent. Keep this page open and download each part as it appears. If a part fails to save, start the backup again.
        </p>
      ) : done ? (
        <p className="text-sm">
          Your backup is ready: {status.parts.length} {status.parts.length === 1 ? "part" : "parts"}, {formatDecimalBytes(readyBytes)} to download.
          {status.expiresAt ? ` The links work until ${formatWhen(status.expiresAt)}.` : ""}
        </p>
      ) : null}
      {done || rolling ? (
        <ExportNotes exportId={exportId} skippedCount={status.skippedCount ?? status.skipped.length} warningCount={status.warningCount ?? 0} />
      ) : null}
      <ul className="space-y-1.5" aria-label="Backup parts">
        {shown.map((part) => {
          const downloaded = part.state === "downloaded" || part.state === "moved" || clicked.current.has(part.partNumber);
          return (
            <li key={part.partNumber} className="flex items-center gap-3 text-sm" data-part-state={part.downloadUrl ? "written" : "held"}>
              {downloaded ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" aria-label="Downloaded" />
              ) : part.downloadUrl ? (
                <Download className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
              ) : (
                <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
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
              <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">
                {savingPercent(`part:${part.partNumber}`, part.bytes) ??
                  savingWords(`part:${part.partNumber}`) ??
                  (part.bytes == null ? "…" : formatDecimalBytes(part.bytes))}
              </span>
            </li>
          );
        })}
        {writing !== null ? (
          <li className="flex items-center gap-3 text-sm" data-part-state="writing">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-xs">Part {writing}</span>
            <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">Being written</span>
          </li>
        ) : null}
        {lastWaiting >= firstWaiting ? (
          <li className="flex items-center gap-3 text-sm text-muted-foreground" data-part-state="waiting">
            <span className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-xs">
              {lastWaiting === firstWaiting ? `Part ${firstWaiting}` : `Parts ${firstWaiting} to about ${lastWaiting}`}
            </span>
            <span className="w-20 shrink-0 text-right text-xs">Waiting</span>
          </li>
        ) : null}
        {status.manifestUrl ? (
          <li className="flex items-center gap-3 text-sm">
            <FileText className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
            <a href={status.manifestUrl} download className="min-w-0 flex-1 truncate font-mono text-xs text-primary hover:underline">
              Manifest (checks each part on restore)
            </a>
            <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{savingWords("manifest") ?? ""}</span>
          </li>
        ) : null}
        {status.infoUrl ? (
          <li className="flex items-center gap-3 text-sm">
            <FileText className="h-4 w-4 shrink-0 text-brand-icon" aria-hidden="true" />
            <a
              href={status.infoUrl}
              download={formatPreparedSetInfoFileName(exportId)}
              className="min-w-0 flex-1 truncate font-mono text-xs text-primary hover:underline"
            >
              About this backup (a short note to keep with it)
            </a>
            <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{savingWords("info") ?? ""}</span>
          </li>
        ) : null}
      </ul>
      {shown.length > 0 || status.manifestUrl ? (
        <p className="text-xs text-muted-foreground">Keep every part and the manifest together to restore.</p>
      ) : null}
      {encrypted ? (
        <p className="text-xs text-muted-foreground">
          Encrypted with your passphrase (.age files). Easy opens them on restore; they also open with the free age tool.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {oneFileFirst && status.bundleUrl ? (
          <Button asChild>
            <a href={status.bundleUrl} download={formatPreparedSetBundleFileName(exportId)}>
              <FileArchive className="h-4 w-4" aria-hidden="true" />
              Download as one file{status.bundleBytes ? ` (${formatDecimalBytes(status.bundleBytes)})` : ""}
            </a>
          </Button>
        ) : null}
        <Button
          type="button"
          variant={oneFileFirst ? "outline" : "default"}
          onClick={() => void downloadAll()}
          disabled={done && readyNow === 0 && !status.manifestUrl}
        >
          <Download className="h-4 w-4" aria-hidden="true" />
          {followAll && (building || Object.values(saving).some((entry) => entry.state === "saving"))
            ? folderName
              ? `Saving each part to “${folderName}”`
              : "Downloading each part as it's ready"
            : canSaveToFolder()
              ? "Download all to a folder"
              : "Download all"}
        </Button>
        {!oneFileFirst && status.bundleUrl ? (
          <Button asChild variant="outline">
            <a href={status.bundleUrl} download={formatPreparedSetBundleFileName(exportId)}>
              <FileArchive className="h-4 w-4" aria-hidden="true" />
              Download as one file{status.bundleBytes ? ` (${formatDecimalBytes(status.bundleBytes)})` : ""}
            </a>
          </Button>
        ) : null}
        {building ? (
          <span className="text-xs text-muted-foreground" aria-live="polite">
            {readyNow === 0 ? "No part is ready yet." : `${readyNow} ${readyNow === 1 ? "part is" : "parts are"} ready to download.`}
          </span>
        ) : null}
        {done ? (
          <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onStartAnother}>
            Prepare a new backup
          </Button>
        ) : null}
        <span className="sr-only" aria-live="polite">{clickedCount > 0 ? `${clickedCount} downloaded` : ""}</span>
      </div>
    </div>
  );
}
