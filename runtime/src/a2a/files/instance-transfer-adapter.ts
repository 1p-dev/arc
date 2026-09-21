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
 * `list({ active: true })` whether to go on. `touch()` is NEVER awaited here or
 * on any boot or request path: its promise resolves only when that pass's
 * downloads finish (N5).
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
 * BOOT. `createInstanceTransfer` reads `localPeerId()` at construction, and
 * this instance's own peer row does not exist until the async
 * `ensureSelfA2aPeer()` has run, so boot awaits that and nothing slower, and
 * the gateway's start waits for none of it: `installA2aInstanceTransfer()`
 * returns at once. Until the component is registered the route answers a
 * retryable 503, which is the component's own fail-closed default. A failed
 * boot is forgotten, so the next caller tries again.
 *
 * REUSE. Everything above. New mechanism count: one timer, said above.
 */

import {
  createInstanceTransfer,
  registerInstanceTransferHandler,
  type InstanceTransferOptions,
  type InstanceTransferPorts,
  type TransferPurpose,
  type TransferRefusal,
} from "../../instance-transfer/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { ensureSelfA2aPeer } from "../service.js";
import { isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import {
  a2aTransferMayServe,
  a2aTransferPublicBaseUrl,
  a2aTransferPurpose,
  createA2aTransferSignedFetch,
  verifyA2aTransferRequest,
} from "./transfer-authority.js";
import { createA2aTransferNoticeQueue, type A2aTransferNoticeQueue } from "./transfer-notice.js";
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
  /** The conversation a set belongs to, from the component's own record. Remembered per set. */
  purposeOf(setId: string): TransferPurpose | null;
  /** One background `touch()`, and the timer armed. Boot calls it once. */
  start(): void;
  /** Stops the timer. Transfers in flight are the component's and are not stopped. */
  stop(): void;
  timerArmed(): boolean;
  notices: A2aTransferNoticeQueue;
};

export function createA2aInstanceTransferAdapter(deps: {
  /** This instance's own peer id, which the caller has ALREADY ensured exists. */
  localPeerId: string;
  /** For a test. Production passes none, except the loopback switch below. */
  transfer?: InstanceTransferOptions;
  fetchImpl?: typeof fetch;
  notices?: A2aTransferNoticeQueue;
}): A2aInstanceTransferAdapter {
  let component: InstanceTransfer | null = null;
  const purposes = new Map<string, TransferPurpose>();
  const notices = deps.notices ?? createA2aTransferNoticeQueue();
  let timer: ReturnType<typeof setInterval> | null = null;
  let accepting: Promise<unknown> = Promise.resolve();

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
      return (component?.list({ active: true }).length ?? 0) > 0;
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
      notices.onEvent(event);
    },
  };

  component = createInstanceTransfer(ports, {
    ...deps.transfer,
    // The paired e2e instances are `http://127.0.0.1:<port>`. Never a lie about the scheme in product code.
    ...(isA2aTwoInstanceTestMode() ? { allowLoopbackHttp: true } : {}),
  });
  const built = component;

  function openInboundSets(peerId: string): number {
    return built
      .list({ peerId, direction: "inbound", active: true })
      .filter((set) => set.state === "offered" || set.state === "fetching").length;
  }

  async function acceptUnderTheCap(p: Parameters<A2aInstanceTransferAdapter["accept"]>[0]) {
    const setId = (p.offer as { setId?: unknown } | null)?.setId;
    if (typeof setId !== "string") {
      return { ok: false as const, reason: "invalid_offer" as const };
    }
    try {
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

  return {
    component: built,
    accept(p) {
      const result = accepting.then(() => acceptUnderTheCap(p));
      accepting = result.catch(() => {});
      return result;
    },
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

type Boot = { adapter?: Promise<A2aInstanceTransferAdapter | null>; unregister?: () => void };
const boot = () => resolveGlobalSingleton<Boot>(Symbol.for("easy.a2a.instance-transfer-adapter"), () => ({}));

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
  const booting = (async () => {
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error(`a2a_self_peer_unavailable:${self.reason}`);
    }
    const adapter = createA2aInstanceTransferAdapter({ localPeerId: self.peer.peerId });
    state.unregister = registerInstanceTransferHandler(adapter.component.handleRequest);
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
  state.unregister?.();
  delete state.unregister;
  delete state.adapter;
}
