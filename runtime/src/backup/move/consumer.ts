/**
 * The move, assembled: one consumer of the shared instance transfer component,
 * and the one coarse timer it gets.
 *
 * THE CONSUMER (`instance-transfer-host/consumers.ts`) routes to the move every
 * port call that names it: the `backup-move` purpose kind, the `code:` and
 * `move:` peer namespaces, the `backup-move:` handles, and a request carrying
 * the move's signature header. The old instance's half is `source.ts`, the new
 * instance's `target.ts`; one process can be either or both.
 *
 * THE TIMER. The component has none: a retryable failure parks a set until
 * somebody calls `touch()`, and the new instance must ask the old one's listing
 * for parts that are not offered yet. So while a pull is open, or a move set is
 * still active, this calls `touch()` (never awaited, as the component
 * requires) and asks every open pull's listing, every few seconds, and stops
 * when nothing is left, an ended pull whose key is not yet forgotten included.
 * It is armed by a pull starting, by any move event, and at boot when a pull
 * was open, or still held a key, when the process stopped.
 */

import type { IncomingMessage } from "node:http";
import {
  registerInstanceTransferConsumer,
  sharedInstanceTransfer,
  type InstanceTransferConsumer,
  type SharedInstanceTransfer,
} from "../../instance-transfer-host/consumers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { MOVE_TRANSFER_PURPOSE_KIND } from "../full-contracts.js";
import { carriesMoveAuth } from "./auth.js";
import { backupMoveDeps, type BackupMoveDeps } from "./deps.js";
import { MOVE_HANDLE_PREFIX } from "./handles.js";
import { MoveSource } from "./source.js";
import { MovePuller } from "./target.js";

const log = createSubsystemLogger("backup-move");

export const BACKUP_MOVE_CONSUMER_ID = "backup-move";
/** How often the timer asks, while something is open. */
export const BACKUP_MOVE_TICK_MS = 5_000;

export type BackupMove = {
  source: MoveSource;
  puller: MovePuller;
  consumer: InstanceTransferConsumer;
  /** One tick now: touch the component and ask every open pull's listing. */
  tick: () => Promise<void>;
  timerArmed: () => boolean;
  stop: () => void;
};

export function createBackupMove(
  options: {
    shared?: () => SharedInstanceTransfer | null;
    deps?: () => BackupMoveDeps;
    now?: () => number;
    fetchImpl?: typeof fetch;
    tickMs?: number;
  } = {},
): BackupMove {
  let unsubscribe: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const shared = options.shared ?? sharedInstanceTransfer;
  const deps = options.deps ?? backupMoveDeps;
  const now = options.now ?? Date.now;

  const source = new MoveSource({ shared, deps, now });
  const puller = new MovePuller({
    shared,
    deps,
    now,
    label: () => {
      const origin = shared()?.publicBaseUrl();
      try {
        return origin ? new URL(origin).host : null;
      } catch {
        return null;
      }
    },
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    onActivity: () => arm(),
  });

  function moveSetsActive(): boolean {
    try {
      return (
        shared()
          ?.component.list({ active: true, summary: true })
          .some((set) => set.purpose.kind === MOVE_TRANSFER_PURPOSE_KIND) ?? false
      );
    } catch {
      // A store that cannot be read is not a reason to stop retrying.
      return true;
    }
  }

  async function tick(): Promise<void> {
    // NEVER awaited: its promise settles only when that pass's downloads finish.
    void shared()
      ?.component.touch()
      .catch(() => log.warn("evt=backup_move_touch_failed"));
    await puller.pollAll();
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
      void tick().finally(() => {
        if (!puller.needsTicks() && !moveSetsActive()) {
          stop();
        }
      });
    }, options.tickMs ?? BACKUP_MOVE_TICK_MS);
    timer.unref?.();
  }

  const consumer: InstanceTransferConsumer = {
    id: BACKUP_MOVE_CONSUMER_ID,
    purposeKind: MOVE_TRANSFER_PURPOSE_KIND,
    peerIdPrefixes: ["code:", "move:"],
    handlePrefix: MOVE_HANDLE_PREFIX,
    claimsRequest: (req: IncomingMessage) => carriesMoveAuth(req),
    ports: {
      verifyRequest: (req, body) => source.verifyTransferRequest(req, body),
      signedFetch: (peerId, url, init) => puller.signedFetch(peerId, url, init),
      mayServe: async (q) => source.mayServe(q),
      openSource: (sourceRef) => source.openSource(sourceRef),
      admitStorage: (bytes, destination) => puller.admitStorage(bytes, destination),
      tempRootFor: (destination) => puller.tempRootFor(destination),
      publish: (p) => puller.publish(p),
      // SYNCHRONOUS AND NEVER THROWS, as the component asks of an observer.
      onEvent: (event) => {
        try {
          arm();
          if (event.direction === "outbound") {
            source.onEvent(event);
          } else {
            puller.onEvent(event);
          }
        } catch {
          log.warn("evt=backup_move_event_failed");
        }
      },
    },
    bind() {
      unsubscribe?.();
      unsubscribe = deps().preparedSet.subscribePreparedSet((event) => source.onPreparedSetEvent(event));
      // Events from before a restart are gone: offer what is ready, and resume every open pull.
      source.offerAllLive();
      if (puller.needsTicks()) {
        arm();
      }
    },
  };

  return {
    source,
    puller,
    consumer,
    tick,
    timerArmed: () => timer !== null,
    stop() {
      stop();
      unsubscribe?.();
      unsubscribe = null;
    },
  };
}

type Installed = { move?: BackupMove; unregister?: () => void };
const installed = () => resolveGlobalSingleton<Installed>(Symbol.for("player-one.backup-move"), () => ({}));

/**
 * Join the shared transfer component, once per process. Returns at once; the
 * consumer is bound when A2A's installer has built the component. Idempotent,
 * for an in-process gateway restart.
 */
export function installBackupMove(): BackupMove {
  const state = installed();
  if (!state.move) {
    state.move = createBackupMove();
    state.unregister = registerInstanceTransferConsumer(state.move.consumer);
  }
  return state.move;
}

/** The installed move. The RPCs and the listing route reach it here. */
export function backupMove(): BackupMove {
  return installBackupMove();
}

/** For a test, and for nothing else. */
export function resetBackupMoveForTests(): void {
  const state = installed();
  state.move?.stop();
  state.unregister?.();
  delete state.move;
  delete state.unregister;
}
