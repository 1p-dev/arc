/**
 * The OLD instance's half of a move: issue a code, answer the signed listing,
 * offer each prepared part as its own set, and serve those sets to the one
 * puller that claimed the code.
 *
 * ONE SET PER PART. The component hashes every file when it is offered, so a
 * set can only be offered once its files exist and a rolling window cannot be
 * one set. Each part is therefore offered as it becomes ready, under its own
 * purpose (`backup-move`, ref `<exportId>:<n>`) and with that ref as the
 * component's own `ref`, so offering it again returns the same set; the
 * prepared-set manifest is one more set once the backup is complete. A
 * receipt confirming a part tells lane 3 (`confirmPartDelivered`), which is
 * what lets the rolling window delete that part and write the next.
 *
 * THE LISTING IS WHERE THE OFFERS TRAVEL. The component delivers files, never
 * offers, so `GET /__jobs__/backup-move/<exportId>`, signed with the code,
 * returns the offers made so far, the summary and the first `age` header, and
 * its first call claims the code for the caller (`listing-route.ts`).
 *
 * WHO MAY BE SERVED, asked on every request: the holder of this export's
 * current code (`code:<key id>`), with the claim token the first puller
 * presented, while the code is not revoked, the move not refused and not
 * older than `MOVE_SENDING_HORIZON_MS`. Revoking the code revokes its sets in
 * the component, which also cuts a part still streaming. A move whose every
 * part and manifest are confirmed has its sets revoked the same way: nothing
 * is served after done, nor once the export is deleted, expired or failed.
 *
 * HOW MUCH AT ONCE: at most `MOVE_MAX_OPEN_FILES` of one move's files are
 * open together, across all its sets (the ranges being served and the offer's
 * own hashing). The component allows several ranges per set, and each part is
 * a set, so without this one puller could hold many long streams at once. A
 * request past the bound is answered as a passing interruption, which the
 * puller retries; the component and A2A are unchanged.
 */

import type { EventEmitter } from "node:events";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import {
  LIMITS,
  type TransferEvent,
  type TransferOffer,
  type TransferPurpose,
  type TransferRefusal,
  type TransferSource,
} from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { VERSION } from "../../version.js";
import {
  MOVE_CODE_TTL_MS,
  encodeMoveCode,
  formatPreparedSetManifestFileName,
  isValidMoveOrigin,
  moveTransferPurpose,
  parseMoveTransferPurpose,
  parsePartFileName,
  type ExportStatusResponse,
  type MoveAvailabilityResponse,
  type MoveIssueRequest,
  type MoveIssueResponse,
  type MoveListing,
  type MovePartStatus,
  type MoveRefusalDetail,
  type MoveSetRef,
  type MoveSourceState,
  type MoveStatusResponse,
} from "../full-contracts.js";
import {
  MoveNonceCache,
  moveClaimDigest,
  moveKeyId,
  moveSigningKey,
  newMoveToken,
  verifyMoveRequest,
  type VerifiedMoveRequest,
} from "./auth.js";
import { BackupMoveUnavailableError, type BackupMoveDeps, type PreparedSetEvent } from "./deps.js";
import { MoveSourceError } from "./errors.js";
import { moveSourceRef, parseMoveSourceRef } from "./handles.js";
import {
  MOVE_SENDING_HORIZON_MS,
  claimMove,
  getMove,
  getMoveByKeyId,
  listClaimedLiveMoves,
  putMove,
  refuseMove,
  revokeMove,
  setMoveAgeHeader,
  type MoveRecord,
} from "./store.js";

const log = createSubsystemLogger("backup-move");

export type MoveSourceContext = {
  shared(): SharedInstanceTransfer | null;
  deps(): BackupMoveDeps;
  now(): number;
};

/** The listing route's answer: a status and a JSON body. */
export type MoveListingAnswer =
  | { status: 200; body: MoveListing }
  | { status: number; body: { error: string; detail?: MoveRefusalDetail } };

const peerOf = (move: Pick<MoveRecord, "keyId">) => `code:${move.keyId}`;
/** Whether a move is past the time it may still send anything, claimed or not. */
const pastSendingHorizon = (move: Pick<MoveRecord, "createdAt">, now: number) =>
  now >= move.createdAt + MOVE_SENDING_HORIZON_MS;
const PART_ON_DISK = new Set(["ready", "downloaded"]);
/** Files of one move open at once. A puller keeps at most `MOVE_PULL_MAX_OPEN_SETS` (4) sets of one file each open; this leaves room for its retries. */
export const MOVE_MAX_OPEN_FILES = 8;
const LIVE_SET_STATES = new Set(["offered", "fetching", "arrived"]);

export class MoveSource {
  private readonly nonces = new MoveNonceCache();
  private readonly offering = new Map<string, Promise<void>>();
  /** Files open per export: its code is one peer, so this is that peer's. */
  private readonly openFiles = new Map<string, number>();

  constructor(private readonly ctx: MoveSourceContext) {}

  // -------------------------------------------------------------------------
  // Authority: the component's ports for the sets this instance offers
  // -------------------------------------------------------------------------

  /** Who signed this request. Revoked codes still authenticate, so `mayServe` can answer `revoked`. */
  verify(
    req: Parameters<typeof verifyMoveRequest>[0],
    body: Buffer | null,
  ): { request: VerifiedMoveRequest; move: MoveRecord } | null {
    const request = verifyMoveRequest(req, body, {
      keyFor: (keyId) => {
        const move = getMoveByKeyId(keyId);
        return move ? Buffer.from(move.signingKey, "hex") : null;
      },
      nonces: this.nonces,
      now: this.ctx.now(),
    });
    const move = request ? getMoveByKeyId(request.keyId) : null;
    return request && move ? { request, move } : null;
  }

  /** `verifyRequest` for the transfer route: a signed request from the puller that claimed the code. */
  async verifyTransferRequest(
    req: Parameters<typeof verifyMoveRequest>[0],
    body: Buffer | null,
  ): Promise<{ ok: true; peerId: string } | { ok: false }> {
    const verified = this.verify(req, body);
    if (!verified?.move.claimDigest || moveClaimDigest(verified.request.claim) !== verified.move.claimDigest) {
      return { ok: false };
    }
    return { ok: true, peerId: verified.request.peerId };
  }

  /** `mayServe`, on every manifest, range, HEAD and receipt request. */
  mayServe(q: { peerId: string; purpose: TransferPurpose }): boolean {
    const ref = parseMoveTransferPurpose(q.purpose);
    const move = ref ? getMove(ref.exportId) : null;
    return Boolean(
      move &&
      q.peerId === peerOf(move) &&
      move.claimDigest !== null &&
      move.revokedAt === null &&
      move.refusal === null &&
      !pastSendingHorizon(move, this.ctx.now()),
    );
  }

  /**
   * `openSource`: a prepared part or the prepared-set manifest, read-only.
   * Missing is permanent; a throw is retried, which is how a move already
   * holding `MOVE_MAX_OPEN_FILES` files open is answered. The file counts as
   * open until the component closes its handle.
   */
  async openSource(sourceRef: string): Promise<TransferSource | TransferRefusal> {
    const ref = parseMoveSourceRef(sourceRef);
    if (!ref) {
      return { ok: false, reason: "content_missing" };
    }
    const open = this.openFiles.get(ref.exportId) ?? 0;
    if (open >= MOVE_MAX_OPEN_FILES) {
      throw new Error("backup_move_busy");
    }
    this.openFiles.set(ref.exportId, open + 1);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        const left = (this.openFiles.get(ref.exportId) ?? 1) - 1;
        if (left > 0) {
          this.openFiles.set(ref.exportId, left);
        } else {
          this.openFiles.delete(ref.exportId);
        }
      }
    };
    let opened: Awaited<ReturnType<BackupMoveDeps["preparedSet"]["openPreparedPart"]>>;
    try {
      const { preparedSet } = this.ctx.deps();
      opened =
        ref.part === "manifest"
          ? await preparedSet.openPreparedSetManifest(ref.exportId)
          : await preparedSet.openPreparedPart(ref.exportId, ref.part);
    } catch (error) {
      release();
      throw error;
    }
    if (!opened) {
      release();
      return { ok: false, reason: "content_missing" };
    }
    // A `FileHandle` is an event emitter and says `close` once closed (Node's types omit it).
    (opened.handle as unknown as EventEmitter).once("close", release);
    return { handle: opened.handle };
  }

  /** Outbound events: a confirmed part lets the rolling window move on. */
  onEvent(event: TransferEvent): void {
    const ref = parseMoveTransferPurpose(event.purpose);
    if (!ref || event.type !== "arrived") {
      return;
    }
    const move = getMove(ref.exportId);
    if (ref.part !== "manifest") {
      const part = ref.part;
      void Promise.resolve()
        .then(() => this.ctx.deps().preparedSet.confirmPartDelivered(ref.exportId, part, "move"))
        .catch(() => log.warn(`evt=backup_move_confirm_failed export=${ref.exportId} part=${part}`));
    }
    this.ctx.deps().audit(move?.createdBy ?? "system", "move.part", ref.exportId, { part: ref.part });
    // The window may have room for the next part now; or everything is here, and serving ends.
    void this.offerReady(ref.exportId).then(() => this.closeIfDone(ref.exportId));
  }

  /** A move whose every part and manifest are confirmed serves nothing more: its sets are revoked in the component. */
  private async closeIfDone(exportId: string): Promise<void> {
    try {
      const move = getMove(exportId);
      const shared = this.ctx.shared();
      if (!move || !shared) {
        return;
      }
      // A set of this code still offered or fetching means not done, without reading every part's set.
      if (shared.component.list({ peerId: peerOf(move), direction: "outbound", active: true, summary: true }).length) {
        return;
      }
      if ((await this.status(exportId))?.state === "done") {
        await shared.component.revoke({ peerId: peerOf(move) });
      }
    } catch {
      log.warn(`evt=backup_move_close_failed export=${exportId}`);
    }
  }

  /**
   * Lane 3's prepared-set events: offer a part the moment it is ready, if a
   * claimed move wants it; and once the export is deleted, expired or failed,
   * its code is revoked, so nothing is listed or served for it again.
   */
  onPreparedSetEvent(event: PreparedSetEvent): void {
    if (event.kind === "partReady" || event.kind === "complete") {
      void this.offerReady(event.exportId);
    } else if (event.kind === "discarded") {
      void this.revokeDiscarded(event.exportId).catch(() =>
        log.warn(`evt=backup_move_revoke_failed export=${event.exportId}`),
      );
    }
  }

  private async revokeDiscarded(exportId: string): Promise<void> {
    const move = getMove(exportId);
    if (!move || move.revokedAt !== null) {
      return;
    }
    revokeMove(exportId, this.ctx.now());
    await this.ctx.shared()?.component.revoke({ peerId: peerOf(move) });
    this.ctx.deps().audit("system", "move.revoke", exportId, { because: "backup_discarded" });
  }

  // -------------------------------------------------------------------------
  // The RPCs
  // -------------------------------------------------------------------------

  availability(): MoveAvailabilityResponse {
    const shared = this.ctx.shared();
    const origin = shared?.publicBaseUrl() ?? null;
    const available = Boolean(shared && origin && isValidMoveOrigin(origin, shared.allowLoopbackHttp));
    return {
      available,
      refusal: available ? null : "no_public_address",
      maxPartBytes: LIMITS.fileBytes,
    };
  }

  async issue(request: MoveIssueRequest, client: unknown): Promise<MoveIssueResponse> {
    const deps = this.ctx.deps();
    // The refusals that cost nothing come before the re-check, so a fresh
    // sign-in (single use, #88) is not spent on a move that could never start.
    const shared = this.ctx.shared();
    if (!shared) {
      throw new MoveSourceError("unavailable", "Moving is not available yet: this instance is still starting.");
    }
    const origin = shared.publicBaseUrl();
    if (!origin || !isValidMoveOrigin(origin, shared.allowLoopbackHttp)) {
      throw new MoveSourceError(
        "no_public_address",
        "This instance has no public address, so another instance cannot pull from it. Download the backup instead.",
      );
    }
    const reauth = await deps.verifyReauth(request.reauth, client);
    if (!reauth.ok) {
      throw new MoveSourceError(reauth.code, reauth.message);
    }
    const actor = reauth.userId;
    let exportId = request.exportId;
    let freshlyPrepared = false;
    if (exportId === undefined) {
      try {
        ({ exportId } = await deps.preparedSet.prepareFullBackup({
          actor,
          includeSecrets: request.includeSecrets === true, // secret-scan-ok: a boolean flag name
          ...(request.passphrase !== undefined ? { passphrase: request.passphrase } : {}),
          reauth: request.reauth,
        }));
        freshlyPrepared = true;
      } catch (error) {
        throw error instanceof BackupMoveUnavailableError
          ? new MoveSourceError("unavailable", "Preparing a backup to move is not available on this instance yet.")
          : error;
      }
    }
    return await this.issueCode({ exportId, actor, allowPreparingWithoutSummary: freshlyPrepared });
  }

  /**
   * Issues a move code for an existing prepared export without checking a
   * browser reauth proof. Callers must enforce their own gate first (the page's
   * `issue` verifies `ReauthProof`; agent tools enforce owner + inside-turn and
   * store the code straight into the operator's Vault; the host CLI RPC stores
   * the code straight into the operator's Vault and never returns it over WS).
   */
  async issueForActor(params: { exportId: string; actor: string }): Promise<MoveIssueResponse> {
    return await this.issueCode({ ...params, allowPreparingWithoutSummary: false });
  }

  private async issueCode(params: {
    exportId: string;
    actor: string;
    allowPreparingWithoutSummary: boolean;
  }): Promise<MoveIssueResponse> {
    const deps = this.ctx.deps();
    const shared = this.ctx.shared();
    if (!shared) {
      throw new MoveSourceError("unavailable", "Moving is not available yet: this instance is still starting.");
    }
    const origin = shared.publicBaseUrl();
    if (!origin || !isValidMoveOrigin(origin, shared.allowLoopbackHttp)) {
      throw new MoveSourceError(
        "no_public_address",
        "This instance has no public address, so another instance cannot pull from it. Download the backup instead.",
      );
    }
    const { exportId, actor, allowPreparingWithoutSummary } = params;
    const status = await deps.preparedSet.preparedSetStatus(exportId);
    if (!status || status.phase === "failed") {
      throw new MoveSourceError("not_found", "That backup is not ready to move.");
    }
    // A set packed on another build (an upgrade since) is in that build's shape;
    // one with no recorded build cannot be told apart, so it counts as different,
    // except a fresh export `issue` just started preparing here before sizing writes its summary.
    const summary = deps.preparedSet.preparedSetSummary(exportId);
    const builtOnThisVersion =
      summary !== null
        ? summary.sourceRuntimeVersion === VERSION
        : allowPreparingWithoutSummary && status.phase === "preparing";
    if (!builtOnThisVersion) {
      throw new MoveSourceError("built_on_other_version", "This backup was made before the update; make a new one.");
    }
    const oversize = oversizePart(status);
    if (oversize) {
      throw new MoveSourceError(
        "part_too_large",
        `Part ${oversize.partNumber} of this backup is larger than a move can carry. Download the backup instead.`,
        oversize,
      );
    }
    const now = this.ctx.now();
    const earlier = getMove(exportId);
    if (earlier) {
      // One live code per export: the old one stops serving the moment the new one exists.
      await shared.component.revoke({ peerId: peerOf(earlier) });
    }
    const secret = newMoveToken(); // secret-scan-ok: a freshly generated code secret, never stored
    const code = encodeMoveCode(
      { origin, sourcePeerId: shared.localPeerId, exportId, secret },
      { allowLoopbackHttp: shared.allowLoopbackHttp },
    );
    const expiresAt = now + MOVE_CODE_TTL_MS;
    putMove({
      exportId,
      keyId: moveKeyId(secret),
      signingKey: moveSigningKey(secret).toString("hex"),
      createdAt: now,
      createdBy: actor,
      expiresAt,
    });
    deps.audit(actor, "move.issue", exportId, { expiresAt: new Date(expiresAt).toISOString() });
    return { exportId, code, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Who is behind an RPC's client, for the audit log. */
  async actorOf(client: unknown): Promise<string> {
    return await this.ctx.deps().actorOf(client);
  }

  async revoke(exportId: string, actor: string): Promise<void> {
    const move = getMove(exportId);
    if (!move) {
      throw new MoveSourceError("not_found", "There is no move code for that backup.");
    }
    revokeMove(exportId, this.ctx.now());
    await this.ctx.shared()?.component.revoke({ peerId: peerOf(move) });
    this.ctx.deps().audit(actor, "move.revoke", exportId, {});
  }

  async status(exportId: string): Promise<MoveStatusResponse | null> {
    const move = getMove(exportId);
    if (!move) {
      return null;
    }
    const prepared = await this.ctx.deps().preparedSet.preparedSetStatus(exportId);
    const sets = this.outboundSets(move, exportId, prepared?.parts ?? []);
    const parts: MovePartStatus[] = (prepared?.parts ?? []).map((part) => {
      const set = sets.get(part.partNumber);
      return {
        partNumber: part.partNumber,
        bytes: part.bytes,
        state:
          set?.state === "arrived"
            ? "confirmed"
            : set?.state === "fetching"
              ? "sending"
              : set && ["failed", "revoked", "cancelled"].includes(set.state)
                ? "failed"
                : "waiting",
      };
    });
    const partsConfirmed = parts.filter((part) => part.state === "confirmed").length;
    const partsTotal = prepared && prepared.phase === "done" ? prepared.parts.length : null;
    const manifestConfirmed = sets.get("manifest")?.state === "arrived";
    return {
      exportId,
      state: sourceState(move, prepared, parts, partsTotal, manifestConfirmed, this.ctx.now()),
      expiresAt: new Date(move.expiresAt).toISOString(),
      claimedBy: move.claimedByPeerId ? { peerId: move.claimedByPeerId, label: move.claimedByLabel } : null,
      partsConfirmed,
      partsTotal,
      refusal: move.revokedAt !== null ? "revoked" : move.refusal,
      parts,
      refusalDetail: move.refusalDetail,
    };
  }

  // -------------------------------------------------------------------------
  // The signed listing
  // -------------------------------------------------------------------------

  async listing(req: Parameters<typeof verifyMoveRequest>[0], exportId: string): Promise<MoveListingAnswer> {
    const verified = this.verify(req, null);
    if (!verified || verified.move.exportId !== exportId) {
      return { status: 401, body: { error: "invalid_code" } };
    }
    const { request, move } = verified;
    const shared = this.ctx.shared();
    if (!shared) {
      return { status: 503, body: { error: "unavailable" } };
    }
    const digest = moveClaimDigest(request.claim);
    // A second holder of the code learns only that it was claimed, never how the move stands.
    if (move.claimDigest !== null && move.claimDigest !== digest) {
      return { status: 409, body: { error: "already_claimed" } };
    }
    if (move.revokedAt !== null) {
      return { status: 403, body: { error: "revoked" } };
    }
    if (move.refusal) {
      return {
        status: 409,
        body: { error: move.refusal, ...(move.refusalDetail ? { detail: move.refusalDetail } : {}) },
      };
    }
    const now = this.ctx.now();
    if (pastSendingHorizon(move, now)) {
      return { status: 410, body: { error: "expired" } };
    }
    if (move.claimDigest === null) {
      if (move.expiresAt <= now) {
        return { status: 410, body: { error: "expired" } };
      }
      if (!request.puller) {
        return { status: 401, body: { error: "invalid_code" } };
      }
      if (request.puller.peerId === shared.localPeerId) {
        return { status: 409, body: { error: "own_code" } };
      }
      if (
        !claimMove({
          exportId,
          keyId: move.keyId,
          claimDigest: digest,
          peerId: request.puller.peerId,
          label: request.puller.label,
          now,
        })
      ) {
        // Somebody else claimed it between the read and the write, or it just expired.
        const again = getMove(exportId);
        return again?.claimDigest && again.claimDigest !== digest
          ? { status: 409, body: { error: "already_claimed" } }
          : { status: 410, body: { error: "expired" } };
      }
      this.ctx.deps().audit(move.createdBy, "move.claim", exportId, {
        peerId: request.puller.peerId,
        label: request.puller.label,
      });
    }
    const { preparedSet } = this.ctx.deps();
    const prepared = await preparedSet.preparedSetStatus(exportId);
    const summary = preparedSet.preparedSetSummary(exportId);
    if (!prepared || !summary) {
      return { status: 503, body: { error: "unavailable" } };
    }
    // Offering hashes each part, so it runs behind this answer; the puller asks again.
    void this.offerReady(exportId);
    const claimed = getMove(exportId) ?? move;
    const sets = this.outboundSets(claimed, exportId, prepared.parts);
    const offers: MoveListing["offers"] = [];
    for (const [part, set] of sets) {
      if (part !== "manifest" && set.offer) {
        offers.push({ part, offer: set.offer });
      }
    }
    offers.sort((a, b) => a.part - b.part);
    const manifestOffer = sets.get("manifest")?.offer ?? null;
    const encrypted = isEncrypted(prepared);
    return {
      status: 200,
      body: {
        v: 1,
        exportId,
        mode: prepared.mode,
        complete: prepared.phase === "done" && manifestOffer !== null && offers.length === prepared.parts.length,
        encrypted,
        ageHeaderBase64: encrypted ? await this.ageHeader(claimed) : null,
        summary,
        offers,
        manifestOffer,
      },
    };
  }

  // -------------------------------------------------------------------------
  // Offering
  // -------------------------------------------------------------------------

  /** Offer every ready part of a claimed move that has no set yet, one export at a time. Never throws. */
  offerReady(exportId: string): Promise<void> {
    const previous = this.offering.get(exportId) ?? Promise.resolve();
    const next = previous
      .then(() => this.offerNow(exportId))
      .catch(() => log.warn(`evt=backup_move_offer_failed export=${exportId}`))
      .finally(() => {
        if (this.offering.get(exportId) === next) {
          this.offering.delete(exportId);
        }
      });
    this.offering.set(exportId, next);
    return next;
  }

  /** Every claimed move's ready parts, once at boot: prepared-set events from before a restart are gone. */
  offerAllLive(): void {
    for (const move of listClaimedLiveMoves(this.ctx.now())) {
      void this.offerReady(move.exportId);
    }
  }

  private async offerNow(exportId: string): Promise<void> {
    const move = getMove(exportId);
    const shared = this.ctx.shared();
    if (
      !move ||
      !shared ||
      !move.claimDigest ||
      move.revokedAt !== null ||
      move.refusal ||
      pastSendingHorizon(move, this.ctx.now())
    ) {
      return;
    }
    const prepared = await this.ctx.deps().preparedSet.preparedSetStatus(exportId);
    if (!prepared) {
      return;
    }
    const sets = this.outboundSets(move, exportId, prepared.parts);
    // A part with no set, or whose set failed on the way (the receipt said so, or it ran out of
    // time), is offered (again) while it is on disk; a live or arrived set is left alone.
    const needsOffer = (part: number | "manifest") => {
      const state = sets.get(part)?.state;
      return state === undefined || state === "failed";
    };
    for (const part of prepared.parts) {
      if (!PART_ON_DISK.has(part.state) || !needsOffer(part.partNumber)) {
        continue;
      }
      if (part.bytes !== null && part.bytes > LIMITS.fileBytes) {
        await this.refuseTooLarge(move, { partNumber: part.partNumber, bytes: part.bytes });
        return;
      }
      const made = await this.offerSet(move, { exportId, part: part.partNumber }, part.filename);
      if (!made) {
        return;
      }
    }
    if (prepared.phase === "done" && needsOffer("manifest")) {
      await this.offerSet(
        move,
        { exportId, part: "manifest" },
        formatPreparedSetManifestFileName(exportId, isEncrypted(prepared)),
      );
    }
  }

  private async offerSet(move: MoveRecord, ref: MoveSetRef, relativePath: string): Promise<boolean> {
    const shared = this.ctx.shared();
    if (!shared) {
      return false;
    }
    const purpose = moveTransferPurpose(ref);
    const made = await shared.component.offer({
      toPeerId: peerOf(move),
      purpose,
      files: [{ sourceRef: moveSourceRef(ref), relativePath, mediaType: "application/octet-stream" }],
      ref: purpose.ref,
    });
    if (made.ok) {
      return true;
    }
    if (made.reason === "file_too_large" && ref.part !== "manifest") {
      const status = await this.ctx.deps().preparedSet.preparedSetStatus(ref.exportId);
      const bytes = status?.parts.find((part) => part.partNumber === ref.part)?.bytes ?? LIMITS.fileBytes + 1;
      await this.refuseTooLarge(move, { partNumber: ref.part, bytes });
    } else {
      log.warn(`evt=backup_move_offer_refused export=${ref.exportId} part=${ref.part} reason=${made.reason}`);
    }
    return false;
  }

  private async refuseTooLarge(move: MoveRecord, detail: MoveRefusalDetail): Promise<void> {
    refuseMove(move.exportId, "part_too_large", detail);
    await this.ctx.shared()?.component.revoke({ peerId: peerOf(move) });
    log.warn(`evt=backup_move_refused export=${move.exportId} reason=part_too_large part=${detail.partNumber}`);
  }

  /**
   * This move's newest set per part (and the manifest), from the component's
   * own rows. Each part is looked up by its own purpose: one listing of the
   * peer's sets stops at the component's 200, which a backup of 200 parts
   * would pass.
   */
  private outboundSets(
    move: MoveRecord,
    exportId: string,
    parts: ReadonlyArray<{ partNumber: number }>,
  ): Map<number | "manifest", { state: string; offer: TransferOffer | undefined }> {
    const shared = this.ctx.shared();
    const sets = new Map<number | "manifest", { state: string; offer: TransferOffer | undefined }>();
    if (!shared) {
      return sets;
    }
    const refs: MoveSetRef[] = [
      ...parts.map((part) => ({ exportId, part: part.partNumber })),
      { exportId, part: "manifest" },
    ];
    for (const ref of refs) {
      // Newest first, and a part is only ever offered again once its set has gone, so the newest is the one.
      const [set] = shared.component.list({
        purpose: moveTransferPurpose(ref),
        peerId: peerOf(move),
        direction: "outbound",
        summary: true,
      });
      if (set) {
        // A failed, revoked or expired set is reported, and its offer is no longer one to take.
        sets.set(ref.part, { state: set.state, offer: LIVE_SET_STATES.has(set.state) ? set.offer : undefined });
      }
    }
    return sets;
  }

  private async ageHeader(move: MoveRecord): Promise<string | null> {
    if (move.ageHeader) {
      return move.ageHeader;
    }
    const opened = await this.ctx.deps().preparedSet.openPreparedPart(move.exportId, 1);
    if (!opened) {
      return null;
    }
    try {
      const header = await this.ctx.deps().readAgeHeaderBase64(opened.handle);
      if (header) {
        setMoveAgeHeader(move.exportId, header);
      }
      return header;
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }
}

function oversizePart(status: ExportStatusResponse): MoveRefusalDetail | null {
  const part = status.parts.find((entry) => entry.bytes !== null && entry.bytes > LIMITS.fileBytes);
  return part?.bytes != null ? { partNumber: part.partNumber, bytes: part.bytes } : null;
}

function isEncrypted(status: ExportStatusResponse): boolean {
  return status.parts.some((part) => parsePartFileName(part.filename)?.encrypted === true);
}

function sourceState(
  move: MoveRecord,
  prepared: ExportStatusResponse | null,
  parts: MovePartStatus[],
  partsTotal: number | null,
  manifestConfirmed: boolean,
  now: number,
): MoveSourceState {
  if (move.revokedAt !== null) {
    return "revoked";
  }
  // A part whose set failed on the way is offered again, so it fails the move only through a refusal.
  if (move.refusal || !prepared || prepared.phase === "failed") {
    return "failed";
  }
  if (move.claimDigest === null) {
    if (move.expiresAt <= now) {
      return "expired";
    }
    return (prepared.phase === "preparing" || prepared.phase === "packing") && parts.length === 0
      ? "preparing"
      : "waiting";
  }
  const confirmed = parts.filter((part) => part.state === "confirmed").length;
  if (partsTotal !== null && confirmed === partsTotal && manifestConfirmed) {
    return "done";
  }
  if (pastSendingHorizon(move, now)) {
    return "expired";
  }
  return confirmed > 0 || parts.some((part) => part.state === "sending") ? "sending" : "waiting";
}
