/**
 * The consumers that share this process's one instance transfer component.
 *
 * THE COMPONENT TAKES ONE HANDLER PER PROCESS (`instance-transfer/registration.ts`
 * refuses a second), and its ports are one set of functions. A2A was its first
 * consumer and built the component with A2A's ports alone. The backup move is
 * the second, so the component A2A's installer builds is now shared: A2A's ports
 * stay the primary set, and every other consumer registers here with the purpose
 * kind, peer-id namespace and handle prefix that route a port call to it
 * (`dispatch.ts`). A2A never imports a consumer and a consumer never imports
 * A2A: both meet in this registry.
 *
 * THE DISPATCH READS THIS REGISTRY ON EVERY CALL, so the order in which the
 * gateway installs A2A and a consumer does not matter, and a consumer that
 * registers after the component exists is still reached. What a consumer needs
 * from the component itself (offer, accept, list) it receives through `bind`,
 * called once the component is built, or at once if it already is.
 */

import type { IncomingMessage } from "node:http";
import type { InstanceTransferPorts, createInstanceTransfer } from "../instance-transfer/index.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** The component the shared installer built. */
export type InstanceTransferComponent = ReturnType<typeof createInstanceTransfer>;

/** What a consumer is handed once the shared component exists. */
export type SharedInstanceTransfer = {
  component: InstanceTransferComponent;
  /** This instance's own transfer peer id (A2A's instance identity). */
  localPeerId: string;
  /** The component's own answer for this instance's public HTTPS origin, null when it has none. */
  publicBaseUrl: () => string | null;
  /** True only in the two-instance test mode, where both instances are loopback HTTP. */
  allowLoopbackHttp: boolean;
};

/** The ports a consumer answers for its own sets. `localPeerId`, `publicBaseUrl` and `now` stay the primary's. */
export type InstanceTransferConsumerPorts = Pick<
  InstanceTransferPorts,
  "verifyRequest" | "signedFetch" | "mayServe" | "openSource" | "admitStorage" | "publish" | "onEvent"
> &
  Partial<Pick<InstanceTransferPorts, "findExisting" | "tempRootFor">>;

export type InstanceTransferConsumer = {
  /** Stable name, one registration per name. */
  id: string;
  /** `TransferPurpose.kind` of every set this consumer offers or accepts. */
  purposeKind: string;
  /**
   * Peer-id namespaces this consumer names its peers in, each ending in `:`.
   * A2A peer ids are UUIDs and never contain a colon, so no namespace can
   * collide with one.
   */
  peerIdPrefixes: readonly string[];
  /** Prefix of every source reference and destination handle this consumer hands the component. */
  handlePrefix: string;
  /** Whether a request to the transfer route carries this consumer's authentication. */
  claimsRequest(req: IncomingMessage): boolean;
  ports: InstanceTransferConsumerPorts;
  /** Called once with the shared component, when it is built or at registration if it already is. */
  bind?(shared: SharedInstanceTransfer): void;
};

type Registry = {
  consumers: InstanceTransferConsumer[];
  shared: SharedInstanceTransfer | null;
  bound: WeakSet<InstanceTransferConsumer>;
};

const registry = () =>
  resolveGlobalSingleton<Registry>(Symbol.for("player-one.instance-transfer.consumers"), () => ({
    consumers: [],
    shared: null,
    bound: new WeakSet(),
  }));

function validConsumer(consumer: InstanceTransferConsumer): boolean {
  return (
    consumer.id.length > 0 &&
    consumer.purposeKind.length > 0 &&
    consumer.handlePrefix.length > 0 &&
    consumer.peerIdPrefixes.length > 0 &&
    consumer.peerIdPrefixes.every((prefix) => prefix.length > 1 && prefix.endsWith(":"))
  );
}

function bindOnce(state: Registry, consumer: InstanceTransferConsumer): void {
  if (!state.shared || state.bound.has(consumer)) {
    return;
  }
  state.bound.add(consumer);
  consumer.bind?.(state.shared);
}

/**
 * Join the shared component. Idempotent by `id`: an in-process gateway restart
 * registers the same consumer again and keeps the first. Returns the removal.
 */
export function registerInstanceTransferConsumer(consumer: InstanceTransferConsumer): () => void {
  if (!validConsumer(consumer)) {
    throw new Error("instance_transfer_consumer_invalid");
  }
  const state = registry();
  const existing = state.consumers.find((entry) => entry.id === consumer.id);
  if (existing) {
    return () => removeConsumer(existing);
  }
  if (
    state.consumers.some(
      (entry) =>
        entry.purposeKind === consumer.purposeKind ||
        entry.handlePrefix.startsWith(consumer.handlePrefix) ||
        consumer.handlePrefix.startsWith(entry.handlePrefix) ||
        entry.peerIdPrefixes.some((prefix) => consumer.peerIdPrefixes.includes(prefix)),
    )
  ) {
    throw new Error("instance_transfer_consumer_overlaps");
  }
  state.consumers.push(consumer);
  bindOnce(state, consumer);
  return () => removeConsumer(consumer);
}

function removeConsumer(consumer: InstanceTransferConsumer): void {
  const state = registry();
  state.consumers = state.consumers.filter((entry) => entry !== consumer);
}

/** Every registered consumer, read at call time by the dispatch. */
export function instanceTransferConsumers(): readonly InstanceTransferConsumer[] {
  return registry().consumers;
}

/** The shared installer says the component exists (or, with null, that it is gone). Binds every consumer once. */
export function publishSharedInstanceTransfer(shared: SharedInstanceTransfer | null): void {
  const state = registry();
  state.shared = shared;
  state.bound = new WeakSet();
  if (shared) {
    for (const consumer of state.consumers) {
      bindOnce(state, consumer);
    }
  }
}

/** The shared component, or null before the installer has built it (or when it could not). */
export function sharedInstanceTransfer(): SharedInstanceTransfer | null {
  return registry().shared;
}

/** For a test, and for nothing else: forget every consumer and the shared component. */
export function resetInstanceTransferConsumersForTests(): void {
  const state = registry();
  state.consumers = [];
  state.shared = null;
  state.bound = new WeakSet();
}
