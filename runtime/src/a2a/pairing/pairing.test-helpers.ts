/**
 * An owner that does what the real one does, for tests of the ASKING side.
 *
 * Shared by `outgoing.test.ts` and the agent tool's pairing test, because both
 * drive the asking side against a fake at the transport seam and both need that
 * fake to be HONEST under pairing wire 4: an `approved` with no proof, or with
 * a made-up one, is refused now, so a fake that merely says `approved` can only
 * ever play the attacker. This one uses the real proof functions: it keeps the
 * latest proof it was sent, checks an entered secret against it over the
 * pairing AS IT SEES IT, and answers an approved status with a proof of its
 * own.
 */

import { A2A_PAIRING_WIRE_VERSION } from "../contract.js";
import type { A2aTestKeys } from "../a2a.test-helpers.js";
import type {
  A2aPairingProveBody,
  A2aPairingRequestBody,
  A2aPairingStatusReply,
  A2aPeerPairingTransport,
} from "./peer-client.js";
import { a2aPairingProof, a2aPairingProofMatches, type A2aPairingProofTranscript } from "./proof.js";

export type HonestA2aOwner = {
  transport: A2aPeerPairingTransport;
  /** Every body it was sent, so a test can look for what must never be in one. */
  bodies: { request: A2aPairingRequestBody[]; prove: A2aPairingProveBody[] };
  /** The owner's person enters a code. True when it verified, as the real approval answers. */
  enter: (secret: string) => boolean;
  /** The last approved status answer it gave, for a test that replays one. */
  lastApproval: () => A2aPairingStatusReply | null;
};

/**
 * `shows` is what it PUTS IN ITS REPLY, which is what a middle would change on
 * the way; what it verifies against is always what it really holds.
 */
export function honestA2aOwner(options: {
  keys: A2aTestKeys;
  requestId?: string;
  hostAgentId?: string;
  shows?: { peerPublicKey?: string; hostAgentId?: string };
}): HonestA2aOwner {
  const requestId = options.requestId ?? "owner-request-1";
  const hostAgentId = options.hostAgentId ?? "researcher";
  const bodies: HonestA2aOwner["bodies"] = { request: [], prove: [] };
  let requester: { publicKey: string; shareToken: string; returnOrigin: string } | null = null;
  let requesterProof: string | null = null;
  let ownerProof: string | null = null;
  let lastApproval: A2aPairingStatusReply | null = null;
  const asOwnerSeesIt = (role: A2aPairingProofTranscript["role"]): A2aPairingProofTranscript => ({
    role,
    wireVersion: A2A_PAIRING_WIRE_VERSION,
    requesterPublicKey: requester?.publicKey ?? "",
    ownerPublicKey: options.keys.publicKey,
    requestId,
    shareToken: requester?.shareToken ?? "",
    hostAgentId,
    returnOrigin: requester?.returnOrigin ?? "",
  });
  return {
    bodies,
    lastApproval: () => lastApproval,
    enter: (secret) => {
      if (!a2aPairingProofMatches({ secret, transcript: asOwnerSeesIt("requester"), proof: requesterProof })) {
        return false;
      }
      ownerProof = a2aPairingProof({ secret, transcript: asOwnerSeesIt("owner") });
      return true;
    },
    transport: {
      requestPairing: async (_target, body) => {
        bodies.request.push(body);
        requester = { publicKey: body.publicKey, shareToken: body.shareToken, returnOrigin: body.returnOrigin ?? "" };
        return {
          ok: true,
          reply: {
            v: A2A_PAIRING_WIRE_VERSION,
            requestId,
            expiresAtMs: Date.now() + 600_000,
            peerPublicKey: options.shows?.peerPublicKey ?? options.keys.publicKey,
            // The owner's own id for the agent behind the token. The requester
            // takes it on the owner's word and the proofs bind it.
            hostAgentId: options.shows?.hostAgentId ?? hostAgentId,
          },
        };
      },
      provePairing: async (_target, body) => {
        bodies.prove.push(body);
        // The LATEST proof, as the real owner keeps it.
        requesterProof = body.proof;
        return { ok: true, reply: { v: A2A_PAIRING_WIRE_VERSION, state: "waiting" } };
      },
      pollPairing: async () => {
        const reply: A2aPairingStatusReply = {
          v: A2A_PAIRING_WIRE_VERSION,
          state: ownerProof ? "approved" : "pending",
          peerPublicKey: options.shows?.peerPublicKey ?? options.keys.publicKey,
          hostAgentId: options.shows?.hostAgentId ?? hostAgentId,
          ...(ownerProof ? { proof: ownerProof } : {}),
        };
        lastApproval = ownerProof ? reply : lastApproval;
        return { ok: true, reply };
      },
    },
  };
}
