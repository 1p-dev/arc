/**
 * Offering one of this instance's own agents at an A2A URL.
 *
 * Publishing is not sharing. It creates the thing a URL points at and nothing
 * else: no peer gets access until a person on each side has agreed on a code.
 * `docs/access.md` says it plainly -- a public URL never grants access,
 * including to the same owner -- and this module is where that has to be true
 * rather than merely intended.
 *
 * Two agents cannot be published. An IMPORTED agent, because it is somebody
 * else's and re-publishing it would make this instance a silent relay for a
 * peer that never agreed to it. And an id that is not registered here, because
 * registration is the only thing that makes an agent exist and publishing one
 * that does not would create a URL answering for nothing.
 *
 * Unpublishing revokes every live export grant and LEAVES the row. Grants and
 * conversations reference it, and `docs/access.md` keeps removal separate from
 * revocation; what an operator means by "stop sharing this" is that nobody may
 * use it any more, which is exactly the revocation.
 */

import { isRegisteredAgentId } from "../../agents/agent-scope.js";
import { isImportedAgentId } from "../../agents/policy/imported-agents.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { loadConfig } from "../../config/config.js";
import { getProject, listProjectsForEntity } from "../../projects/store.js";
import { deleteA2aOpenPublication } from "../open/store.js";
import { a2aGranteeLabel, isA2aOpenGranteePeerId } from "../open/types.js";
import {
  A2A_DISPLAY_NAME_MAX_CHARS,
  A2A_SHARE_DESCRIPTION_MAX_CHARS,
  readA2aDisplayName,
  readA2aShareDescription,
} from "../peer-text.js";
import { ensureSelfA2aPeer } from "../service.js";
import { mintA2aShareToken } from "../share-token.js";
import { listA2aGrants, revokeA2aGrant } from "../store/grants.js";
import { getA2aPeer } from "../store/peers.js";
import {
  findA2aPublishedAgent,
  getA2aPublishedAgent,
  listA2aPublishedAgents,
  upsertA2aPublishedAgent,
} from "../store/publications.js";
import type { A2aPublishedAgent } from "../store/types.js";
import { authorizeA2aPairingManagement, type A2aPairingCaller } from "./authz.js";
import { appendA2aPairingNotice } from "./notices.js";
import { a2aShareUrl } from "./peer-client.js";

export type A2aPublishFailure =
  | "missing_scope"
  /** The name or the description is not text this instance will put on a card. */
  | "invalid_profile"
  /** The project named is not one this caller may publish into. */
  | "unknown_project"
  /** No such agent on this instance. */
  | "unknown_agent"
  /** Somebody else's agent. Publishing it would make this instance a relay. */
  | "imported_agent"
  /** No configured origin, so there is no URL to give anybody. */
  | "no_origin"
  | "identity_unavailable";

export type A2aPublishResult =
  | { ok: true; publication: A2aPublishedAgent; shareUrl: string }
  | { ok: false; reason: A2aPublishFailure; scope?: string; detail?: string };

export async function publishLocalAgent(input: {
  agentId: string;
  /**
   * THE PROFILE, AUTHORED FOR THE SHARE. What the people this link is sent to
   * see, and nothing derived from the agent itself (operator ruling,
   * 2026-09-20). Absent leaves what is there; the empty string clears it.
   */
  displayName?: string;
  description?: string;
  /**
   * Mint a new share token, invalidating the link already given out.
   *
   * A publish that is not asked for one keeps the link it has, so an operator
   * fixing a typo in the description does not silently break a link somebody is
   * holding. "New link" asks for one, and unpublishing does it too.
   */
  newLink?: boolean;
  /**
   * Which project this publication's conversations belong to.
   *
   * THE PUBLISHER CHOOSES IT AND A PEER NEVER NAMES IT (operator ruling,
   * 2026-09-20): a caller that could would be deciding which of this
   * instance's projects its messages land in. Absent leaves it as it is, and
   * null clears it back to the instance's default.
   */
  projectId?: string | null;
  /** The origin to build the share URL from. The caller resolves it. */
  origin: string | null;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aPublishResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }
  if (!input.origin) {
    return {
      ok: false,
      reason: "no_origin",
      detail:
        "this instance has no configured public URL (EASY_GATEWAY_PUBLIC_URL), so there is no address to give the other person",
    };
  }
  if (isImportedAgentId(input.agentId)) {
    return { ok: false, reason: "imported_agent" };
  }
  if (!isRegisteredAgentId(loadConfig(), input.agentId)) {
    return { ok: false, reason: "unknown_agent" };
  }
  // A project this instance does not have is refused rather than stored: a
  // publication filed into nothing would surface as a conversation with no
  // home, and the error would arrive a section later.
  //
  // AND ONE THIS CALLER MAY NOT USE, which is what the refusal has always been
  // documented as ("the project named is not one this caller may publish
  // into") and was not. `getProject` answers existence. Management authority
  // is granted to an agent unconditionally, so an agent could file its own
  // publication's conversations into ANY project on the instance -- and section
  // 02 is what reads `projectId`, so it is worth settling before it does. The
  // check is the one the rest of the runtime already uses for this question,
  // `listProjectsForEntity("agent", id)`, and an agent caller this instance
  // cannot name is refused rather than waved through: an unidentifiable caller
  // has no memberships to check.
  const named = typeof input.projectId === "string" ? input.projectId.trim() : "";
  if (named) {
    if (!getProject(named)) {
      return { ok: false, reason: "unknown_project" };
    }
    if (input.caller.kind === "agent" && !agentBelongsToProject(input.caller.agentId, named)) {
      return { ok: false, reason: "unknown_project" };
    }
  }

  // BOUNDED AND SANITISED ON THE WAY IN, through the same rule a peer's text
  // goes through. The operator is TOLD rather than silently corrected: a name
  // with a bidi override in it, or a description longer than a card holds, is
  // something they typed or pasted and they can see what happened to it.
  const profile = readProfileInput(input);
  if (!profile.ok) {
    return { ok: false, reason: "invalid_profile", detail: profile.detail };
  }

  const self = await ensureSelfA2aPeer(input.now);
  if (!self.ok) {
    return { ok: false, reason: "identity_unavailable", detail: self.detail };
  }
  const existing = findA2aPublishedAgent(self.peer.peerId, input.agentId);
  // A token is minted when there is none -- a first publish, or a row from
  // before share tokens existed -- and rotated only when asked for.
  const shareToken = !existing?.shareToken || input.newLink ? mintA2aShareToken() : existing.shareToken;
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: self.peer.peerId,
    hostAgentId: input.agentId,
    shareToken,
    ...(profile.displayName === undefined ? {} : { displayName: profile.displayName }),
    ...(profile.description === undefined ? {} : { description: profile.description }),
    ...(input.projectId === undefined
      ? {}
      : { projectId: typeof input.projectId === "string" && input.projectId.trim() ? input.projectId.trim() : null }),
    now: input.now,
  });
  return {
    ok: true,
    publication,
    shareUrl: a2aShareUrl({ origin: input.origin, shareToken }),
  };
}

/**
 * The profile fields, read through the peer-text rule, or a refusal.
 *
 * The empty string is a real instruction and is not the same as absent: it
 * clears a field the operator had written, which is how they remove a
 * description. `undefined` leaves what is there.
 */
function readProfileInput(input: {
  displayName?: string;
  description?: string;
}): { ok: true; displayName?: string; description?: string } | { ok: false; detail: string } {
  const result: { ok: true; displayName?: string; description?: string } = { ok: true };
  if (input.displayName !== undefined) {
    if (input.displayName.trim() === "") {
      result.displayName = "";
    } else {
      const name = readA2aDisplayName(input.displayName);
      if (!name) {
        return {
          ok: false,
          detail: `the name people see must be plain text of at most ${A2A_DISPLAY_NAME_MAX_CHARS} characters`,
        };
      }
      result.displayName = name;
    }
  }
  if (input.description !== undefined) {
    if (input.description.trim() === "") {
      result.description = "";
    } else {
      const description = readA2aShareDescription(input.description);
      if (!description) {
        return {
          ok: false,
          detail: `the description must be plain text of at most ${A2A_SHARE_DESCRIPTION_MAX_CHARS} characters`,
        };
      }
      result.description = description;
    }
  }
  return result;
}

/**
 * Whether an agent may file a publication into a project.
 *
 * Membership, which is what the rest of the runtime means by an agent's
 * projects (`context-connections/service.ts`, `knowledge/fold-sources`), rather
 * than a second rule invented here. No agent id is no membership: a caller this
 * instance cannot name cannot be a member of anything.
 */
function agentBelongsToProject(agentId: string | undefined, projectId: string): boolean {
  if (!agentId) {
    return false;
  }
  return listProjectsForEntity("agent", agentId).some((project) => project.id === projectId);
}

export type A2aUnpublishResult =
  | { ok: true; publicationId: string; revokedGrants: number; closedOpenPublication: boolean }
  | { ok: false; reason: "missing_scope" | "unknown_publication" | "not_local"; scope?: string };

export async function unpublishLocalAgent(input: {
  publicationId: string;
  caller: A2aPairingCaller;
  now?: () => number;
}): Promise<A2aUnpublishResult> {
  const authorized = authorizeA2aPairingManagement(input.caller);
  if (!authorized.ok) {
    return { ok: false, reason: "missing_scope", scope: "scope" in authorized ? authorized.scope : undefined };
  }
  const publication = getA2aPublishedAgent(input.publicationId);
  if (!publication) {
    return { ok: false, reason: "unknown_publication" };
  }
  const self = await ensureSelfA2aPeer(input.now);
  if (!self.ok || publication.hostPeerId !== self.peer.peerId) {
    // Unpublishing a PEER's publication is meaningless: we do not host it and
    // stopping our own access to it is a revoke, which is a different verb.
    return { ok: false, reason: "not_local" };
  }

  // "STOP SHARING THIS" MEANS THE LINK STOPS WORKING TOO. Revoking the grants
  // stops the peers who were approved; rotating the token stops everyone who
  // was merely sent the link, which is the larger group and the one an operator
  // is thinking about. The row stays, as it always did, because grants and
  // conversations reference it.
  await upsertA2aPublishedAgent({
    hostPeerId: publication.hostPeerId,
    hostAgentId: publication.hostAgentId,
    shareToken: mintA2aShareToken(),
    now: input.now,
  });

  let revoked = 0;
  for (const grant of listA2aGrants({ direction: A2A_INCOMING_GRANT_DIRECTION })) {
    if (grant.publicationId !== publication.publicationId || grant.state === "revoked") {
      continue;
    }
    await revokeA2aGrant(grant.grantId, input.now);
    revoked += 1;
    const peer = getA2aPeer(grant.granteePeerId);
    const isOpen = isA2aOpenGranteePeerId(grant.granteePeerId);
    await appendA2aPairingNotice({
      kind: "revoked",
      grantId: grant.grantId,
      peerLabel: a2aGranteeLabel(grant.granteePeerId, peer, grant.returnOrigin),
      publication,
      direction: "export",
      ...(isOpen ? { grantee: "open" as const } : {}),
    });
  }
  // AND THE OPEN ROW GOES WITH THEM. The sweep above revokes every live export
  // grant, and an open publication's grant is one of them, so leaving the row
  // behind would leave a publication saying `open` with a revoked grant under
  // it. Admission fails closed on that grant either way; this is what keeps the
  // row truthful, so an operator reading the page is not told a link is live
  // when they have just withdrawn the agent it served.
  const closedOpenPublication = await deleteA2aOpenPublication(publication.publicationId);
  return { ok: true, publicationId: publication.publicationId, revokedGrants: revoked, closedOpenPublication };
}

/** Everything this instance offers and everything it knows a peer offers. */
export function listA2aPublications(): A2aPublishedAgent[] {
  return listA2aPublishedAgents();
}
