/**
 * The A2A consumer of the instance transfer component, assembled.
 *
 * `instance-transfer/` moves a set of files between two instances and knows
 * nothing about agents, grants or chats. This module is everything it is told:
 * the authority ports (`transfer-authority.ts`), the storage ports
 * (`transfer-storage.ts`), what a chat hears (`transfer-notice.ts`), and the
 * three things only an assembly can own, below.
 *
 * `purposeOf` IS BOUND LATE AND REMEMBERED. `signedFetch` has to ask the
 * component which conversation a set belongs to, and the ports are built
 * before the component exists, so the port closes over a variable that is
 * assigned once `createInstanceTransfer` has returned. `status()` loads every
 * file row of the set and `signedFetch` runs once per file, so the answer is
 * kept per set id: a set's purpose never changes.
 *
 * THE ONE TIMER THIS FEATURE GETS (the component's review, X4). The component
 * has none by design: a retryable failure parks a set until somebody calls
 * `touch()`, and so does an unacknowledged receipt and an offer that has run
 * out of time. So this module calls `void touch()` about once a minute WHILE
 * the component says something is active, and stops when nothing is. It is
 * armed at boot and by every event, and the first tick after either asks
 * `list({ active: true, summary: true })` whether to go on. Every list here is
 * the summary form (follow-up 10): it reads no file row's document. `touch()`
 * is NEVER awaited here or on any boot or request path: its promise resolves
 * only when that pass's downloads finish (N5).
 *
 * THE CAP (N4). `accept` starts a job at once and the component has no bound
 * across sets, so a peer sending many offers would hold four descriptors and
 * four sockets for each. At most `A2A_TRANSFER_MAX_OPEN_INBOUND_SETS_PER_PEER`
 * sets from one peer may be open at a time, counted from the component's own
 * rows so it is exact across a restart, and accepts are taken one at a time so
 * two offers arriving together cannot both read the same count. A repeat of an
 * offer already accepted is never refused by it: the component answers that
 * with the set it already has.
 *
 * OFFERS GO OUT AND COME IN THROUGH HERE, AND ONLY FOR A PAIRED CONVERSATION.
 * `offer` and `accept` both begin at `resolveA2aTransferConversation`, the owner
 * `mayServe` and `signedFetch` ask, so a set is never made for, or taken from,
 * anybody but the one peer on the other end of the conversation's grant, and a
 * public link's conversation never gets a row at all. `accept` is also handed
 * the peer its caller read off the AUTHENTICATED request's grant, and the two
 * must agree.
 *
 * AN OFFER NOBODY HAS ANSWERED IS READ BACK FROM THE COMPONENT, per
 * conversation, because an instance that HOSTS a conversation cannot begin a
 * message: its offer rides the next reply stream (`transport/reply-stream.ts`),
 * and every later one, until the set leaves `offered`. An outbound set's status
 * carries its own offer (the builder's follow-up 11), so an offer made and not
 * yet taken when the process stops is sent again on the first reply stream
 * after the restart. Nothing about it is kept in memory here.
 *
 * THE PERSON'S OWN FILE NAMES are remembered per set, bounded, for the sending
 * chat's entry only (`transfer-notice.ts` drops them on the receiving side
 * whatever it is handed).
 *
 * BOOT. `createInstanceTransfer` reads `localPeerId()` at construction, and
 * this instance's own peer row does not exist until the async
 * `ensureSelfA2aPeer()` has run, so boot awaits that and nothing slower, and
 * the gateway's start waits for none of it: `installA2aInstanceTransfer()`
 * returns at once. Until the component is registered the route answers a
 * retryable 503, which is the component's own fail-closed default. A failed
 * boot is forgotten, so the next caller tries again.
 *
 * ONE COMPONENT, SHARED. The component takes one handler per process, so the
 * installer below builds it for every consumer: A2A's ports are the primary
 * set, and a consumer registered with `instance-transfer-host/consumers.ts`
 * (the backup move) receives the calls for its own purpose kind, peer-id
 * namespace and handles (`instance-transfer-host/dispatch.ts`). With none
 * registered every call is A2A's own. This instance's A2A peer id is the
 * component's identity whether or not A2A is ever used: `ensureSelfA2aPeer()`
 * creates it on first boot.
 *
 * REUSE. Everything above. New mechanism count: one timer, said above.
 */

import { publishSharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import { composeInstanceTransferPorts } from "../../instance-transfer-host/dispatch.js";
import {
  createInstanceTransfer,
  registerInstanceTransferHandler,
  type InstanceTransferOptions,
  type InstanceTransferPorts,
  type TransferOffer,
  type TransferEvent,
  type TransferPurpose,
  type TransferRefusal,
} from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveA2aGrantPeerId } from "../conversation/authorship.js";
import { registerA2aConversationObserver, type A2aArtifactNotice } from "../conversation/native-state.js";
import { ensureSelfA2aPeer } from "../service.js";
import { getA2aGrant } from "../store/grants.js";
import type { A2aOfferedFileSet } from "../transport/reply-stream.js";
import { isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import { a2aTransferOfferPartJson } from "../wire/transfer-offer.js";
import {
  A2A_TRANSFER_PURPOSE_KIND,
  a2aTransferMayServe,
  a2aTransferPublicBaseUrl,
  a2aTransferPurpose,
  createA2aTransferSignedFetch,
  resolveA2aTransferConversation,
  verifyA2aTransferRequest,
} from "./transfer-authority.js";
import { a2aTransferTag } from "./transfer-contract.js";
import {
  A2A_TRANSFER_NOTICE_REMEMBERED_SETS,
  createA2aTransferNoticeQueue,
  type A2aTransferNoticeQueue,
} from "./transfer-notice.js";
import { a2aTransferOfferClaims } from "./transfer-offer-claims.js";
import {
  admitA2aTransferStorage,
  encodeA2aTransferDestination,
  findExistingA2aTransferFile,
  openA2aTransferSource,
  publishA2aTransferFile,
} from "./transfer-storage.js";

const log = createSubsystemLogger("a2a-files");

/** How many sets from ONE peer may be open (offered or fetching) on this instance at a time. */
export const A2A_TRANSFER_MAX_OPEN_INBOUND_SETS_PER_PEER = 8;

/** How often `touch()` is called while the component says something is active. */
export const A2A_TRANSFER_TOUCH_INTERVAL_MS = 60_000;

/** How many sets' purposes are remembered for `signedFetch`. Beyond it the oldest is asked for again. */
const REMEMBERED_PURPOSES = 256;

/** How many unanswered offers ONE conversation's reply stream carries: the newest, oldest first. */
export const A2A_TRANSFER_MAX_UNANSWERED_OFFERS_PER_CONVERSATION = 16;

/** One file of a set this instance offers: where it is (`transfer-storage.ts`) and what it is called in the set. */
export type A2aTransferOfferFile = { sourceRef: string; relativePath: string; mediaType?: string };

type InstanceTransfer = ReturnType<typeof createInstanceTransfer>;

export type A2aInstanceTransferAdapter = {
  component: InstanceTransfer;
  /**
   * Accept a peer's offer into one conversation's chat, under the cap.
   *
   * `offer` is whatever arrived: the component is its only validator. The
   * purpose and the destination are this instance's, never the peer's.
   */
  accept(p: {
    fromPeerId: string;
    offer: unknown;
    contextKey: string;
    sessionKey: string;
  }): Promise<{ ok: true; setId: string } | TransferRefusal>;
  /**
   * Offer a set of this instance's files to the ONE peer on the other end of a conversation.
   *
   * `names` are the local person's own file names, kept for the sending chat's entry and never sent.
   */
  offer(p: {
    contextKey: string;
    files: readonly A2aTransferOfferFile[];
    names?: readonly string[];
    /** How many files the sender named and could not read, so they were left out. Said in the sending chat's entry. */
    skipped?: number;
    /**
     * This instance's own name for what is being sent (the component's `ref`),
     * so the same thing offered again, after a restart too, is the set it
     * already made while that set is open. Scoped to the conversation.
     */
    ref?: string;
  }): Promise<{ ok: true; offer: TransferOffer } | TransferRefusal>;
  /** The offers this conversation has made that the peer has not answered for, as reply-stream frames. */
  unansweredOffers(contextKey: string): A2aOfferedFileSet[];
  /** The local person's own file names for a set this instance offered. What a notice queue's `namesOf` asks. */
  namesOf(setId: string): readonly string[] | undefined;
  /** How many files were left out of a set this instance offered. What a notice queue's `skippedOf` asks. */
  skippedOf(setId: string): number | undefined;
  /** The conversation a set belongs to, from the component's own record. Remembered per set. */
  purposeOf(setId: string): TransferPurpose | null;
  /** One background `touch()`, and the timer armed. Boot calls it once. */
  start(): void;
  /** Stops the timer. Transfers in flight are the component's and are not stopped. */
  stop(): void;
  timerArmed(): boolean;
  notices: A2aTransferNoticeQueue;
};

/**
 * ONE JOURNAL LINE PER SET THAT SETTLES, on each side. The component's own line
 * (`instance-transfer/observation.ts`) says a set arrived or failed and knows
 * nothing of conversations or reasons, on purpose. This says which
 * conversation and why: the set's tag (the same digest the component logs), the
 * context key, the counts and the refusal words. Never a path, a name or a byte
 * of content. Synchronous and never throws, as `onEvent` must be (N13).
 */
function logA2aTransferSettled(event: TransferEvent): void {
  try {
    if ((event?.type !== "arrived" && event?.type !== "failed") || event.purpose?.kind !== A2A_TRANSFER_PURPOSE_KIND) {
      return;
    }
    const fileReasons = [...new Set(event.files.flatMap((file) => (file.reason ? [file.reason] : [])))];
    const line =
      `evt=a2a_transfer_settled set=${a2aTransferTag(event.setId)} context=${event.purpose.ref}` +
      ` side=${event.direction === "outbound" ? "sender" : "receiver"} state=${event.type}` +
      ` files=${event.filesDone}/${event.filesTotal} failed=${event.filesFailed}` +
      (event.reason ? ` reason=${event.reason}` : "") +
      (fileReasons.length > 0 ? ` fileReasons=${fileReasons.join(",")}` : "");
    if (event.type === "failed" || event.filesFailed > 0) {
      log.warn(line);
    } else {
      log.info(line);
    }
  } catch {
    // A line that cannot be written must not cost the set its notice.
  }
}

export function createA2aInstanceTransferAdapter(deps: {
  /** This instance's own peer id, which the caller has ALREADY ensured exists. */
  localPeerId: string;
  /** For a test. Production passes none, except the loopback switch below. */
  transfer?: InstanceTransferOptions;
  fetchImpl?: typeof fetch;
  notices?: A2aTransferNoticeQueue;
  /**
   * The shared installer's: A2A's ports joined with every other consumer's on
   * the one component (`instance-transfer-host/dispatch.ts`). Omitted, the
   * component is A2A's alone, which is what this module's own tests build.
   */
  composePorts?: (ports: InstanceTransferPorts) => InstanceTransferPorts;
}): A2aInstanceTransferAdapter {
  let component: InstanceTransfer | null = null;
  const purposes = new Map<string, TransferPurpose>();
  const names = new Map<string, { own?: readonly string[]; skipped?: number }>();
  // The names of the ONE offer being made right now: the component says `offered` before it
  // has told anybody the set's id, and offers are taken one at a time so this is never two.
  let namesBeingOffered: { own?: readonly string[]; skipped?: number } | undefined;
  const notices =
    deps.notices ??
    createA2aTransferNoticeQueue({
      namesOf: (setId) => names.get(setId)?.own,
      skippedOf: (setId) => names.get(setId)?.skipped,
    });
  let timer: ReturnType<typeof setInterval> | null = null;
  let accepting: Promise<unknown> = Promise.resolve();
  let offering: Promise<unknown> = Promise.resolve();

  function rememberNames(setId: string, said: { own?: readonly string[]; skipped?: number } | undefined): void {
    if ((!said?.own?.length && !said?.skipped) || names.has(setId)) {
      return;
    }
    names.set(setId, said);
    if (names.size > A2A_TRANSFER_NOTICE_REMEMBERED_SETS) {
      const oldest = names.keys().next().value;
      if (oldest !== undefined) {
        names.delete(oldest);
      }
    }
  }

  function purposeOf(setId: string): TransferPurpose | null {
    const remembered = purposes.get(setId);
    if (remembered) {
      return remembered;
    }
    const purpose = component?.status(setId)?.purpose ?? null;
    if (purpose) {
      purposes.set(setId, purpose);
      if (purposes.size > REMEMBERED_PURPOSES) {
        const oldest = purposes.keys().next().value;
        if (oldest !== undefined) {
          purposes.delete(oldest);
        }
      }
    }
    return purpose;
  }

  function touch(): void {
    // NEVER awaited: see the header.
    void component?.touch().catch(() => {
      log.warn("evt=a2a_transfer_touch_failed");
    });
  }

  function somethingIsActive(): boolean {
    try {
      return (component?.list({ active: true, summary: true }).length ?? 0) > 0;
    } catch {
      // A store that cannot be read is not a reason to stop retrying.
      return true;
    }
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function arm(): void {
    if (timer) {
      return;
    }
    timer = setInterval(() => {
      // Touch FIRST: an offer that has just run out of time is no longer
      // active, and `touch()` is what settles it and tells its chat.
      touch();
      if (!somethingIsActive()) {
        stop();
      }
    }, A2A_TRANSFER_TOUCH_INTERVAL_MS);
    timer.unref?.();
  }

  const ports: InstanceTransferPorts = {
    localPeerId: () => deps.localPeerId,
    verifyRequest: verifyA2aTransferRequest,
    signedFetch: createA2aTransferSignedFetch({ purposeOf, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) }),
    publicBaseUrl: a2aTransferPublicBaseUrl,
    mayServe: ({ peerId, purpose }) => a2aTransferMayServe({ peerId, purpose }),
    openSource: openA2aTransferSource,
    admitStorage: (bytes, destination) => admitA2aTransferStorage(bytes, destination),
    findExisting: findExistingA2aTransferFile,
    publish: publishA2aTransferFile,
    // SYNCHRONOUS AND NEVER THROWS (N13): arming a timer cannot, and the queue's own door does not.
    onEvent: (event) => {
      arm();
      if (event?.type === "offered" && event.direction === "outbound" && typeof event.setId === "string") {
        rememberNames(event.setId, namesBeingOffered);
      }
      logA2aTransferSettled(event);
      notices.onEvent(event);
    },
  };

  component = createInstanceTransfer(deps.composePorts ? deps.composePorts(ports) : ports, {
    ...deps.transfer,
    // The paired e2e instances are `http://127.0.0.1:<port>`. Never a lie about the scheme in product code.
    ...(isA2aTwoInstanceTestMode() ? { allowLoopbackHttp: true } : {}),
  });
  const built = component;

  function openInboundSets(peerId: string): number {
    return built
      .list({ peerId, direction: "inbound", active: true, summary: true })
      .filter((set) => set.state === "offered" || set.state === "fetching").length;
  }

  async function acceptUnderTheCap(p: Parameters<A2aInstanceTransferAdapter["accept"]>[0]) {
    const setId = (p.offer as { setId?: unknown } | null)?.setId;
    if (typeof setId !== "string") {
      return { ok: false as const, reason: "invalid_offer" as const };
    }
    try {
      // IN ITS OWN RIGHT, whoever the caller says sent it: a public link, a dead grant and a
      // conversation that belongs to another peer never get a row. One word for all of them.
      if (resolveA2aTransferConversation(a2aTransferPurpose(p.contextKey))?.counterpartyPeerId !== p.fromPeerId) {
        return { ok: false as const, reason: "unauthorized" as const };
      }
      if (!built.status(setId) && openInboundSets(p.fromPeerId) >= A2A_TRANSFER_MAX_OPEN_INBOUND_SETS_PER_PEER) {
        // Retryable, and a word the sending chat can show: this instance is busy with that peer's other sets.
        return { ok: false as const, reason: "busy" as const };
      }
    } catch {
      return { ok: false as const, reason: "unavailable" as const };
    }
    return await built.accept({
      fromPeerId: p.fromPeerId,
      offer: p.offer,
      purpose: a2aTransferPurpose(p.contextKey),
      destination: encodeA2aTransferDestination({ sessionKey: p.sessionKey, setId }),
    });
  }

  async function offerToTheConversation(p: Parameters<A2aInstanceTransferAdapter["offer"]>[0]) {
    let toPeerId: string | undefined;
    try {
      toPeerId = resolveA2aTransferConversation(a2aTransferPurpose(p.contextKey))?.counterpartyPeerId;
    } catch {
      return { ok: false as const, reason: "unavailable" as const };
    }
    if (!toPeerId) {
      return { ok: false as const, reason: "unauthorized" as const };
    }
    const said = { ...(p.names ? { own: p.names } : {}), ...(p.skipped ? { skipped: p.skipped } : {}) };
    namesBeingOffered = said;
    try {
      const made = await built.offer({
        toPeerId,
        purpose: a2aTransferPurpose(p.contextKey),
        files: p.files.map((file) => ({ ...file })),
        ...(p.ref !== undefined ? { ref: p.ref } : {}),
      });
      if (made.ok) {
        rememberNames(made.offer.setId, said);
      }
      return made;
    } finally {
      namesBeingOffered = undefined;
    }
  }

  function unansweredOffers(contextKey: string): A2aOfferedFileSet[] {
    const purpose = a2aTransferPurpose(contextKey);
    // `offered` is the one state in which the peer has not asked for anything yet. Newest first
    // from the component, so the cap keeps the newest and the stream carries them oldest first.
    const offered = built
      .list({ purpose, direction: "outbound", active: true, summary: true })
      .flatMap((set) => (set.state === "offered" && set.offer ? [{ setId: set.setId, offer: set.offer }] : []))
      .slice(0, A2A_TRANSFER_MAX_UNANSWERED_OFFERS_PER_CONVERSATION)
      .toReversed();
    // Asked again at the moment of crossing: a grant revoked since the offer was made carries nothing.
    if (offered.length === 0 || !resolveA2aTransferConversation(purpose)) {
      return [];
    }
    return offered.map(({ setId, offer }) => ({
      artifactId: setId,
      name: "files",
      part: a2aTransferOfferPartJson(offer),
    }));
  }

  return {
    component: built,
    accept(p) {
      const result = accepting.then(() => acceptUnderTheCap(p));
      accepting = result.catch(() => {});
      return result;
    },
    offer(p) {
      const result = offering.then(() => offerToTheConversation(p));
      offering = result.catch(() => {});
      return result;
    },
    unansweredOffers,
    namesOf: (setId) => names.get(setId)?.own,
    skippedOf: (setId) => names.get(setId)?.skipped,
    purposeOf,
    start() {
      touch();
      arm();
    },
    stop,
    timerArmed: () => timer !== null,
    notices,
  };
}

/**
 * THE ONE PLACE AN OFFER FROM ANOTHER INSTANCE IS TAKEN, whichever way it came.
 *
 * A person's message to an agent this instance hosts carries its files as a
 * part on the message (`transport/server-handler.ts`); a hosted agent's reply
 * carries them as an artifact frame, on the live stream, a reconnect or the
 * late pull (`conversation/reconcile.ts`). Both arrive here as the same
 * notice.
 *
 * THE PEER IS READ OFF THE NOTICE'S GRANT, which is the authenticated request's
 * on the way in and the conversation's own on the way back, and NEVER off the
 * offer. `accept` then asks its own owner the same question and refuses unless
 * the two agree.
 *
 * A REFUSED OFFER IS SAID IN THE CHAT ONCE, because the message that carried it
 * crossed with its files named in it and nothing else here ever would say what
 * became of them: no set exists to fail. It goes through the one
 * notice queue as a `failed` set that never began, with the count and size the
 * offer CLAIMED (their one owner bounds them), and only when that claim is well
 * formed and the component holds no set of that id, so a real set's own news is
 * never spoken over. `unauthorized` and anything else is a log line. The sending side learns from
 * its own set running out of time.
 *
 * AND IT SAYS WHICH MESSAGE THE FILES CAME WITH, when the notice names one, so
 * the set's entries land beneath that message in the chat and not above it.
 */
export const A2A_TRANSFER_OFFER_OBSERVER_ID = "a2a-instance-transfer";

export async function acceptA2aOfferedArtifact(
  notice: A2aArtifactNotice,
  adapterOf: () => Promise<
    | (Pick<A2aInstanceTransferAdapter, "accept"> & Partial<Pick<A2aInstanceTransferAdapter, "component" | "notices">>)
    | null
  > = getA2aInstanceTransfer,
): Promise<void> {
  if (notice.offer === undefined || !notice.localSessionKey) {
    return;
  }
  const grant = getA2aGrant(notice.grantId);
  const fromPeerId = grant ? resolveA2aGrantPeerId(grant) : null;
  const adapter = fromPeerId ? await adapterOf() : null;
  // BEFORE the accept, because the component says `offered` from inside it: a NEW set that came with a
  // delivered message has its first entry wait for that message's row (`transfer-notice.ts`).
  const offeredSetId = (notice.offer as { setId?: unknown } | null)?.setId;
  if (
    notice.deliveredMessageKey &&
    typeof offeredSetId === "string" &&
    adapter?.component &&
    !adapter.component.status(offeredSetId)
  ) {
    adapter.notices?.holdForMessage(offeredSetId, {
      sessionKey: notice.localSessionKey,
      clientMessageId: notice.deliveredMessageKey,
    });
  }
  const taken =
    adapter && fromPeerId
      ? await adapter.accept({
          fromPeerId,
          offer: notice.offer,
          contextKey: notice.contextKey,
          sessionKey: notice.localSessionKey,
        })
      : ({ ok: false, reason: "unavailable" } as const);
  if (taken.ok) {
    return;
  }
  log.warn(
    `evt=a2a_transfer_offer_refused context=${notice.contextKey} reason=${taken.reason}` +
      (typeof offeredSetId === "string" ? ` set=${a2aTransferTag(offeredSetId)}` : ""),
  );
  // A conversation that may carry no files is told nothing about them either.
  const claims = taken.reason === "unauthorized" ? null : a2aTransferOfferClaims(notice.offer);
  if (!claims || !adapter?.component || !adapter.notices || adapter.component.status(claims.setId)) {
    return;
  }
  adapter.notices.onEvent({
    type: "failed",
    setId: claims.setId,
    direction: "inbound",
    purpose: a2aTransferPurpose(notice.contextKey),
    state: "failed",
    retryAt: null,
    filesDone: 0,
    filesFailed: claims.fileCount,
    filesTotal: claims.fileCount,
    bytesDone: 0,
    bytesTotal: claims.totalBytes,
    files: [],
    receipt: "none",
    reason: taken.reason,
  });
}

type Boot = {
  adapter?: Promise<A2aInstanceTransferAdapter | null>;
  unregister?: () => void;
  unobserve?: () => void;
};
const boot = () => resolveGlobalSingleton<Boot>(Symbol.for("player-one.a2a.instance-transfer-adapter"), () => ({}));

/**
 * Build the component and register its route, once per process.
 *
 * Returns at once and never throws, so the gateway's start waits for nothing
 * here. Idempotent, which an in-process gateway restart needs: a second call
 * finds the first one's adapter, and the component's registration accepts the
 * same handler again.
 */
export function installA2aInstanceTransfer(): void {
  const state = boot();
  if (state.adapter) {
    return;
  }
  // Registered before the component exists: a notice that arrives during boot waits for it.
  state.unobserve = registerA2aConversationObserver({
    id: A2A_TRANSFER_OFFER_OBSERVER_ID,
    onArtifact: (notice) => acceptA2aOfferedArtifact(notice),
  });
  const booting = (async () => {
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error(`a2a_self_peer_unavailable:${self.reason}`);
    }
    // THE ONE COMPONENT OF THIS PROCESS, shared: A2A's ports first, and every
    // consumer registered with `instance-transfer-host` (the backup move) routed
    // to its own. With none registered, every call is A2A's own.
    const adapter = createA2aInstanceTransferAdapter({
      localPeerId: self.peer.peerId,
      composePorts: (ports) => composeInstanceTransferPorts(ports),
    });
    state.unregister = registerInstanceTransferHandler(adapter.component.handleRequest);
    publishSharedInstanceTransfer({
      component: adapter.component,
      localPeerId: self.peer.peerId,
      publicBaseUrl: a2aTransferPublicBaseUrl,
      allowLoopbackHttp: isA2aTwoInstanceTestMode(),
    });
    adapter.start();
    return adapter;
  })().catch((error: unknown) => {
    // Forgotten, so the next caller tries again. The route keeps answering 503 until one succeeds.
    if (state.adapter === booting) {
      delete state.adapter;
    }
    log.warn(
      `evt=a2a_transfer_boot_failed detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return null;
  });
  state.adapter = booting;
}

/** The adapter, booting it if nothing has yet. Null when this instance cannot transfer files right now. */
export async function getA2aInstanceTransfer(): Promise<A2aInstanceTransferAdapter | null> {
  installA2aInstanceTransfer();
  return (await boot().adapter) ?? null;
}

/** For a test, and for nothing else: stop the timer, give the route back, forget the adapter. */
export async function resetA2aInstanceTransferForTests(): Promise<void> {
  const state = boot();
  const adapter = state.adapter ? await state.adapter : null;
  adapter?.stop();
  publishSharedInstanceTransfer(null);
  state.unregister?.();
  state.unobserve?.();
  delete state.unregister;
  delete state.unobserve;
  delete state.adapter;
}
