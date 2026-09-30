/**
 * One set of ports for the shared component: the primary consumer's (A2A), with
 * every registered consumer's calls routed to that consumer.
 *
 * EACH PORT IS ROUTED BY THE ONE THING IT IS GIVEN THAT NAMES ITS OWNER:
 *
 *   - `onEvent` and `mayServe` by the set's purpose kind;
 *   - `signedFetch` by the peer id's namespace (`move:`, `code:`);
 *   - `openSource` by the source reference's prefix, and `admitStorage`,
 *     `findExisting`, `tempRootFor` and `publish` by the destination handle's
 *     prefix, both of which the consumer wrote itself when it offered or
 *     accepted;
 *   - `verifyRequest` by the consumer's own authentication on the request,
 *     since nothing else about a request names its owner before it is verified.
 *
 * Everything no consumer claims goes to the primary UNCHANGED, and with no
 * consumer registered every call is the primary's own call: that is what keeps
 * A2A's behaviour exactly what it was (`dispatch.test.ts`).
 *
 * THE NAMESPACES ARE WALLS, not hints. A peer a consumer authenticated is never
 * served another kind's set, and a primary peer is never served a consumer's
 * set: `mayServe` refuses when the purpose's owner and the peer's owner differ,
 * and `verifyRequest` refuses an answer that names a peer outside its owner's
 * namespace. So a valid move code can never read an A2A conversation's files,
 * and a paired A2A peer can never read a backup.
 */

import type { InstanceTransferPorts } from "../instance-transfer/index.js";
import { instanceTransferConsumers, type InstanceTransferConsumer } from "./consumers.js";

type Consumers = () => readonly InstanceTransferConsumer[];

function byPeer(consumers: Consumers, peerId: string): InstanceTransferConsumer | undefined {
  return consumers().find((consumer) => consumer.peerIdPrefixes.some((prefix) => peerId.startsWith(prefix)));
}

function byPurpose(consumers: Consumers, kind: unknown): InstanceTransferConsumer | undefined {
  return typeof kind === "string" ? consumers().find((consumer) => consumer.purposeKind === kind) : undefined;
}

function byHandle(consumers: Consumers, handle: string): InstanceTransferConsumer | undefined {
  return consumers().find((consumer) => handle.startsWith(consumer.handlePrefix));
}

export function composeInstanceTransferPorts(
  primary: InstanceTransferPorts,
  consumers: Consumers = instanceTransferConsumers,
): InstanceTransferPorts {
  const composed: InstanceTransferPorts = {
    localPeerId: () => primary.localPeerId(),
    publicBaseUrl: () => primary.publicBaseUrl(),
    async verifyRequest(req, body) {
      const owner = consumers().find((consumer) => consumer.claimsRequest(req));
      const verified = owner ? await owner.ports.verifyRequest(req, body) : await primary.verifyRequest(req, body);
      if (!verified.ok) {
        return verified;
      }
      // Each side may only name its own peers.
      return byPeer(consumers, verified.peerId) === owner ? verified : { ok: false };
    },
    signedFetch(peerId, url, init) {
      const owner = byPeer(consumers, peerId);
      return owner ? owner.ports.signedFetch(peerId, url, init) : primary.signedFetch(peerId, url, init);
    },
    async mayServe(q) {
      const owner = byPurpose(consumers, q.purpose?.kind);
      if (owner !== byPeer(consumers, q.peerId)) {
        return false;
      }
      return owner ? owner.ports.mayServe(q) : primary.mayServe(q);
    },
    openSource(sourceRef) {
      const owner = byHandle(consumers, sourceRef);
      return owner ? owner.ports.openSource(sourceRef) : primary.openSource(sourceRef);
    },
    admitStorage(bytes, destination) {
      const owner = byHandle(consumers, destination);
      return owner ? owner.ports.admitStorage(bytes, destination) : primary.admitStorage(bytes, destination);
    },
    publish(p) {
      const owner = byHandle(consumers, p.destination);
      return owner ? owner.ports.publish(p) : primary.publish(p);
    },
    onEvent(event) {
      const owner = byPurpose(consumers, event?.purpose?.kind);
      return owner ? owner.ports.onEvent(event) : primary.onEvent(event);
    },
  };
  // Kept absent when the primary has none, so the component sees exactly what it saw before.
  if (primary.findExisting) {
    const primaryFind = primary.findExisting.bind(primary);
    composed.findExisting = async (p) => {
      const owner = byHandle(consumers, p.destination);
      return owner ? ((await owner.ports.findExisting?.(p)) ?? null) : primaryFind(p);
    };
  }
  // Always present, since consumers are read at call time. A primary destination gets the
  // primary's own answer: none for A2A, so its partials stay in the component's temp root.
  const primaryTempRootFor = primary.tempRootFor?.bind(primary);
  composed.tempRootFor = (destination) => {
    const owner = byHandle(consumers, destination);
    return owner ? owner.ports.tempRootFor?.(destination) : primaryTempRootFor?.(destination);
  };
  if (primary.now) {
    composed.now = primary.now;
  }
  return composed;
}
