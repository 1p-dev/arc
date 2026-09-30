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
 */

import { a2aDownloadCaps } from "../../a2a/files/transfer-contract.js";
import { A2aOutboundBlockedError, createA2aGuardedFetch, type A2aOutboundCaps } from "../../a2a/outbound-fetch.js";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import {
  TransferFetchRefusal,
  type TransferEvent,
  type TransferFetchInit,
  type TransferRefusal,
  type TransferRefusalToken,
  type TransferReservation,
  type TransferStatus,
} from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  MOVE_LISTING_ROUTE_PREFIX,
  decodeMoveCode,
  moveTargetSidePeerId,
  moveTransferPurpose,
  parseMoveTransferPurpose,
  type ImportPartStatus,
  type MoveListing,
  type MoveRefusal,
  type MoveRefusalDetail,
  type MoveSetRef,
  type PullStartRequest,
  type PullStartResponse,
  type PullState,
  type PullStatusResponse,
} from "../full-contracts.js";
import { moveKeyId, moveSigningKey, newMoveToken, signMoveRequest } from "./auth.js";
import type { BackupMoveDeps } from "./deps.js";
import { parsePullDestination, pullDestination } from "./handles.js";
import { findPull, getPull, listActivePulls, putPull, updatePull, type PullRecord } from "./store.js";

const log = createSubsystemLogger("backup-move");

/** A listing is a small JSON answer; a whole backup's offers stay far below this. */
const LISTING_CAPS: A2aOutboundCaps = { totalMs: 20_000, maxBytes: 1024 * 1024 };
/** A manifest GET, a HEAD and a receipt POST. The component reads at most its own 16 MiB. */
const TRANSFER_JSON_CAPS: A2aOutboundCaps = { totalMs: 60_000, maxBytes: 16 * 1024 * 1024 };
/** How long a pull keeps asking an old instance that does not answer before it says it cannot reach it. */
export const PULL_GIVES_UP_AFTER_MS = 2 * 60 * 60 * 1000;
/** Parts a listing may name; a real backup has a few dozen. */
const MAX_LISTED_PARTS = 2_000;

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

function validListing(value: unknown, exportId: string): MoveListing | null {
  const listing = value as MoveListing | null;
  if (
    !listing ||
    typeof listing !== "object" ||
    listing.v !== 1 ||
    listing.exportId !== exportId ||
    (listing.mode !== "wholeSet" && listing.mode !== "rollingWindow") ||
    typeof listing.complete !== "boolean" ||
    typeof listing.encrypted !== "boolean" ||
    (listing.ageHeaderBase64 !== null && typeof listing.ageHeaderBase64 !== "string") ||
    !listing.summary ||
    typeof listing.summary !== "object" ||
    !Array.isArray(listing.offers) ||
    listing.offers.length > MAX_LISTED_PARTS
  ) {
    return null;
  }
  const parts = new Set<number>();
  for (const entry of listing.offers) {
    if (
      !entry ||
      !Number.isSafeInteger(entry.part) ||
      entry.part < 1 ||
      entry.part > MAX_LISTED_PARTS ||
      parts.has(entry.part) ||
      !entry.offer ||
      typeof entry.offer !== "object"
    ) {
      return null;
    }
    parts.add(entry.part);
  }
  return listing;
}

export class MovePullError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: MoveRefusalDetail | null = null,
  ) {
    super(message);
    this.name = "MovePullError";
  }
}

export class MovePuller {
  private polling: Promise<void> | null = null;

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
    if (!pull) {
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
    return await this.ctx.deps().staging.admitStagingBytes(importId, bytes);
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
    return staged.ok ? { publishedRef: staged.filename } : staged;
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
    const actor = reauth.userId;
    const shared = this.ctx.shared();
    if (!shared) {
      throw new MovePullError("unavailable", "Pulling is not available yet: this instance is still starting.");
    }
    const code = typeof request.code === "string" ? request.code : "";
    const decoded = decodeMoveCode(code, { allowLoopbackHttp: shared.allowLoopbackHttp });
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
      createdBy: actor,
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
    const { importId } = await deps.staging.createPullImport(actor);
    putPull({ ...provisional, importId, state: "waitingForParts" });
    updatePull(importId, { listing: answer.listing }, now);
    const pull = getPull(importId);
    if (pull) {
      this.acceptOffers(pull, answer.listing);
      this.settle(pull, answer.listing);
    }
    this.ctx.onActivity();
    return { importId, summary: answer.listing.summary, encrypted: answer.listing.encrypted };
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

  // -------------------------------------------------------------------------
  // The loop
  // -------------------------------------------------------------------------

  hasActivePulls(): boolean {
    return listActivePulls().length > 0;
  }

  /** Ask every open pull's listing again, accept what is new and settle. One pass at a time; never throws. */
  pollAll(): Promise<void> {
    this.polling ??= (async () => {
      for (const pull of listActivePulls()) {
        try {
          await this.poll(pull);
        } catch {
          log.warn(`evt=backup_pull_poll_failed import=${pull.importId}`);
        }
      }
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async poll(pull: PullRecord): Promise<void> {
    const answer = await this.fetchListing(pull);
    const now = this.ctx.now();
    if (!answer.ok) {
      const unreachableTooLong = answer.retryable && now - pull.updatedAt > PULL_GIVES_UP_AFTER_MS;
      if (!answer.retryable || unreachableTooLong) {
        updatePull(pull.importId, { state: "refused", refusal: answer.refusal, refusalDetail: answer.detail }, now);
        for (const status of this.setStatuses(pull).values()) {
          if (status.state === "offered" || status.state === "fetching") {
            void this.ctx.shared()?.component.cancel(status.setId);
          }
        }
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
    const entries: Array<{ part: number | "manifest"; offer: unknown }> = [...listing.offers];
    if (listing.manifestOffer) {
      entries.push({ part: "manifest", offer: listing.manifestOffer });
    }
    for (const entry of entries) {
      const setId = (entry.offer as { setId?: unknown }).setId;
      if (typeof setId === "string" && shared.component.status(setId)) {
        continue;
      }
      void shared.component
        .accept({
          fromPeerId,
          offer: entry.offer,
          purpose: moveTransferPurpose(setRef(pull.exportId, entry.part)),
          destination,
        })
        .then((accepted) => {
          if (!accepted.ok) {
            log.warn(
              `evt=backup_pull_offer_refused import=${pull.importId} part=${entry.part} reason=${accepted.reason}`,
            );
          }
        });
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
      for (const status of statuses.values()) {
        if (status.state === "offered" || status.state === "fetching") {
          void shared.component.cancel(status.setId);
        }
      }
      const [part, status] = failed;
      const refusal = refusalForFailure(failureReason(status));
      const detail =
        refusal === "part_too_large" && part !== "manifest" ? { partNumber: part, bytes: status.bytesTotal } : null;
      updatePull(
        pull.importId,
        refusal ? { state: "refused", refusal, refusalDetail: detail } : { state: "failed" },
        now,
      );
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
    }
  }

  private setStatuses(pull: PullRecord): Map<number | "manifest", TransferStatus> {
    const shared = this.ctx.shared();
    const statuses = new Map<number | "manifest", TransferStatus>();
    if (!shared || !pull.listing) {
      return statuses;
    }
    const entries: Array<{ part: number | "manifest"; setId: unknown }> = pull.listing.offers.map((entry) => ({
      part: entry.part,
      setId: (entry.offer as { setId?: unknown }).setId,
    }));
    if (pull.listing.manifestOffer) {
      entries.push({ part: "manifest", setId: pull.listing.manifestOffer.setId });
    }
    for (const entry of entries) {
      const status = typeof entry.setId === "string" ? shared.component.status(entry.setId) : null;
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
      const listing = validListing(body, pull.exportId);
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
      return "This backup is from a newer version of Easy. Update this instance first.";
  }
}
