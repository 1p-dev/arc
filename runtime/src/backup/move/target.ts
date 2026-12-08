/**
 * The NEW instance's half of a move: take a pasted code, claim it, and pull
 * every part into the import's staging, where the import's own phases take over.
 *
 * THE PULL. `start` decodes the code, refuses this instance's own code
 * (`own_code`, the component's `self_transfer`), and fetches the signed listing
 * with a fresh claim token, which claims the code for this instance. Only then
 * is the import created, so a code that is invalid, expired, revoked, already
 * used or unreachable leaves nothing behind. A coarse timer (`consumer.ts`)
 * then asks the listing again while the pull is open, accepts every offer it
 * has not accepted yet, and settles the pull's state from the component's own
 * rows; a pull resumes by itself after a restart, from its row.
 *
 * EVERY REQUEST GOES TO THE ORIGIN IN THE CODE, signed with the code's derived
 * key and this pull's claim token, through the same guarded outbound fetch A2A
 * uses (`a2a/outbound-fetch.ts`): the origin is pinned, redirects refused, a
 * name resolving to a private address refused, and the body capped. Nobody
 * typed the origin (it travels inside an opaque code), so the private-network
 * opening is only the two-instance test mode's.
 *
 * THE OLD INSTANCE IS `move:<its peer id>` here, a namespace no A2A peer id
 * can collide with.
 *
 * WHAT THE OLD INSTANCE SAYS IS CHECKED, NOT TRUSTED. A listing is rebuilt
 * from its checked fields: the summary within bounds, and every offer through
 * the component's own `parseOffer`, one file each, a unique set id, and a
 * manifest URL on the code's origin. A pull reads, settles and cancels only
 * sets whose purpose names its own export and whose peer is `move:<the old
 * instance's peer id>`, and has at most `MOVE_PULL_MAX_OPEN_SETS` of them open
 * at once, counted from the component's rows as A2A counts a peer's.
 *
 * THE KEY IS FORGOTTEN once a pull has ended and none of its sets still needs
 * it (a receipt still owed to the old instance is signed with it): the row's
 * derived key and claim token are blanked.
 */

import { a2aDownloadCaps } from "../../a2a/files/transfer-contract.js";
import { A2aOutboundBlockedError, createA2aGuardedFetch, type A2aOutboundCaps } from "../../a2a/outbound-fetch.js";
import { comparePlayerOneVersions } from "../../config/version.js";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import {
  LIMITS,
  TransferFetchRefusal,
  parseOffer,
  type TransferEvent,
  type TransferFetchInit,
  type TransferOffer,
  type TransferRefusal,
  type TransferRefusalToken,
  type TransferReservation,
  type TransferStatus,
} from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { VERSION } from "../../version.js";
import {
  INSTANCE_ENTITY_TYPE,
  MOVE_LISTING_ROUTE_PREFIX,
  decodeMoveCode,
  moveTargetSidePeerId,
  moveTransferPurpose,
  parseMoveTransferPurpose,
  type FreshCheckResult,
  type ImportPartStatus,
  type ImportPreviewSummary,
  type ManifestSummaryV7,
  type MoveListing,
  type MoveRefusal,
  type MoveRefusalDetail,
  type MoveSetRef,
  type PreviewBlocker,
  type PullStartRequest,
  type PullStartResponse,
  type PullState,
  type PullStatusResponse,
} from "../full-contracts.js";
import { emitImportEvent } from "../job-events.js";
import { notifyBackupJobEnded } from "../job-notice.js";
import { MAX_BACKUP_PARTS, isManifestSummary } from "../manifest.js";
import { getImport, updateImportStatus } from "../registry.js";
import { moveKeyId, moveSigningKey, newMoveToken, signMoveRequest } from "./auth.js";
import type { BackupMoveDeps } from "./deps.js";
import { parsePullDestination, pullDestination } from "./handles.js";
import {
  findPull,
  forgetPullKeys,
  getPull,
  listActivePulls,
  listEndedPullsHoldingKeys,
  putPull,
  updatePull,
  type PullRecord,
} from "./store.js";

const log = createSubsystemLogger("backup-move");

/** A listing is a small JSON answer; a whole backup's offers stay far below this. */
const LISTING_CAPS: A2aOutboundCaps = { totalMs: 20_000, maxBytes: 1024 * 1024 };
/** A manifest GET, a HEAD and a receipt POST. The component reads at most its own 16 MiB. */
const TRANSFER_JSON_CAPS: A2aOutboundCaps = { totalMs: 60_000, maxBytes: 16 * 1024 * 1024 };
/** How long a pull keeps asking an old instance that does not answer before it says it cannot reach it. */
export const PULL_GIVES_UP_AFTER_MS = 2 * 60 * 60 * 1000;
/** Sets one pull may have open (offered or fetching) at once; each is one part of up to a gigabyte. */
export const MOVE_PULL_MAX_OPEN_SETS = 4;
/** Bounds on the listing's summary, which the Restore tab and the checks read. */
const SUMMARY_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const SUMMARY_COUNT_KEY = /^[A-Za-z]{1,32}$/;
const SUMMARY_MAX_COUNT_KEYS = 64;
const SUMMARY_MAX_LABEL_LENGTH = 256;
/** The age header's own read ceiling is 64 KiB; its base64 fits in this, as `backup.import.unlock` accepts. */
const MAX_AGE_HEADER_BASE64 = 128 * 1024;

const SET_ID_IN_PATH = /^\/__files__\/xfer_([a-f0-9]{64})\//;

const REFUSALS_FROM_THE_OLD_INSTANCE: ReadonlySet<string> = new Set<MoveRefusal>([
  "invalid_code",
  "expired",
  "revoked",
  "already_claimed",
  "own_code",
  "no_public_address",
  "part_too_large",
]);

export type MovePullContext = {
  shared(): SharedInstanceTransfer | null;
  deps(): BackupMoveDeps;
  now(): number;
  /** This instance's label for the old instance's status line: its public address, when it has one. */
  label(): string | null;
  /** A test's transport. It goes INTO the guard, never in place of it. */
  fetchImpl?: typeof fetch;
  /** Something began that the timer must look after. */
  onActivity(): void;
};

/** What the listing call came back with. */
type ListingResult =
  | { ok: true; listing: MoveListing }
  | { ok: false; refusal: MoveRefusal; detail: MoveRefusalDetail | null; retryable: boolean };

function capsFor(init: TransferFetchInit): A2aOutboundCaps {
  const range = init.method === "GET" ? /^bytes=(\d+)-(\d+)$/.exec(init.headers?.range ?? "") : null;
  if (!range) {
    return TRANSFER_JSON_CAPS;
  }
  const remaining = Number(range[2]) - Number(range[1]) + 1;
  return Number.isSafeInteger(remaining) && remaining > 0 ? a2aDownloadCaps(remaining) : TRANSFER_JSON_CAPS;
}

/** The listing's summary rebuilt from its checked fields, or null when any is out of shape or bounds. */
function validSummary(value: unknown): ManifestSummaryV7 | null {
  if (!isManifestSummary(value)) {
    return null;
  }
  const counts = Object.entries(value.counts);
  const label = value.sourceInstanceLabel;
  if (
    !SUMMARY_VERSION.test(value.sourceRuntimeVersion) ||
    (label !== null && (label.length > SUMMARY_MAX_LABEL_LENGTH || /\p{Cc}/u.test(label))) ||
    counts.length > SUMMARY_MAX_COUNT_KEYS ||
    counts.some(([key]) => !SUMMARY_COUNT_KEY.test(key))
  ) {
    return null;
  }
  return {
    sourceRuntimeVersion: value.sourceRuntimeVersion,
    sourceInstanceLabel: label,
    counts: Object.fromEntries(counts) as ManifestSummaryV7["counts"],
    restoredBytes: value.restoredBytes,
    hasInstanceEntity: value.hasInstanceEntity,
    includesSecrets: value.includesSecrets, // secret-scan-ok: a boolean flag name
    encrypted: value.encrypted,
  };
}

/** One set of the move: the component's own offer check, one file within the part ceiling, served from the code's origin. */
function validSetOffer(value: unknown, origin: string, allowLoopbackHttp: boolean): TransferOffer | null {
  const offer = parseOffer(value, allowLoopbackHttp);
  return offer &&
    offer.fileCount === 1 &&
    offer.totalBytes <= LIMITS.fileBytes &&
    new URL(offer.manifestUrl).origin === origin
    ? offer
    : null;
}

/** The listing rebuilt from its checked fields only, or null when anything in it is out of shape. */
function validListing(
  value: unknown,
  pull: Pick<PullRecord, "exportId" | "origin">,
  allowLoopbackHttp: boolean,
): MoveListing | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const listing = value as Record<string, unknown>;
  const { mode, complete, encrypted, ageHeaderBase64 } = listing;
  if (
    listing.v !== 1 ||
    listing.exportId !== pull.exportId ||
    (mode !== "wholeSet" && mode !== "rollingWindow") ||
    typeof complete !== "boolean" ||
    typeof encrypted !== "boolean" ||
    (ageHeaderBase64 !== null &&
      (typeof ageHeaderBase64 !== "string" ||
        ageHeaderBase64.length > MAX_AGE_HEADER_BASE64 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(ageHeaderBase64))) ||
    !Array.isArray(listing.offers) ||
    listing.offers.length > MAX_BACKUP_PARTS
  ) {
    return null;
  }
  const summary = validSummary(listing.summary);
  if (!summary) {
    return null;
  }
  const parts = new Set<number>();
  const setIds = new Set<string>();
  const offers: MoveListing["offers"] = [];
  for (const entry of listing.offers as unknown[]) {
    const { part, offer: raw } = (entry && typeof entry === "object" ? entry : {}) as {
      part?: unknown;
      offer?: unknown;
    };
    if (
      typeof part !== "number" ||
      !Number.isSafeInteger(part) ||
      part < 1 ||
      part > MAX_BACKUP_PARTS ||
      parts.has(part)
    ) {
      return null;
    }
    const offer = validSetOffer(raw, pull.origin, allowLoopbackHttp);
    if (!offer || setIds.has(offer.setId)) {
      return null;
    }
    parts.add(part);
    setIds.add(offer.setId);
    offers.push({ part, offer });
  }
  let manifestOffer: TransferOffer | null = null;
  if (listing.manifestOffer !== null) {
    manifestOffer = validSetOffer(listing.manifestOffer, pull.origin, allowLoopbackHttp);
    if (!manifestOffer || setIds.has(manifestOffer.setId)) {
      return null;
    }
  }
  return {
    v: 1,
    exportId: pull.exportId,
    mode,
    complete,
    encrypted,
    ageHeaderBase64,
    summary,
    offers,
    manifestOffer,
  };
}

export type PullPreflightOptions = {
  /**
   * When true (agent pull / merge by pull, D-1207), `not_fresh` is refused
   * only if the archive is instance-only (carries `instance` and no mergeable
   * entities). Page pulls leave this false so the page's restore flow is unchanged.
   */
  allowMerge?: boolean;
};

/**
 * True when the listing's summary carries the `instance` entity and zero
 * mergeable entities besides it (nothing to merge into an Arc in use).
 */
export function isInstanceOnlySummary(summary: ManifestSummaryV7): boolean {
  if (!summary.hasInstanceEntity) {
    return false;
  }
  return !Object.entries(summary.counts).some(
    ([type, count]) => type !== INSTANCE_ENTITY_TYPE && typeof count === "number" && count > 0,
  );
}

export class MovePullError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: MoveRefusalDetail | null = null,
    /** Every check that failed, when `confirm` is refused by the checks. */
    readonly blockers: PreviewBlocker[] = [],
  ) {
    super(message);
    this.name = "MovePullError";
  }
}

/** Whether the import this pull feeds was cancelled (`backup.import.cancel`). */
function importCancelled(importId: string): boolean {
  return getImport(importId)?.status === "cancelled";
}

/** A log-grade sentence for a check that stops a pull; the UI words each code. */
/** The checks a pull runs before any part moves that can fail to run (`check_failed`). */
type PreviewCheck = "space" | "fresh" | "passphrase";

function blockerMessage(code: PreviewBlocker["code"]): string {
  switch (code) {
    case "too_new":
      return "This backup is from a newer version of Player One. Update this instance first.";
    case "wont_fit":
      return "This instance has not got room for this backup.";
    case "not_fresh":
      return "A full restore needs a new, empty instance.";
    case "passphrase_required":
      return "Enter the backup's passphrase first.";
    case "check_failed":
      return "Player One could not check that this instance can take this backup. Try again in a moment.";
    default:
      return "This backup cannot be restored here.";
  }
}

export class MovePuller {
  private polling: Promise<void> | null = null;
  /** Sets whose `accept` is still running, with the pull they are for: counted as open before their row exists. */
  private readonly accepting = new Map<string, string>();

  constructor(private readonly ctx: MovePullContext) {}

  // -------------------------------------------------------------------------
  // The component's ports for the sets this instance pulls
  // -------------------------------------------------------------------------

  /** `signedFetch`: one signed request to the origin in the code, for a set this instance accepted. */
  async signedFetch(peerId: string, url: string, init: TransferFetchInit): Promise<Response> {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new TransferFetchRefusal("invalid_offer");
    }
    const setId = SET_ID_IN_PATH.exec(target.pathname)?.[1];
    const purpose = setId ? this.ctx.shared()?.component.status(setId)?.purpose : undefined;
    const ref = purpose ? parseMoveTransferPurpose(purpose) : null;
    const pull = ref ? this.pullFor(peerId, ref.exportId) : null;
    if (!pull?.signingKey || !pull.claim) {
      throw new TransferFetchRefusal("unauthorized");
    }
    if (target.origin !== pull.origin) {
      throw new TransferFetchRefusal("invalid_offer");
    }
    return await this.send(pull, url, init.method, init.body ?? null, init.signal, capsFor(init), init.headers);
  }

  /** `admitStorage`: the import's staging, through lane 3's admission. */
  async admitStorage(bytes: number, destination: string): Promise<TransferReservation | TransferRefusal> {
    const importId = parsePullDestination(destination);
    if (!importId || !getPull(importId)) {
      return { ok: false, reason: "destination_unavailable" };
    }
    const admitted = await this.ctx.deps().staging.admitStagingBytes(importId, bytes);
    if (!admitted.ok) {
      return { ok: false, reason: "storage_refused" };
    }
    return {
      release: admitted.reservation.release,
      // A recheck never reserves; with no demands it measures the ones admitted.
      revalidate: async () =>
        (await admitted.reservation.revalidate()).ok ? { ok: true } : { ok: false, reason: "storage_refused" },
    };
  }

  /** `tempRootFor`: a part being pulled is written inside its import's staging, never in the temp folder agents share. */
  tempRootFor(destination: string): string | undefined {
    const importId = parsePullDestination(destination);
    return importId ? this.ctx.deps().staging.pullPartialsDir(importId) : undefined;
  }

  /** `publish`: a verified part into the import's staging, counted in by lane 3. */
  async publish(p: {
    tempPath: string;
    relativePath: string;
    destination: string;
  }): Promise<{ publishedRef: string } | TransferRefusal> {
    const importId = parsePullDestination(p.destination);
    if (!importId || !getPull(importId)) {
      return { ok: false, reason: "destination_unavailable" };
    }
    const staged = await this.ctx.deps().staging.stageReceivedPart(importId, p.tempPath, p.relativePath);
    if (staged.ok) {
      return { publishedRef: staged.filename };
    }
    // A closed import will take nothing more; a part that is not this backup's, or fails the
    // prepared set's own digest, will not become one by being sent again. Both end the pull.
    log.warn(`evt=backup_pull_stage_refused import=${importId} code=${staged.code}`);
    return { ok: false, reason: staged.code === "import_closed" ? "destination_unavailable" : "invalid_manifest" };
  }

  /** Inbound events: settle the pull from the component's rows at once rather than on the next tick. */
  onEvent(event: TransferEvent): void {
    const ref = parseMoveTransferPurpose(event.purpose);
    if (!ref || event.direction !== "inbound") {
      return;
    }
    this.ctx.onActivity();
    if (event.type === "arrived" || event.type === "failed") {
      for (const pull of listActivePulls()) {
        if (pull.exportId === ref.exportId && pull.listing) {
          this.settle(pull, pull.listing);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // The RPCs
  // -------------------------------------------------------------------------

  async start(request: PullStartRequest, client: unknown): Promise<PullStartResponse> {
    const deps = this.ctx.deps();
    const reauth = await deps.verifyReauth(request.reauth, client);
    if (!reauth.ok) {
      throw new MovePullError(reauth.code, reauth.message);
    }
    const code = typeof request.code === "string" ? request.code : "";
    return await this.startForActor({ code, actor: reauth.userId });
  }

  /**
   * Claims a move code and creates a pull import in `awaitingConfirmation`
   * without checking a browser reauth proof. Callers must enforce their own
   * gate first (`start` verifies `ReauthProof`; `import_pull` enforces the
   * owner + inside-turn gate). Refusals before the listing succeeds create no
   * import record and no staging directory.
   */
  async startForActor(params: {
    code: string;
    actor: string;
    startedBySessionKey?: string | null;
  }): Promise<PullStartResponse> {
    const deps = this.ctx.deps();
    const shared = this.ctx.shared();
    if (!shared) {
      throw new MovePullError("unavailable", "Pulling is not available yet: this instance is still starting.");
    }
    const decoded = decodeMoveCode(params.code, { allowLoopbackHttp: shared.allowLoopbackHttp });
    if (!decoded.ok) {
      throw new MovePullError("invalid_code", "That is not a move code, or part of it is missing.");
    }
    const { fields } = decoded;
    if (fields.sourcePeerId === shared.localPeerId) {
      // The component's `self_transfer`, said before anything is claimed.
      throw new MovePullError("own_code", "This code was made on this instance. Paste it on the new instance instead.");
    }
    const now = this.ctx.now();
    const provisional: PullRecord = {
      importId: "pending",
      createdAt: now,
      createdBy: params.actor,
      origin: fields.origin,
      sourcePeerId: fields.sourcePeerId,
      exportId: fields.exportId,
      keyId: moveKeyId(fields.secret),
      signingKey: moveSigningKey(fields.secret).toString("hex"),
      claim: newMoveToken(),
      state: "claiming",
      refusal: null,
      refusalDetail: null,
      listing: null,
      updatedAt: now,
    };
    const answer = await this.fetchListing(provisional, {
      peerId: shared.localPeerId,
      label: this.ctx.label(),
    });
    if (!answer.ok) {
      throw new MovePullError(answer.refusal, refusalMessage(answer.refusal), answer.detail);
    }
    const { importId } = await deps.staging.createPullImport(
      params.actor,
      {
        exportId: fields.exportId,
        encrypted: answer.listing.encrypted,
      },
      params.startedBySessionKey ? { startedBySessionKey: params.startedBySessionKey } : undefined,
    );
    // Nothing moves yet: the operator (or agent preflight) sees the summary and the checks first (`confirm`).
    putPull({ ...provisional, importId, state: "awaitingConfirmation" });
    updatePull(importId, { listing: answer.listing }, now);
    return {
      importId,
      summary: answer.listing.summary,
      encrypted: answer.listing.encrypted,
      sourceHost: new URL(fields.origin).host,
    };
  }

  /**
   * The operator has seen the summary: the parts may move. Only from
   * `awaitingConfirmation`, and only while the checks pass: a pull never
   * moves, and never consumes a rolling window's parts, into an instance that
   * would then refuse the restore. Confirming a pull that is already moving
   * changes nothing.
   */
  async confirm(importId: string, options: PullPreflightOptions = {}): Promise<{ confirmed: true }> {
    const pull = getPull(importId);
    if (!pull) {
      throw new MovePullError("not_found", "There is no pull for that import.");
    }
    if (pull.state !== "awaitingConfirmation") {
      if (pull.state === "refused" || pull.state === "failed") {
        throw new MovePullError(pull.refusal ?? "failed", "This pull has stopped; paste a new code to start again.");
      }
      return { confirmed: true };
    }
    if (importCancelled(importId)) {
      this.end(pull, { state: "failed" });
      throw new MovePullError("cancelled", "This restore was cancelled.");
    }
    const preflight = await this.preflight(pull, options);
    if (preflight.blockers.length > 0) {
      const [first] = preflight.blockers;
      throw new MovePullError(first.code, blockerMessage(first.code), null, preflight.blockers);
    }
    updatePull(importId, { state: "waitingForParts" }, this.ctx.now());
    const moving = getPull(importId);
    if (moving?.listing) {
      this.acceptOffers(moving, moving.listing);
      this.settle(moving, moving.listing);
    }
    this.ctx.onActivity();
    return { confirmed: true };
  }

  /**
   * The checks a pull runs on the listing's summary and first `age` header
   * before any part moves: version, space, fresh (for a full restore, or for
   * an instance-only archive when `allowMerge` is set) and passphrase (for an
   * encrypted backup). Also what `backup.import.status` shows as the import's
   * preview while the pull awaits confirmation (`pullPreview`).
   */
  async preflight(
    pull: PullRecord,
    options: PullPreflightOptions = {},
  ): Promise<{ fresh: FreshCheckResult | null; blockers: PreviewBlocker[] }> {
    const listing = pull.listing;
    if (!listing) {
      return { fresh: null, blockers: [] };
    }
    const deps = this.ctx.deps();
    const { summary } = listing;
    const blockers: PreviewBlocker[] = [];
    if ((comparePlayerOneVersions(summary.sourceRuntimeVersion, VERSION) ?? 0) > 0) {
      blockers.push({
        code: "too_new",
        detail: { sourceRuntimeVersion: summary.sourceRuntimeVersion, runtimeVersion: VERSION },
      });
    }
    // A check that cannot run stops the pull as surely as one that fails: it
    // is a blocker of its own, saying which check and why, so the confirm
    // screen offers nothing to start and `confirm` refuses (fails closed).
    const checked = async <T>(check: PreviewCheck, run: () => Promise<T>): Promise<T | null> => {
      try {
        return await run();
      } catch (error) {
        blockers.push({
          code: "check_failed",
          detail: { check, message: error instanceof Error ? error.message : String(error) },
        });
        return null;
      }
    };
    // The parts land beside the data they restore, so the peak is both.
    const partBytes = listing.offers.reduce((sum, entry) => sum + (entry.offer.totalBytes ?? 0), 0);
    const neededBytes = summary.restoredBytes + partBytes;
    await checked("space", async () => {
      const fits = await deps.staging.checkImportFits(neededBytes);
      if (!fits.ok) {
        blockers.push({ code: "wont_fit", detail: { neededBytes, freeBytes: await deps.staging.stagingFreeBytes() } });
      }
    });
    const requiresFresh = summary.hasInstanceEntity && (!options.allowMerge || isInstanceOnlySummary(summary));
    const fresh = requiresFresh
      ? await checked("fresh", async () => await deps.freshCheck())
      : summary.hasInstanceEntity
        ? await deps.freshCheck().catch(() => null)
        : null;
    if (requiresFresh && fresh && !fresh.fresh) {
      blockers.push({ code: "not_fresh", detail: { findings: fresh.findings } });
    }
    if (listing.encrypted) {
      const unlocked = await checked("passphrase", async () => await deps.isImportUnlocked(pull.importId));
      if (unlocked === false) {
        blockers.push({ code: "passphrase_required", detail: null });
      }
    }
    return { fresh, blockers };
  }

  /** The import's preview while its pull awaits confirmation: the listing's summary and the checks. Null otherwise. */
  async preview(importId: string): Promise<ImportPreviewSummary | null> {
    const pull = getPull(importId);
    if (!pull?.listing || pull.state !== "awaitingConfirmation") {
      return null;
    }
    const { fresh, blockers } = await this.preflight(pull);
    const fullRestore = pull.listing.summary.hasInstanceEntity;
    return {
      summary: pull.listing.summary,
      fullRestore,
      fresh,
      blockers,
      // Counted by the real preview, once the parts are here.
      counts: { new: 0, collision: 0, missingDep: 0 },
      projectMappings: [],
      requiresTargetProject: false,
      projects: [],
      // Read from the instance part by the real preview, once the parts are here.
      brings: [],
      leftBehind: [],
      leftBehindCount: 0,
      // Before the parts are here, every built-in item this instance has: a
      // backup of a whole instance carries its own. The real preview narrows
      // it to what the restore's plan writes over.
      replacesBuiltIns: fullRestore ? await this.ctx.deps().replacedBuiltIns() : null,
    };
  }

  status(importId: string): PullStatusResponse | null {
    const pull = getPull(importId);
    if (!pull) {
      return null;
    }
    return {
      importId,
      state: pull.state,
      parts: this.partStatuses(pull),
      refusal: pull.refusal,
      refusalDetail: pull.refusalDetail,
    };
  }

  /**
   * The import this pull feeds was cancelled (`backup.import.cancel`): the pull
   * ends at once, whatever its state. One still awaiting confirmation has
   * accepted no set, so its derived key and claim token are blanked now; a
   * moving one's go once its sets have settled, as for any ended pull.
   */
  importCancelled(importId: string): void {
    const pull = getPull(importId);
    if (!pull || ENDED_PULL_STATES.has(pull.state)) {
      return;
    }
    this.end(pull, { state: "failed" });
    if (pull.state === "awaitingConfirmation") {
      forgetPullKeys(importId);
    } else {
      this.ctx.onActivity();
    }
  }

  // -------------------------------------------------------------------------
  // The loop
  // -------------------------------------------------------------------------

  hasActivePulls(): boolean {
    return listActivePulls().length > 0;
  }

  /** Whether the timer still has work here: an open pull, or an ended one whose key is not forgotten yet. */
  needsTicks(): boolean {
    return this.hasActivePulls() || listEndedPullsHoldingKeys().length > 0;
  }

  /** Ask every open pull's listing again, accept what is new and settle, then forget spent keys. One pass at a time; never throws. */
  pollAll(): Promise<void> {
    this.polling ??= (async () => {
      for (const pull of listActivePulls()) {
        try {
          await this.poll(pull);
        } catch {
          log.warn(`evt=backup_pull_poll_failed import=${pull.importId}`);
        }
      }
      try {
        this.forgetSpentKeys();
      } catch {
        log.warn("evt=backup_pull_forget_failed");
      }
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async poll(pull: PullRecord): Promise<void> {
    if (importCancelled(pull.importId)) {
      // Cancelled through `backup.import.cancel`: stop fetching, and say so on the pull.
      this.end(pull, { state: "failed" });
      return;
    }
    const answer = await this.fetchListing(pull);
    const now = this.ctx.now();
    if (!answer.ok) {
      const unreachableTooLong = answer.retryable && now - pull.updatedAt > PULL_GIVES_UP_AFTER_MS;
      if (!answer.retryable || unreachableTooLong) {
        this.end(pull, { state: "refused", refusal: answer.refusal, refusalDetail: answer.detail });
      }
      // Unreachable for now: the pull stays open and the next tick asks again.
      return;
    }
    updatePull(pull.importId, { listing: answer.listing }, now);
    this.acceptOffers(pull, answer.listing);
    this.settle(pull, answer.listing);
  }

  private acceptOffers(pull: PullRecord, listing: MoveListing): void {
    const shared = this.ctx.shared();
    if (!shared) {
      return;
    }
    const fromPeerId = moveTargetSidePeerId(pull.sourcePeerId);
    const destination = pullDestination(pull.importId);
    const entries: Array<{ part: number | "manifest"; offer: TransferOffer }> = [...listing.offers];
    if (listing.manifestOffer) {
      entries.push({ part: "manifest", offer: listing.manifestOffer });
    }
    let open = this.openSets(pull);
    for (const entry of entries) {
      const { setId } = entry.offer;
      if (this.accepting.has(setId) || shared.component.status(setId)) {
        continue;
      }
      if (open >= MOVE_PULL_MAX_OPEN_SETS) {
        // The rest wait for a later listing, once a part here has arrived.
        break;
      }
      open++;
      this.accepting.set(setId, pull.importId);
      void shared.component
        .accept({
          fromPeerId,
          offer: entry.offer,
          purpose: moveTransferPurpose(setRef(pull.exportId, entry.part)),
          destination,
        })
        .then(
          (accepted) => {
            if (!accepted.ok) {
              log.warn(
                `evt=backup_pull_offer_refused import=${pull.importId} part=${entry.part} reason=${accepted.reason}`,
              );
            }
          },
          () => log.warn(`evt=backup_pull_offer_refused import=${pull.importId} part=${entry.part}`),
        )
        .finally(() => this.accepting.delete(setId));
    }
  }

  /** This pull's sets that are offered or fetching, from the component's rows as A2A counts a peer's, and those being accepted. */
  private openSets(pull: PullRecord): number {
    const open = new Set<string>();
    const shared = this.ctx.shared();
    for (const set of shared?.component.list({
      peerId: moveTargetSidePeerId(pull.sourcePeerId),
      direction: "inbound",
      active: true,
      summary: true,
    }) ?? []) {
      if (
        (set.state === "offered" || set.state === "fetching") &&
        parseMoveTransferPurpose(set.purpose)?.exportId === pull.exportId
      ) {
        open.add(set.setId);
      }
    }
    for (const [setId, importId] of this.accepting) {
      if (importId === pull.importId) {
        open.add(setId);
      }
    }
    return open.size;
  }

  /**
   * Blank the derived key and claim token of every ended pull none of whose
   * sets still needs them: nothing offered or fetching, and no receipt still
   * owed to the old instance.
   */
  forgetSpentKeys(): void {
    const shared = this.ctx.shared();
    if (!shared) {
      return;
    }
    for (const pull of listEndedPullsHoldingKeys()) {
      // The component's own "active": retryable receiving work, or a receipt with attempts left.
      const stillNeeded = shared.component
        .list({
          peerId: moveTargetSidePeerId(pull.sourcePeerId),
          direction: "inbound",
          active: true,
          summary: true,
        })
        .some((set) => parseMoveTransferPurpose(set.purpose)?.exportId === pull.exportId);
      if (!stillNeeded) {
        forgetPullKeys(pull.importId);
      }
    }
  }

  /** The pull's state from the listing and the component's own rows. An ended pull stays ended. */
  private settle(pull: PullRecord, listing: MoveListing): void {
    const shared = this.ctx.shared();
    if (!shared) {
      return;
    }
    const statuses = this.setStatuses(pull);
    const now = this.ctx.now();
    // A set that failed for a reason a fresh offer can cure (a break, a busy or restarting old instance,
    // a corrupted range) is offered again by the old instance, and the next listing brings it.
    const failed = [...statuses.entries()].find(
      ([, status]) =>
        (status.state === "failed" || status.state === "cancelled") && ENDS_THE_PULL.has(failureReason(status)),
    );
    if (failed) {
      // One part cannot arrive, so the backup cannot be restored: stop fetching the rest.
      const [part, status] = failed;
      const refusal = refusalForFailure(failureReason(status));
      const detail =
        refusal === "part_too_large" && part !== "manifest" ? { partNumber: part, bytes: status.bytesTotal } : null;
      this.end(pull, refusal ? { state: "refused", refusal, refusalDetail: detail } : { state: "failed" });
      return;
    }
    const partsListed = listing.offers.length;
    const allParts = listing.offers.every((entry) => statuses.get(entry.part)?.state === "arrived");
    const manifestArrived = statuses.get("manifest")?.state === "arrived";
    let state: PullState;
    if (listing.complete && allParts && manifestArrived && partsListed > 0) {
      state = "pulled";
    } else if ([...statuses.values()].some((status) => status.state === "fetching")) {
      state = "pulling";
    } else {
      state = "waitingForParts";
    }
    if (state !== pull.state) {
      updatePull(pull.importId, { state }, now);
      if (state === "pulled") {
        const rec = getImport(pull.importId);
        if (rec?.status === "staged" && rec.createdBy.startsWith("agent:")) {
          this.ctx.deps().staging.onPullStaged?.(pull.importId);
        }
      }
    }
  }

  /**
   * The pull ends: record why, stop every set still fetching, and close the
   * import it was feeding, so no restore waits for parts that will not come.
   */
  private end(
    pull: PullRecord,
    outcome: { state: "failed" } | { state: "refused"; refusal: MoveRefusal; refusalDetail: MoveRefusalDetail | null },
  ): void {
    updatePull(pull.importId, outcome, this.ctx.now());
    for (const status of this.setStatuses(pull).values()) {
      if (status.state === "offered" || status.state === "fetching") {
        void this.ctx.shared()?.component.cancel(status.setId);
      }
    }
    const record = getImport(pull.importId);
    if (record?.status === "uploading") {
      const error = outcome.state === "refused" ? `pull refused: ${outcome.refusal}` : "pull failed";
      updateImportStatus(pull.importId, "failed", { error });
      emitImportEvent({ kind: "settled", importId: pull.importId, status: "failed", phase: "done" });
      void notifyBackupJobEnded({ kind: "import", id: pull.importId, outcome: "failed", error });
      // A failed import needs its passphrase no longer. Loaded on use: the
      // unlock reads staged parts through the zip reader, which the gateway's
      // eager graph must not carry (gateway/gateway-eager-graph.test.ts).
      const { importId } = pull;
      void import("../import-unlock.js").then(({ forgetImportUnlock }) => forgetImportUnlock(importId));
    }
  }

  private setStatuses(pull: PullRecord): Map<number | "manifest", TransferStatus> {
    const shared = this.ctx.shared();
    const statuses = new Map<number | "manifest", TransferStatus>();
    if (!shared || !pull.listing) {
      return statuses;
    }
    const entries: Array<{ part: number | "manifest"; setId: string }> = pull.listing.offers.map((entry) => ({
      part: entry.part,
      setId: entry.offer.setId,
    }));
    if (pull.listing.manifestOffer) {
      entries.push({ part: "manifest", setId: pull.listing.manifestOffer.setId });
    }
    const peerId = moveTargetSidePeerId(pull.sourcePeerId);
    for (const entry of entries) {
      // Only this pull's own set: that part's purpose, from the old instance, whatever id the listing named.
      const status = shared.component
        .list({ purpose: moveTransferPurpose(setRef(pull.exportId, entry.part)), peerId, direction: "inbound" })
        .find((set) => set.setId === entry.setId);
      if (status) {
        statuses.set(entry.part, status);
      }
    }
    return statuses;
  }

  private partStatuses(pull: PullRecord): ImportPartStatus[] {
    const statuses = this.setStatuses(pull);
    return (pull.listing?.offers ?? [])
      .map((entry): ImportPartStatus => {
        const status = statuses.get(entry.part);
        return {
          partNumber: entry.part,
          bytesDone: status?.bytesDone ?? 0,
          bytes: status?.bytesTotal ?? entry.offer.totalBytes ?? null,
          state:
            status?.state === "arrived"
              ? "received"
              : status?.state === "fetching"
                ? "receiving"
                : status && ["failed", "revoked", "cancelled"].includes(status.state)
                  ? "failed"
                  : "waiting",
        };
      })
      .toSorted((a, b) => a.partNumber - b.partNumber);
  }

  /** The newest pull of this export from the old instance a peer id names. */
  private pullFor(peerId: string, exportId: string): PullRecord | null {
    if (!peerId.startsWith("move:")) {
      return null;
    }
    return findPull(peerId.slice("move:".length), exportId);
  }

  // -------------------------------------------------------------------------
  // The wire
  // -------------------------------------------------------------------------

  private async fetchListing(
    pull: PullRecord,
    puller?: { peerId: string; label: string | null },
  ): Promise<ListingResult> {
    const url = `${pull.origin}${MOVE_LISTING_ROUTE_PREFIX}${pull.exportId}`;
    let response: Response;
    try {
      response = await this.send(
        pull,
        url,
        "GET",
        null,
        AbortSignal.timeout(LISTING_CAPS.totalMs),
        LISTING_CAPS,
        {},
        puller,
      );
    } catch (error) {
      if (error instanceof TransferFetchRefusal) {
        return { ok: false, refusal: "unreachable", detail: null, retryable: false };
      }
      return { ok: false, refusal: "unreachable", detail: null, retryable: true };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { ok: false, refusal: "unreachable", detail: null, retryable: true };
    }
    if (response.status === 200) {
      const listing = validListing(body, pull, this.ctx.shared()?.allowLoopbackHttp === true);
      return listing ? { ok: true, listing } : { ok: false, refusal: "unreachable", detail: null, retryable: false };
    }
    const error = (body as { error?: unknown } | null)?.error;
    if (typeof error === "string" && REFUSALS_FROM_THE_OLD_INSTANCE.has(error)) {
      const raw = (body as { detail?: { partNumber?: unknown; bytes?: unknown } }).detail;
      const detail =
        raw && Number.isSafeInteger(raw.partNumber) && Number.isSafeInteger(raw.bytes)
          ? { partNumber: raw.partNumber as number, bytes: raw.bytes as number }
          : null;
      return { ok: false, refusal: error as MoveRefusal, detail, retryable: false };
    }
    // Anything else (starting up, a proxy's error page) is the old instance not answering yet.
    return { ok: false, refusal: "unreachable", detail: null, retryable: true };
  }

  /** One signed request to the pinned origin, through the guard. */
  private async send(
    pull: PullRecord,
    url: string,
    method: "GET" | "HEAD" | "POST",
    body: Buffer | null,
    signal: AbortSignal,
    caps: A2aOutboundCaps,
    headers: Record<string, string> = {},
    puller?: { peerId: string; label: string | null },
  ): Promise<Response> {
    const shared = this.ctx.shared();
    const guarded = createA2aGuardedFetch({
      destination: { origin: pull.origin, personApprovedOrigin: shared?.allowLoopbackHttp === true },
      caps,
      ...(this.ctx.fetchImpl ? { fetchImpl: this.ctx.fetchImpl } : {}),
      auditContext: "backup-move",
    });
    const signed = signMoveRequest({
      key: Buffer.from(pull.signingKey, "hex"),
      keyId: pull.keyId,
      method,
      url,
      claim: pull.claim,
      body,
      now: this.ctx.now(),
      ...(puller ? { puller } : {}),
    });
    try {
      return await guarded(url, {
        method,
        headers: { ...headers, ...signed },
        ...(body && method === "POST" ? { body: new Uint8Array(body) } : {}),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (error instanceof A2aOutboundBlockedError) {
        // The guard refuses this address every time it is asked.
        throw new TransferFetchRefusal("unauthorized");
      }
      throw error;
    }
  }
}

/** A pull in one of these never moves again. */
const ENDED_PULL_STATES: ReadonlySet<PullState> = new Set<PullState>(["pulled", "refused", "failed"]);

/** Failures no new offer of the same part can cure: the pull ends on them. */
const ENDS_THE_PULL: ReadonlySet<TransferRefusalToken> = new Set<TransferRefusalToken>([
  "revoked",
  "unauthorized",
  "expired",
  "file_too_large",
  "storage_refused",
  "destination_unavailable",
  "invalid_offer",
  "invalid_manifest",
  "unsafe_path",
  "self_transfer",
  "content_missing",
  "cancelled",
]);

function failureReason(status: TransferStatus): TransferRefusalToken {
  return status.reason ?? status.files.find((file) => file.reason)?.reason ?? "unavailable";
}

function setRef(exportId: string, part: number | "manifest"): MoveSetRef {
  return part === "manifest" ? { exportId, part } : { exportId, part };
}

/** What a set's terminal failure means to the person pulling, or null for a plain failure. */
function refusalForFailure(reason: TransferRefusalToken): MoveRefusal | null {
  switch (reason) {
    case "revoked":
    case "unauthorized":
      return "revoked";
    case "expired":
      return "expired";
    case "file_too_large":
      return "part_too_large";
    default:
      return null;
  }
}

/** A log-grade sentence for an RPC error; the UI and the skill word each code for the person. */
function refusalMessage(refusal: MoveRefusal): string {
  switch (refusal) {
    case "invalid_code":
      return "The old instance does not recognise this code. Ask for a new code on the old instance.";
    case "expired":
      return "This code has expired. Ask for a new code on the old instance.";
    case "revoked":
      return "This code was revoked on the old instance. Ask for a new code there.";
    case "already_claimed":
      return "Another instance has already used this code. Ask for a new code on the old instance.";
    case "own_code":
      return "This code was made on this instance. Paste it on the new instance instead.";
    case "no_public_address":
      return "The old instance has no public address. Download the backup there instead.";
    case "part_too_large":
      return "Part of this backup is larger than a move can carry. Download the backup on the old instance instead.";
    case "unreachable":
      return "Can't reach the old instance. Check it is running and try again.";
    case "too_new":
      return "This backup is from a newer version of Player One. Update this instance first.";
  }
}
